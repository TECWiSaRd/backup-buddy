import zlib from 'node:zlib';
import { Chunker } from './chunker.js';
import { bad, forbidden, notFound, now, cleanPath, fmtBytes } from './util.js';
import { logEvent, recountUsage } from './pods.js';
import { SEALED_ID } from './store.js';

const STALE_UPLOAD_MS = 24 * 3600e3;
const PATH_ID = /^[0-9a-f]{64}$/;
// Encrypted files are stored under 'e:' + HMAC(path); the real path is sealed in name_enc.
export const sealedPath = (pathId) => {
  if (typeof pathId !== 'string' || !PATH_ID.test(pathId)) throw bad('Invalid encrypted path id.');
  return `e:${pathId}`;
};
// A query path is either a plain relative path or an encrypted 'e:<hmac>' path.
export const anyPath = (p) => (typeof p === 'string' && p.startsWith('e:') ? sealedPath(p.slice(2)) : cleanPath(p));
// Chunk hashing/compression is synchronous; yielding between chunks keeps the server
// responsive to other requests while a big upload is processed on slow hardware.
const yieldToLoop = () => new Promise((r) => setImmediate(r));

export class Backups {
  constructor(db, store) {
    this.db = db;
    this.store = store;
  }

  // ---- snapshot lookup -------------------------------------------------------------------

  getOwned(snapshotId, userId) {
    const s = this.db.get('SELECT * FROM snapshots WHERE id = ?', snapshotId);
    if (!s) throw notFound('Backup not found.');
    if (s.user_id !== userId) throw forbidden('Only the person who made this backup can open it.');
    const m = this.db.get("SELECT role FROM pod_members WHERE pod_id = ? AND user_id = ? AND role != 'requested'", s.pod_id, userId);
    if (!m) throw forbidden('You are no longer a member of this pod.');
    return s;
  }

  getUploading(snapshotId, userId, { encrypted } = {}) {
    const s = this.getOwned(snapshotId, userId);
    if (s.status !== 'uploading') throw bad('This backup is already finished.');
    if (encrypted !== undefined && !!s.encrypted !== encrypted) {
      throw bad(s.encrypted ? 'This backup is end-to-end encrypted; upload sealed chunks instead.' : 'This backup is not encrypted.');
    }
    const pod = this.db.get('SELECT status FROM pods WHERE id = ?', s.pod_id);
    if (pod.status !== 'active') throw forbidden('This pod is not active.');
    return s;
  }

  // ---- writing ---------------------------------------------------------------------------

  create(podId, userId, name, note, source, encrypted = false) {
    const r = this.db.run('INSERT INTO snapshots (pod_id, user_id, name, note, source, encrypted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', podId, userId, name, note || '', source, encrypted ? 1 : 0, now());
    return this.db.get('SELECT * FROM snapshots WHERE id = ?', Number(r.lastInsertRowid));
  }

  // Stream one file's bytes into the store. Chunks are deduplicated against everything
  // already in the pod; only new chunks consume space.
  async uploadFile(snap, rawPath, mtime, body) {
    const path = cleanPath(rawPath);
    const { db, store } = this;
    const chunker = new Chunker();
    const hashes = [];
    let size = 0;
    let crc = 0;
    let newBytes = 0;
    const take = (c) => {
      const r = store.put(snap.pod_id, snap.user_id, c);
      hashes.push(r.hash);
      newBytes += r.stored;
    };
    let oldHashes = [];
    let fileId;
    try {
      // destroyOnReturn: false keeps the socket alive if we bail out (e.g. quota), so the
      // server can still send a proper error response.
      const iter = typeof body.iterator === 'function' ? body.iterator({ destroyOnReturn: false }) : body;
      for await (const data of iter) {
        size += data.length;
        crc = zlib.crc32(data, crc);
        for (const c of chunker.push(data)) { take(c); await yieldToLoop(); }
      }
      for (const c of chunker.flush()) { take(c); await yieldToLoop(); }

      // Re-uploading a path within the same backup replaces the earlier copy.
      fileId = db.tx(() => {
        const old = db.get('SELECT id FROM files WHERE snapshot_id = ? AND path = ?', snap.id, path);
        if (old) {
          oldHashes = db.all('SELECT hash FROM file_chunks WHERE file_id = ?', old.id).map((r) => r.hash);
          db.run('DELETE FROM files WHERE id = ?', old.id);
        }
        const r = db.run('INSERT INTO files (snapshot_id, path, size, mtime, crc32) VALUES (?, ?, ?, ?, ?)', snap.id, path, size, mtime, crc >>> 0);
        const id = Number(r.lastInsertRowid);
        const ins = db.q('INSERT INTO file_chunks (file_id, seq, hash) VALUES (?, ?, ?)');
        hashes.forEach((h, i) => ins.run(id, i, h));
        db.run('UPDATE snapshots SET new_bytes = new_bytes + ? WHERE id = ?', newBytes, snap.id);
        return id;
      });
    } catch (e) {
      if (hashes.length) store.release(snap.pod_id, hashes);
      throw e;
    }
    if (oldHashes.length) store.release(snap.pod_id, oldHashes);
    return { id: fileId, path, size, newBytes, chunks: hashes.length };
  }

