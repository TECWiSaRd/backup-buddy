// Content-addressed chunk store, one namespace per pod.
//
// Plain backups: the server chunks, hashes (SHA-256), compresses (zstd) and stores each
// unique chunk once per pod, however many files, backups or members use it.
//
// End-to-end encrypted backups: the client does all of that itself and uploads sealed
// chunks named "e" + HMAC(plaintext). The server can't read them; it only stores them,
// counts references and enforces quotas. Because the HMAC key is personal, encrypted
// chunks dedup within one person's backups but never across people.

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, readFileSync, unlinkSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { HttpError, fmtBytes, now } from './util.js';
import { MAX_CHUNK } from './chunker.js';

// Level 3 is zstd's default: on a Raspberry Pi it is ~3x faster than level 6 on text for
// only ~3% bigger output, and backup hosts are often small machines.
const ZSTD_LEVEL = 3;
const MIN_GAIN = 0.95; // keep compressed form only if it saves at least 5%
const PROBE = 16 * 1024;
export const SEALED_ID = /^e[0-9a-f]{64}$/;
export const MAX_SEALED = MAX_CHUNK + 1024; // chunk + codec byte + nonce + GCM tag, with slack

const zstd = (buf, level) => zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });

// Cheap check on three small samples (start, middle, end) so already-compressed data
// (photos, video, archives) skips the full compression attempt.
function looksCompressible(buf) {
  if (buf.length < PROBE * 8) return true;
  const mid = Math.floor(buf.length / 2);
  const sample = Buffer.concat([buf.subarray(0, PROBE), buf.subarray(mid, mid + PROBE), buf.subarray(buf.length - PROBE)]);
  return zstd(sample, 1).length < sample.length * 0.97;
}

export class QuotaError extends HttpError {
  constructor(message) { super(507, message); }
}

export class ChunkStore {
  constructor(db, dataDir) {
    this.db = db;
    this.dir = join(dataDir, 'pods');
  }

  path(podId, hash) {
    // Plain chunk names are 64 hex chars and sealed ones 65 ("e" + 64), so they never collide.
    return join(this.dir, String(podId), hash.slice(0, 2), hash);
  }

  capacity(podId) {
    return this.db.get("SELECT COALESCE(SUM(allocation), 0) AS c FROM pod_members WHERE pod_id = ? AND role = 'founder'", podId).c;
  }

