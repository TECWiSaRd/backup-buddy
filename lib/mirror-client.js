// Keeps a copy of a pod on this computer, and turns that copy back into a server's data
// folder. The copy uses the server's own layout:
//
//   backup-buddy.db        records for this pod (see mirror.js)
//   pods/<id>/..           the stored pieces, byte for byte
//   history/<time>.db      earlier records, kept while they list backups since removed
//   mirror.json            marks the folder as ours, so we never tidy up anyone else's files

import { readFile, writeFile, mkdir, readdir, rm, rename, stat, statfs, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { openDb } from './db.js';
import { hashPassword } from './auth.js';

const PIECE = /^e?[0-9a-f]{64}$/; // names come from the server and become file paths
const DAY = 86400e3;

const piecePath = (dir, podId, hash) => {
  if (!PIECE.test(hash)) throw new Error('The server sent an invalid piece name.');
  return join(dir, 'pods', String(podId), hash.slice(0, 2), hash);
};
const entries = (dir) => readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
const sizeOf = (file) => stat(file).then((s) => s.size, () => -1);

function query(file, sql) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

// Sealed pieces can only be checked by their owner, so for those the size has to do.
function intact(data, c) {
  if (data.length !== c.stored_size) return false;
  if (c.codec === 'enc') return true;
  try {
    const plain = c.codec === 'zstd' ? zlib.zstdDecompressSync(data) : data;
    return createHash('sha256').update(plain).digest('hex') === c.hash;
  } catch {
    return false;
  }
}

async function readMarker(dir) {
  try { return JSON.parse(await readFile(join(dir, 'mirror.json'), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`Can't read ${join(dir, 'mirror.json')}: ${e.message}`);
  }
}

// One run at a time: a first copy can easily outlast the gap between two cron runs.
async function lock(dir) {
  const file = join(dir, 'mirror.lock');
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(file, String(process.pid), { flag: 'wx' });
      return () => rm(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST' || attempt) throw e;
      const pid = Number(await readFile(file, 'utf8').catch(() => 0));
      let alive = false;
      try { alive = pid > 0 && process.kill(pid, 0); } catch (k) { alive = k.code === 'EPERM'; }
      if (alive) throw new Error(`Another mirror run (process ${pid}) is using ${dir}.`);
      await rm(file, { force: true });
    }
  }
}

// api: the CLI's HTTP client. onDownload(totalBytes) returns a function counting progress.
export async function syncMirror({ api, podId, dir, keepDays = 30, onDownload }) {
  dir = resolve(dir);
  const { pod, me } = await api.json('GET', `/api/pods/${podId}`);
  if (me.role !== 'founder') throw new Error('Only the pod’s two founders can keep a copy of it.');

  const marker = await readMarker(dir);
  if (!marker && (await entries(dir)).length) throw new Error(`${dir} already has other files in it. Choose an empty folder.`);
  if (marker && (marker.podId !== pod.id || marker.podCreatedAt !== pod.createdAt)) {
    throw new Error(`${dir} holds a copy of a different pod (“${marker.podName}”). Choose another folder.`);
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const mark = (extra) => writeFile(join(dir, 'mirror.json'), JSON.stringify({ podId: pod.id, podCreatedAt: pod.createdAt, podName: pod.name, server: api.base, ...extra }, null, 2));
  if (!marker) await mark({});

  const unlock = await lock(dir);
  try {
    const current = join(dir, 'backup-buddy.db');
    const incoming = join(dir, 'incoming.db');
    let pieces;
    let downloaded = 0;
    let downloadedBytes = 0;

    // A backup deleted on the server while we copy takes its pieces with it. Start over then.
    for (let attempt = 1; ; attempt++) {
      const body = await api.getStream(`/api/pods/${pod.id}/mirror/database`);
      await pipeline(Readable.fromWeb(body), createWriteStream(incoming, { mode: 0o600 }));
      if (query(incoming, 'PRAGMA quick_check')[0].quick_check !== 'ok') throw new Error('The records arrived damaged. Try again.');
      pieces = query(incoming, 'SELECT hash, size, stored_size, codec FROM chunks');

      const missing = [];
      for (const c of pieces) if ((await sizeOf(piecePath(dir, pod.id, c.hash))) !== c.stored_size) missing.push(c);
      const need = missing.reduce((a, c) => a + c.stored_size, 0);
      const fs = await statfs(dir);
      if (need > fs.bavail * fs.bsize) throw Object.assign(new Error(`Not enough space in ${dir} for the copy.`), { status: 507 });

      const progress = onDownload?.(need);
      let gone = false;
      let next = 0;
      const worker = async () => {
        while (next < missing.length && !gone) {
          const c = missing[next++];
          let data;
          try {
            data = await api.getBytes(`/api/pods/${pod.id}/mirror/pieces/${c.hash}`);
          } catch (e) {
            if (e.status !== 404) throw e;
            gone = true;
            return;
          }
          if (!intact(data, c)) throw new Error(`A piece arrived damaged (${c.hash.slice(0, 12)}). The server’s disk may be failing; your copy is unchanged.`);
          const file = piecePath(dir, pod.id, c.hash);
          await mkdir(join(file, '..'), { recursive: true });
          await writeFile(`${file}.tmp`, data, { mode: 0o600 });
          await rename(`${file}.tmp`, file);
          downloaded++;
          downloadedBytes += data.length;
          progress?.add(data.length);
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress?.end();
      if (!gone) break;
      if (attempt === 3) throw new Error('The pod kept changing, or a piece is missing on the server. Your previous copy is unchanged.');
    }

    // Keep the old records if they list backups that the new ones don't.
    const history = join(dir, 'history');
    if (keepDays > 0 && (await sizeOf(current)) >= 0) {
      const ids = (file) => query(file, 'SELECT id, created_at FROM snapshots').map((s) => `${s.id}:${s.created_at}`);
      const now = new Set(ids(incoming));
      if (ids(current).some((s) => !now.has(s))) {
        await mkdir(history, { recursive: true });
        await copyFile(current, join(history, `${Date.now()}.db`));
      }
    }
    await rename(incoming, current);

    // Forget history that has aged out, then any piece nothing refers to any more.
    const wanted = new Set(pieces.map((c) => c.hash));
    for (const name of await entries(history)) {
      if (!name.endsWith('.db')) continue;
      const file = join(history, name);
      if (!(parseInt(name, 10) > Date.now() - keepDays * DAY)) await rm(file, { force: true });
      else for (const c of query(file, 'SELECT hash FROM chunks')) wanted.add(c.hash);
    }
    const root = join(dir, 'pods', String(pod.id));
    let removed = 0;
    for (const prefix of await entries(root)) {
      for (const name of await entries(join(root, prefix))) {
        if (!wanted.has(name)) { await rm(join(root, prefix, name), { force: true }); removed++; }
      }
    }

    const snapshots = query(current, 'SELECT COUNT(*) AS n FROM snapshots')[0].n;
    const bytes = pieces.reduce((a, c) => a + c.stored_size, 0);
    await mark({ syncedAt: new Date().toISOString() });
    await api.json('PUT', `/api/pods/${pod.id}/mirror`, { snapshots, bytes });
    return { pod: pod.name, snapshots, bytes, downloaded, downloadedBytes, removed };
  } finally {
    await rm(join(dir, 'incoming.db'), { force: true });
    await unlock();
  }
}

// Earlier states of the copy, newest first.
export async function mirrorHistory(dir) {
  return (await entries(join(dir, 'history')))
    .filter((n) => /^\d+\.db$/.test(n))
    .sort().reverse()
    .map((name) => ({ name, replacedAt: parseInt(name, 10) }));
}

// Build a new server data folder from a copy. The copy itself is left as it is.
export async function recoverMirror({ from, to, asOf }) {
  from = resolve(from);
  to = resolve(to);
  const marker = await readMarker(from);
  if (!marker) throw new Error(`${from} isn’t a mirror folder.`);
  if (to === from || to.startsWith(from + sep)) throw new Error('Recover into a folder outside the mirror.');
  if ((await entries(to)).length) throw new Error(`${to} isn’t empty.`);
  const records = asOf ? join(from, 'history', asOf) : join(from, 'backup-buddy.db');
  if (asOf && !(await mirrorHistory(from)).some((h) => h.name === asOf)) throw new Error(`There is no history entry called ${asOf}.`);
  if ((await sizeOf(records)) < 0) throw new Error('This mirror has never finished a copy.');

  const unlock = await lock(from);
  try {
    await mkdir(to, { recursive: true, mode: 0o700 });
    await copyFile(records, join(to, 'backup-buddy.db'));
    const db = openDb(join(to, 'backup-buddy.db'));
    try {
      let damaged = 0;
      for (const c of db.all('SELECT pod_id, hash, stored_size, codec FROM chunks')) {
        const data = await readFile(piecePath(from, c.pod_id, c.hash)).catch(() => null);
        if (!data || !intact(data, c)) { damaged++; continue; }
        const file = piecePath(to, c.pod_id, c.hash);
        await mkdir(join(file, '..'), { recursive: true });
        await writeFile(file, data);
      }
      // Passwords are never copied, so everyone gets a temporary one.
      const users = [];
      for (const u of db.all('SELECT id, name, email FROM users ORDER BY id')) {
        const password = randomBytes(9).toString('base64url');
        db.run('UPDATE users SET pw_hash = ? WHERE id = ?', await hashPassword(password), u.id);
        users.push({ name: u.name, email: u.email, password });
      }
      return { pod: marker.podName, users, damaged };
    } finally {
      db.close();
    }
  } finally {
    await unlock();
  }
}