  // Incremental backups: for each {path, size, mtime} that matches a file in one of this
  // member's earlier backups, link the existing chunks instead of uploading again.
  reuse(snap, list) {
    if (!Array.isArray(list)) throw bad('files must be a list.');
    if (list.length > 5000) throw bad('Send at most 5000 files per request.');
    const { db } = this;
    const reused = [];
    db.tx(() => {
      for (const item of list) {
        let path;
        try { path = snap.encrypted ? sealedPath(item.path) : cleanPath(item.path); } catch { continue; }
        const size = Number(item.size);
        const mtime = Number(item.mtime);
        // Only match backups of the same kind: encrypted files must stay encrypted.
        const prev = db.get(`SELECT f.id, f.crc32, f.name_enc FROM files f JOIN snapshots s ON s.id = f.snapshot_id
          WHERE f.path = ? AND f.size = ? AND f.mtime = ? AND s.pod_id = ? AND s.user_id = ? AND s.status = 'complete' AND s.encrypted = ?
          ORDER BY f.id DESC LIMIT 1`, path, size, mtime, snap.pod_id, snap.user_id, snap.encrypted);
        if (!prev) continue;
        if (db.get('SELECT 1 FROM files WHERE snapshot_id = ? AND path = ?', snap.id, path)) continue;
        const r = db.run('INSERT INTO files (snapshot_id, path, size, mtime, crc32, name_enc) VALUES (?, ?, ?, ?, ?, ?)', snap.id, path, size, mtime, prev.crc32, prev.name_enc);
        const id = Number(r.lastInsertRowid);
        db.run('INSERT INTO file_chunks (file_id, seq, hash) SELECT ?, seq, hash FROM file_chunks WHERE file_id = ?', id, prev.id);
        db.run(`UPDATE chunks SET refs = refs + c.n FROM (SELECT hash, COUNT(*) AS n FROM file_chunks WHERE file_id = ? GROUP BY hash) AS c
          WHERE chunks.pod_id = ? AND chunks.hash = c.hash`, prev.id, snap.pod_id);
        reused.push(item.path);
      }
      if (reused.length) db.run('UPDATE snapshots SET reused_files = reused_files + ? WHERE id = ?', reused.length, snap.id);
    });
    return reused;
  }