  #checkQuota(podId, userId, bytes) {
    const { db } = this;
    const pod = db.get('SELECT used_bytes, member_quota FROM pods WHERE id = ?', podId);
    const cap = this.capacity(podId);
    if (pod.used_bytes + bytes > cap) {
      throw new QuotaError(`This pod is full (${fmtBytes(pod.used_bytes)} of ${fmtBytes(cap)} used). Ask a founder to pledge more space, or delete old backups.`);
    }
    const m = db.get('SELECT role, used_bytes FROM pod_members WHERE pod_id = ? AND user_id = ?', podId, userId);
    if (pod.member_quota != null && m.role !== 'founder' && m.used_bytes + bytes > pod.member_quota) {
      throw new QuotaError(`You've reached your personal limit in this pod (${fmtBytes(pod.member_quota)}). Delete old backups to free space.`);
    }
  }

  #writeNew(podId, userId, hash, data, size, codec, refs) {
    this.#checkQuota(podId, userId, data.length);
    const file = this.path(podId, hash);
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const { db } = this;
    try {
      writeFileSync(tmp, data);
      renameSync(tmp, file);
      db.tx(() => {
        db.run('INSERT INTO chunks (pod_id, hash, size, stored_size, codec, refs, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', podId, hash, size, data.length, codec, refs, userId, now());
        db.run('UPDATE pods SET used_bytes = used_bytes + ? WHERE id = ?', data.length, podId);
        db.run('UPDATE pod_members SET used_bytes = used_bytes + ? WHERE pod_id = ? AND user_id = ?', data.length, podId, userId);
      });
    } catch (e) {
      // Don't leave a half-stored piece behind. It matters most when the disk is already full.
      rmSync(tmp, { force: true });
      rmSync(file, { force: true });
      throw e;
    }
  }

  // Plain backups: store one chunk and add a reference. Returns { hash, size, stored },
  // where stored is the number of NEW physical bytes written (0 if it already existed).
  put(podId, userId, buf) {
    const hash = createHash('sha256').update(buf).digest('hex');
    if (this.db.run('UPDATE chunks SET refs = refs + 1 WHERE pod_id = ? AND hash = ?', podId, hash).changes) {
      return { hash, size: buf.length, stored: 0 };
    }
    let data = buf;
    let codec = 'raw';
    if (buf.length >= 64 && looksCompressible(buf)) {
      const z = zstd(buf, ZSTD_LEVEL);
      if (z.length < buf.length * MIN_GAIN) { data = z; codec = 'zstd'; }
    }
    this.#writeNew(podId, userId, hash, data, buf.length, codec, 1);
    return { hash, size: buf.length, stored: data.length };
  }

  // Encrypted backups: which of these sealed chunk IDs are not stored yet?
  // Present-but-unreferenced chunks get their timestamp refreshed so cleanup leaves them be.
  missing(podId, ids) {
    const out = [];
    for (const id of ids) {
      const c = this.db.get('SELECT refs FROM chunks WHERE pod_id = ? AND hash = ?', podId, id);
      if (!c) out.push(id);
      else if (c.refs <= 0) this.db.run('UPDATE chunks SET created_at = ? WHERE pod_id = ? AND hash = ?', now(), podId, id);
    }
    return out;
  }

  // Encrypted backups: store a sealed chunk with no references yet. A file commit adds the
  // references; chunks nobody commits are cleaned up after a day. Returns new bytes stored.
  putSealed(podId, userId, id, blob, plainSize) {
    if (this.db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND hash = ?', podId, id)) return 0;
    const size = Math.max(0, Math.min(MAX_CHUNK, Math.floor(Number(plainSize) || blob.length)));
    this.#writeNew(podId, userId, id, blob, size, 'enc', 0);
    return blob.length;
  }

  // Add references to chunks that are already stored (unchanged files, encrypted commits).
  addRefs(podId, counts) {
    for (const [hash, n] of counts) this.db.run('UPDATE chunks SET refs = refs + ? WHERE pod_id = ? AND hash = ?', n, podId, hash);
  }

  #drop(podId, rows) {
    const { db } = this;
    for (const c of rows) {
      db.run('DELETE FROM chunks WHERE pod_id = ? AND hash = ?', podId, c.hash);
      db.run('UPDATE pods SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', c.stored_size, podId);
      db.run('UPDATE pod_members SET used_bytes = MAX(0, used_bytes - ?) WHERE pod_id = ? AND user_id = ?', c.stored_size, podId, c.owner_id);
    }
  }

  #unlink(podId, hashes) {
    for (const hash of hashes) {
      try { unlinkSync(this.path(podId, hash)); } catch { /* already gone */ }
    }
  }

  // Drop references; chunks nobody uses any more are deleted from disk.
  // counts: Map(hash → number of references to drop) or an array of hashes.
  release(podId, counts) {
    if (Array.isArray(counts)) {
      const m = new Map();
      for (const h of counts) m.set(h, (m.get(h) || 0) + 1);
      counts = m;
    }
    const { db } = this;
    const dead = [];
    db.tx(() => {
      for (const [hash, n] of counts) {
        db.run('UPDATE chunks SET refs = refs - ? WHERE pod_id = ? AND hash = ?', n, podId, hash);
        const c = db.get('SELECT hash, refs, stored_size, owner_id FROM chunks WHERE pod_id = ? AND hash = ?', podId, hash);
        if (c && c.refs <= 0) dead.push(c);
      }
      this.#drop(podId, dead);
    });
    this.#unlink(podId, dead.map((c) => c.hash));
    return dead.length;
  }

  // Remove sealed chunks that were uploaded but never committed to a file (abandoned uploads).
  gcOrphans(olderThanMs) {
    const { db } = this;
    const rows = db.all('SELECT pod_id, hash, stored_size, owner_id FROM chunks WHERE refs <= 0 AND created_at < ?', now() - olderThanMs);
    const byPod = new Map();
    for (const r of rows) (byPod.get(r.pod_id) || byPod.set(r.pod_id, []).get(r.pod_id)).push(r);
    for (const [podId, list] of byPod) {
      db.tx(() => this.#drop(podId, list));
      this.#unlink(podId, list.map((c) => c.hash));
    }
    return rows.length;
  }

  // Read and decompress a plain chunk. With verify, also checks its SHA-256.
  read(podId, hash, codec, verify = false) {
    const raw = readFileSync(this.path(podId, hash));
    const data = codec === 'zstd' ? zlib.zstdDecompressSync(raw) : raw;
    if (verify && createHash('sha256').update(data).digest('hex') !== hash) {
      throw new Error(`Chunk ${hash.slice(0, 12)} is corrupted`);
    }
    return data;
  }

  // Sealed chunks are served exactly as stored; only the owner's device can open them.
  readRaw(podId, hash) {
    return readFileSync(this.path(podId, hash));
  }

  // Storage-level check for chunks the server can't open: present, and the right size.
  check(podId, hash, storedSize) {
    try {
      return statSync(this.path(podId, hash)).size === storedSize ? null : 'a piece of this file has the wrong size on disk';
    } catch {
      return 'a piece of this file is missing from storage';
    }
  }

  removePod(podId) {
    rmSync(join(this.dir, String(podId)), { recursive: true, force: true });
  }
}