  // Encrypted backups: register files whose sealed chunks were uploaded (or already stored).
  // All-or-nothing: if any chunk is missing, nothing is committed and the IDs are returned.
  commitSealed(snap, list) {
    if (!Array.isArray(list) || !list.length) throw bad('files must be a non-empty list.');
    if (list.length > 1000) throw bad('Send at most 1000 files per request.');
    const { db, store } = this;
    const files = list.map((f) => {
      const chunks = Array.isArray(f.chunks) ? f.chunks : null;
      if (!chunks || chunks.some((c) => typeof c !== 'string' || !SEALED_ID.test(c))) throw bad('Each file needs a list of sealed chunk ids.');
      if (typeof f.name !== 'string' || !f.name || f.name.length > 8192) throw bad('Each file needs its sealed name.');
      if (!Number.isSafeInteger(f.size) || f.size < 0) throw bad('Invalid file size.');
      return {
        path: sealedPath(f.path),
        name: f.name,
        size: f.size,
        mtime: Number.isSafeInteger(f.mtime) && f.mtime >= 0 ? f.mtime : now(),
        chunks,
        // Fingerprint of the content (identical plaintext → identical chunk IDs), for compare.
        crc: zlib.crc32(chunks.join(',')) >>> 0,
      };
    });
    if (files.reduce((a, f) => a + f.chunks.length, 0) > 100000) throw bad('Too many chunks in one request.');
    const unique = [...new Set(files.flatMap((f) => f.chunks))];
    const replaced = [];
    const result = db.tx(() => {
      const missing = unique.filter((id) => !db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND hash = ?', snap.pod_id, id));
      if (missing.length) return { missing };
      const counts = new Map();
      const ins = db.q('INSERT INTO file_chunks (file_id, seq, hash) VALUES (?, ?, ?)');
      for (const f of files) {
        const old = db.get('SELECT id FROM files WHERE snapshot_id = ? AND path = ?', snap.id, f.path);
        if (old) {
          replaced.push(...db.all('SELECT hash FROM file_chunks WHERE file_id = ?', old.id).map((r) => r.hash));
          db.run('DELETE FROM files WHERE id = ?', old.id);
        }
        const r = db.run('INSERT INTO files (snapshot_id, path, size, mtime, crc32, name_enc) VALUES (?, ?, ?, ?, ?, ?)', snap.id, f.path, f.size, f.mtime, f.crc, f.name);
        const id = Number(r.lastInsertRowid);
        f.chunks.forEach((h, i) => { ins.run(id, i, h); counts.set(h, (counts.get(h) || 0) + 1); });
      }
      store.addRefs(snap.pod_id, counts);
      return { committed: files.length };
    });
    if (replaced.length) store.release(snap.pod_id, replaced);
    return result;
  }

  finish(snap) {
    const { db } = this;
    const t = db.get('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files WHERE snapshot_id = ?', snap.id);
    if (!t.n) throw bad('This backup has no files yet.');
    db.run("UPDATE snapshots SET status = 'complete', file_count = ?, logical_bytes = ?, finished_at = ? WHERE id = ?", t.n, t.bytes, now(), snap.id);
    const done = db.get('SELECT * FROM snapshots WHERE id = ?', snap.id);
    logEvent(db, snap.pod_id, snap.user_id, 'backup', `backed up “${done.name}”${done.encrypted ? ' (end-to-end encrypted)' : ''}: ${t.n.toLocaleString()} file${t.n === 1 ? '' : 's'}, ${fmtBytes(t.bytes)}, using ${fmtBytes(done.new_bytes)} of new space.`);
    const pruned = this.applyRetention(snap.pod_id, snap.user_id, done.name);
    this.warnIfNearlyFull(snap.pod_id);
    return { snapshot: done, pruned };
  }

  warnIfNearlyFull(podId) {
    const { db } = this;
    const cap = this.store.capacity(podId);
    const used = db.get('SELECT used_bytes FROM pods WHERE id = ?', podId).used_bytes;
    if (cap > 0 && used / cap >= 0.9) {
      const last = db.get("SELECT created_at FROM events WHERE pod_id = ? AND type = 'warning' ORDER BY id DESC LIMIT 1", podId);
      if (!last || now() - last.created_at > 24 * 3600e3) {
        logEvent(db, podId, null, 'warning', `Pod is ${Math.round((used / cap) * 100)}% full (${fmtBytes(used)} of ${fmtBytes(cap)}).`);
      }
    }
  }

  // Keep only the newest N complete, unpinned backups with this name.
  applyRetention(podId, userId, name) {
    const { db } = this;
    const m = db.get('SELECT keep_last FROM pod_members WHERE pod_id = ? AND user_id = ?', podId, userId);
    if (!m || !m.keep_last) return 0;
    const old = db.all(`SELECT id FROM snapshots WHERE pod_id = ? AND user_id = ? AND name = ? AND status = 'complete' AND pinned = 0
      ORDER BY finished_at DESC, id DESC LIMIT -1 OFFSET ?`, podId, userId, name, m.keep_last);
    for (const s of old) this.delete(s.id);
    if (old.length) logEvent(db, podId, userId, 'retention', `automatically removed ${old.length} older “${name}” backup${old.length > 1 ? 's' : ''}, keeping the newest ${m.keep_last}.`);
    return old.length;
  }

  // Delete a backup; chunks still used by other backups stay.
  delete(snapshotId) {
    const { db, store } = this;
    const s = db.get('SELECT pod_id FROM snapshots WHERE id = ?', snapshotId);
    if (!s) return 0;
    const counts = new Map();
    db.tx(() => {
      for (const r of db.all('SELECT fc.hash, COUNT(*) AS n FROM file_chunks fc JOIN files f ON f.id = fc.file_id WHERE f.snapshot_id = ? GROUP BY fc.hash', snapshotId)) {
        counts.set(r.hash, r.n);
      }
      db.run('DELETE FROM snapshots WHERE id = ?', snapshotId);
    });
    return store.release(s.pod_id, counts);
  }

  // Delete all of a member's backups and hand ownership of still-shared chunks to others.
  removeMemberData(podId, userId) {
    const { db } = this;
    for (const s of db.all('SELECT id FROM snapshots WHERE pod_id = ? AND user_id = ?', podId, userId)) this.delete(s.id);
    db.tx(() => {
      db.run(`UPDATE chunks SET owner_id = COALESCE((SELECT s.user_id FROM file_chunks fc JOIN files f ON f.id = fc.file_id JOIN snapshots s ON s.id = f.snapshot_id
        WHERE s.pod_id = chunks.pod_id AND fc.hash = chunks.hash LIMIT 1), owner_id) WHERE pod_id = ? AND owner_id = ?`, podId, userId);
      recountUsage(db, podId);
    });
  }

  // Abandoned uploads (browser closed mid-backup) are cleaned up after a day.
  cleanupStale() {
    const stale = this.db.all("SELECT id FROM snapshots WHERE status = 'uploading' AND created_at < ?", now() - STALE_UPLOAD_MS);
    for (const s of stale) this.delete(s.id);
    // Sealed chunks uploaded for files that were never committed.
    return stale.length + this.store.gcOrphans(STALE_UPLOAD_MS);
  }

  // ---- reading ---------------------------------------------------------------------------

  files(snapshotId) {
    return this.db.all('SELECT id, path, size, mtime, name_enc FROM files WHERE snapshot_id = ? ORDER BY path', snapshotId);
  }

  getFile(fileId, userId) {
    const f = this.db.get('SELECT * FROM files WHERE id = ?', fileId);
    if (!f) throw notFound('File not found.');
    const snap = this.getOwned(f.snapshot_id, userId);
    return { file: f, snap };
  }

  // Encrypted files: the ordered list of sealed chunk IDs the owner's device must fetch.
  sealedChunks(fileId) {
    return this.db.all('SELECT hash AS id FROM file_chunks WHERE file_id = ? ORDER BY seq', fileId).map((r) => r.id);
  }

  // Bring back any of a file's pieces kept only on the founders' computers, before a
  // response starts: once headers are sent, an error can only cut the download short.
  async ensureLocal(podId, fileId) {
    const away = this.db.all('SELECT DISTINCT fc.hash FROM file_chunks fc JOIN chunks c ON c.pod_id = ? AND c.hash = fc.hash WHERE fc.file_id = ? AND c.on_host = 0', podId, fileId).map((r) => r.hash);
    this.store.prefetch(podId, away);
    for (const h of away) {
      if (this.db.get('SELECT on_host FROM chunks WHERE pod_id = ? AND hash = ?', podId, h)?.on_host === 0) await this.store.load(podId, h);
    }
  }

  // Async generator of a file's decompressed bytes, chunk by chunk.
  async *readFile(podId, fileId, verify = false) {
    const rows = this.db.all('SELECT fc.hash, c.codec FROM file_chunks fc JOIN chunks c ON c.pod_id = ? AND c.hash = fc.hash WHERE fc.file_id = ? ORDER BY fc.seq', podId, fileId);
    this.store.prefetch(podId, rows.map((r) => r.hash)); // pieces on the founders' computers
    for (const r of rows) {
      yield await this.store.read(podId, r.hash, r.codec, verify);
    }
  }

  // Re-read every chunk, check SHA-256 per chunk and CRC-32 + size per file.
  // Encrypted backups can only be checked at the storage level here (every sealed piece is
  // present and intact in size); the owner's device does the full cryptographic check.
  async checkSealed(snap) {
    const { db, store } = this;
    const rows = db.all(`SELECT f.id, f.path, f.name_enc, c.hash, c.stored_size, c.size FROM files f
      JOIN file_chunks fc ON fc.file_id = f.id LEFT JOIN chunks c ON c.pod_id = ? AND c.hash = fc.hash
      WHERE f.snapshot_id = ? ORDER BY f.id, fc.seq`, snap.pod_id, snap.id);
    const damaged = new Map();
    let bytes = 0;
    let i = 0;
    for (const r of rows) {
      const err = r.hash ? store.check(snap.pod_id, r.hash, r.stored_size) : 'a piece of this file is missing from the index';
      if (err && !damaged.has(r.id)) damaged.set(r.id, { path: r.path, name: r.name_enc, error: err });
      bytes += r.size || 0;
      if (++i % 2000 === 0) await new Promise((res) => setImmediate(res));
    }
    const files = db.get('SELECT COUNT(*) AS n FROM files WHERE snapshot_id = ?', snap.id).n;
    const errors = [...damaged.values()];
    return { ok: errors.length === 0, mode: 'storage', files, bytes, errors: errors.slice(0, 100), errorCount: errors.length };
  }

  recordVerification(snap, ok, errorCount = 0) {
    this.db.run('UPDATE snapshots SET verified_at = ?, verify_ok = ? WHERE id = ?', now(), ok ? 1 : 0, snap.id);
    if (!ok) logEvent(this.db, snap.pod_id, snap.user_id, 'verify-failed', `found ${errorCount} damaged file${errorCount === 1 ? '' : 's'} while checking “${snap.name}”.`);
  }

  async verify(snap) {
    const { db } = this;
    // On the founders' computers, each storage app checks every piece as it arrives, so
    // here it's enough that each piece is held somewhere. Reading it all back would copy
    // the whole backup onto this server.
    const onFounders = db.get('SELECT storage FROM pods WHERE id = ?', snap.pod_id).storage === 'founders';
    if (snap.encrypted || onFounders) {
      const r = await this.checkSealed(snap);
      if (!r.ok) this.recordVerification(snap, false, r.errorCount);
      else if (onFounders && !snap.encrypted) this.recordVerification(snap, true);
      return { ...r, where: onFounders ? 'founders' : 'host', encrypted: !!snap.encrypted };
    }
    const files = db.all('SELECT id, path, size, crc32 FROM files WHERE snapshot_id = ?', snap.id);
    const errors = [];
    let bytes = 0;
    for (const f of files) {
      let crc = 0;
      let size = 0;
      try {
        for await (const c of this.readFile(snap.pod_id, f.id, true)) {
          crc = zlib.crc32(c, crc);
          size += c.length;
        }
        if (size !== f.size) throw new Error(`size is ${size}, expected ${f.size}`);
        if ((crc >>> 0) !== f.crc32) throw new Error('checksum mismatch');
      } catch (e) {
        errors.push({ path: f.path, error: e.code === 'ENOENT' ? 'a piece of this file is missing from storage' : e.message });
      }
      bytes += size;
      await new Promise((r) => setImmediate(r)); // stay responsive on big backups
    }
    const ok = errors.length === 0;
    this.recordVerification(snap, ok, errors.length);
    return { ok, mode: 'full', files: files.length, bytes, errors: errors.slice(0, 100), errorCount: errors.length };
  }

  compare(a, b) {
    if (a.pod_id !== b.pod_id) throw bad('Both backups must be in the same pod.');
    if (!!a.encrypted !== !!b.encrypted) throw bad('An encrypted backup can only be compared with another encrypted backup.');
    const fa = new Map(this.db.all('SELECT path, size, crc32, name_enc FROM files WHERE snapshot_id = ?', a.id).map((f) => [f.path, f]));
    const added = [];
    const changed = [];
    let unchanged = 0;
    for (const f of this.db.all('SELECT path, size, crc32, name_enc FROM files WHERE snapshot_id = ?', b.id)) {
      const o = fa.get(f.path);
      if (!o) added.push({ path: f.path, name: f.name_enc, size: f.size });
      else {
        if (o.size !== f.size || o.crc32 !== f.crc32) changed.push({ path: f.path, name: f.name_enc, size: f.size, oldSize: o.size });
        else unchanged++;
        fa.delete(f.path);
      }
    }
    const removed = [...fa.values()].map((f) => ({ path: f.path, name: f.name_enc, size: f.size }));
    const cap = (l) => l.slice(0, 2000);
    return { added: cap(added), removed: cap(removed), changed: cap(changed), counts: { added: added.length, removed: removed.length, changed: changed.length, unchanged } };
  }

  history(podId, userId, path) {
    return this.db.all(`SELECT f.id, f.size, f.mtime, f.crc32, s.id AS snapshot_id, s.name AS snapshot_name, s.finished_at, s.encrypted
      FROM files f JOIN snapshots s ON s.id = f.snapshot_id
      WHERE s.pod_id = ? AND s.user_id = ? AND s.status = 'complete' AND f.path = ? ORDER BY s.finished_at DESC`, podId, userId, anyPath(path));
  }
}

