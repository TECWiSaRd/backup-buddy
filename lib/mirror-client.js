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
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.js';
import { hashPassword } from './auth.js';
import { intact } from './store.js';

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
// report: tell the server this computer holds the pieces, so it can rely on it. Only the
// storage app does that, because only it is there to send pieces back when asked.
export async function syncMirror({ api, podId, dir, keepDays = 30, onDownload, report = false }) {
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
    let unavailable = 0;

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
      unavailable = 0;
      const worker = async () => {
        while (next < missing.length && !gone) {
          const c = missing[next++];
          let data;
          try {
            data = await api.getBytes(`/api/pods/${pod.id}/mirror/pieces/${c.hash}`);
          } catch (e) {
            // Only on the other founder's computer, and it's off: fetch it next time.
            if (e.status === 503) { unavailable++; progress?.add(c.stored_size); continue; }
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
    const candidates = [];
    for (const prefix of await entries(root)) {
      for (const name of await entries(join(root, prefix))) {
        if (PIECE.test(name) && !wanted.has(name)) candidates.push(name);
      }
    }
    // Only delete what the pod no longer uses anywhere: a backup still being uploaded can
    // reuse a piece that has dropped out of the finished backups.
    let removed = 0;
    for (let i = 0; i < candidates.length; i += 5000) {
      const batch = candidates.slice(i, i + 5000);
      const keep = new Set((await api.json('POST', `/api/pods/${pod.id}/storage/keep`, { hashes: batch })).keep);
      for (const name of batch) {
        if (!keep.has(name)) { await rm(piecePath(dir, pod.id, name), { force: true }); removed++; }
      }
    }

    // Tell the server what this computer now holds. Pieces both founders hold leave the server.
    let confirmed = 0;
    let removedFromServer = 0;
    for (let after = ''; report;) {
      const { pieces: list } = await api.json('GET', `/api/pods/${pod.id}/storage/unconfirmed?after=${after}&limit=5000`);
      if (!list.length) break;
      const have = [];
      for (const c of list) if ((await sizeOf(piecePath(dir, pod.id, c.hash))) === c.stored_size) have.push(c.hash);
      if (have.length) {
        const r = await api.json('POST', `/api/pods/${pod.id}/storage/have`, { hashes: have });
        confirmed += r.confirmed;
        removedFromServer += r.removedFromServer;
      }
      after = list[list.length - 1].hash;
      if (list.length < 5000) break;
    }

    const snapshots = query(current, 'SELECT COUNT(*) AS n FROM snapshots')[0].n;
    const bytes = pieces.reduce((a, c) => a + c.stored_size, 0);
    await mark({ syncedAt: new Date().toISOString() });
    await api.json('PUT', `/api/pods/${pod.id}/mirror`, { snapshots, bytes });
    return { pod: pod.name, storage: pod.storage, snapshots, bytes, downloaded, downloadedBytes, removed, unavailable, confirmed, removedFromServer };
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
      // Every piece now sits in the new server's folder; storage apps confirm theirs afresh.
      db.exec('UPDATE chunks SET on_host = 1, fetched_at = NULL; DELETE FROM holders; DELETE FROM storage_devices;');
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

// ---- the storage app ---------------------------------------------------------------------
//
// Runs on a founder's computer and keeps every pod they founded in its own folder under dir
// (pod-<id>, the same layout as a mirror, so "recover" works on it). For pods kept on the
// founders' computers this is where the backups live; for pods on the server it's a second
// copy. It connects out to the server and waits for work, so no ports need opening.

const RESYNC_MS = 10 * 60e3;

export async function runStorage({ api, dir, name = hostname(), keepDays = 30, log = console.log, signal, pollWait = 25e3 }) {
  dir = resolve(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const cfgFile = join(dir, 'storage.json');
  let cfg = await readFile(cfgFile, 'utf8').then(JSON.parse, () => null);
  if (cfg && cfg.server !== api.base) throw new Error(`${dir} holds pods from another server (${cfg.server}). Choose another folder.`);
  if (!cfg) {
    if ((await entries(dir)).length) throw new Error(`${dir} already has other files in it. Choose an empty folder.`);
    cfg = { server: api.base, deviceId: randomBytes(12).toString('hex'), createdAt: new Date().toISOString() };
    await writeFile(cfgFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  const podDir = (id) => join(dir, `pod-${id}`);
  const stamp = () => new Date().toLocaleTimeString();
  const say = (msg) => log(`${stamp()}  ${msg}`);
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });

  // One sync per pod at a time; a request during a sync runs it again afterwards.
  const syncing = new Map(); // podId → 'running' | 'again'
  const syncPod = async (podId) => {
    if (syncing.has(podId)) { syncing.set(podId, 'again'); return; }
    syncing.set(podId, 'running');
    try {
      do {
        syncing.set(podId, 'running');
        const r = await syncMirror({ api, podId, dir: podDir(podId), keepDays, report: true });
        const parts = [];
        if (r.downloaded) parts.push(`${r.downloaded} new piece${r.downloaded === 1 ? '' : 's'}`);
        if (r.removed) parts.push(`${r.removed} removed`);
        if (r.unavailable) parts.push(`${r.unavailable} waiting for the other founder’s computer`);
        if (r.removedFromServer) parts.push(`${r.removedFromServer} no longer needed on the server`);
        if (parts.length) say(`“${r.pod}”: ${parts.join(', ')}.`);
      } while (syncing.get(podId) === 'again');
    } catch (e) {
      say(`Couldn’t update pod ${podId}: ${e.message}`);
    } finally {
      syncing.delete(podId);
    }
  };
  // Server-network pods whose pledge is kept here: take the pieces other members sent to
  // the server, and remove the ones they no longer need.
  const OWNER = /^[0-9a-f]{32}$/;
  const SEALED = /^e[0-9a-f]{64}$/;
  const netDir = (podId) => join(dir, `net-${podId}`);
  const netFile = (podId, owner, hash) => {
    if (!OWNER.test(owner) || !SEALED.test(hash)) throw new Error('The server sent an invalid piece name.');
    return join(netDir(podId), owner, hash.slice(1, 3), hash);
  };
  const netSyncing = new Set();
  const netSync = async (podId, { prune = false } = {}) => {
    if (netSyncing.has(podId)) return;
    netSyncing.add(podId);
    try {
      let taken = 0;
      for (let after = ''; ;) {
        const { pieces } = await api.json('GET', `/api/storage/net/${podId}/pending?after=${encodeURIComponent(after)}`);
        if (!pieces.length) break;
        const have = [];
        for (const p of pieces) {
          const data = await api.getBytes(`/api/storage/net/${podId}/pieces/${p.owner}/${p.hash}`).catch(() => null);
          if (!data || data.length !== p.size) continue;
          const file = netFile(podId, p.owner, p.hash);
          await mkdir(join(file, '..'), { recursive: true });
          await writeFile(`${file}.tmp`, data);
          await rename(`${file}.tmp`, file);
          have.push({ owner: p.owner, hash: p.hash });
        }
        if (have.length) taken += (await api.json('POST', `/api/storage/net/${podId}/have`, { items: have })).confirmed;
        after = `${pieces.at(-1).owner}:${pieces.at(-1).hash}`;
      }
      if (taken) say(`Network pod ${podId}: took ${taken} piece${taken === 1 ? '' : 's'} for other members.`);
      if (!prune) return;
      const local = [];
      for (const owner of await entries(netDir(podId))) {
        if (!OWNER.test(owner)) continue;
        for (const sub of await entries(join(netDir(podId), owner))) {
          for (const hash of await entries(join(netDir(podId), owner, sub))) if (SEALED.test(hash)) local.push({ owner, hash });
        }
      }
      let removed = 0;
      for (let i = 0; i < local.length; i += 5000) {
        const batch = local.slice(i, i + 5000);
        const keep = new Set((await api.json('POST', `/api/storage/net/${podId}/keep`, { items: batch })).keep.map((x) => `${x.owner}:${x.hash}`));
        for (const x of batch) if (!keep.has(`${x.owner}:${x.hash}`)) { await rm(netFile(podId, x.owner, x.hash), { force: true }); removed++; }
      }
      if (removed) say(`Network pod ${podId}: removed ${removed} piece${removed === 1 ? '' : 's'} other members no longer need.`);
    } catch (e) {
      say(`Couldn’t update network pod ${podId}: ${e.message}`);
    } finally {
      netSyncing.delete(podId);
    }
  };

  const syncAll = async () => {
    const { pods } = await api.json('GET', '/api/pods');
    const mine = pods.filter((p) => p.role === 'founder' && p.status === 'active' && p.storage !== 'network');
    const { pods: net } = await api.json('GET', '/api/storage/net').catch(() => ({ pods: [] }));
    await Promise.all([...mine.map((p) => syncPod(p.id)), ...net.map((p) => netSync(p.id, { prune: true }))]);
    return [...mine, ...net.filter((p) => p.location === 'storage')];
  };

  // Send back pieces the server asks for.
  const serve = async (tasks) => {
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const t = tasks[next++];
        if (t.net) {
          // A piece kept here for another member of a server-network pod.
          let piece = null;
          try { piece = await readFile(netFile(t.net, t.owner, t.hash)); } catch { /* don't have it */ }
          await api.putBytes(`/api/storage/net/${t.net}/pieces/${t.owner}/${t.hash}`, piece || new Uint8Array(0)).catch((e) => say(`Couldn’t send a piece back: ${e.message}`));
          continue;
        }
        let data = null;
        try { data = await readFile(piecePath(podDir(t.pod), t.pod, t.hash)); } catch { /* don't have it */ }
        try {
          if (!data) {
            await api.json('POST', `/api/storage/pods/${t.pod}/missing`, { hashes: [t.hash] });
            syncPod(t.pod); // fetch a good copy back
          } else if (!(await api.putBytes(`/api/storage/pods/${t.pod}/pieces/${t.hash}`, data)).ok) {
            await rm(piecePath(podDir(t.pod), t.pod, t.hash), { force: true });
            syncPod(t.pod);
          }
        } catch (e) {
          say(`Couldn’t send a piece back: ${e.message}`);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  };

  // Stopping: say so straight away (not after the current poll), so restores go to the
  // other founder's computer at once.
  let goingOffline = Promise.resolve();
  signal?.addEventListener('abort', () => {
    goingOffline = api.json('POST', '/api/storage/offline', { device: cfg.deviceId }).catch(() => {});
  }, { once: true });

  say(`Storage for ${api.base} in ${dir}`);
  const poll = async (wait) => {
    const fs = await statfs(dir);
    const q = new URLSearchParams({ device: cfg.deviceId, name: String(name).slice(0, 60), free: String(fs.bavail * fs.bsize), wait: String(wait) });
    return api.json('GET', `/api/storage/poll?${q}`);
  };

  let started = false;
  let lastFull = 0;
  let failures = 0;
  while (!signal?.aborted) {
    try {
      // The first call registers this computer (and fails if another one is already running).
      const work = await poll(started ? pollWait : 0);
      if (failures) say('Connected again.');
      failures = 0;
      if (work.fetch.length) serve(work.fetch);
      for (const podId of work.sync) syncPod(podId);
      for (const podId of work.net || []) netSync(podId);
      if (!started || Date.now() - lastFull > RESYNC_MS) {
        lastFull = Date.now();
        const first = !started;
        started = true;
        syncAll().then((pods) => {
          if (first) say(pods.length ? `Keeping ${pods.length} pod${pods.length === 1 ? '' : 's'}: ${pods.map((p) => `“${p.name}”`).join(', ')}.` : 'You haven’t founded any live pods yet. Waiting for one.');
        }, (e) => say(e.message));
      }
    } catch (e) {
      failures++;
      if (failures === 1 || failures % 30 === 0) say(e.status === 409 ? e.message : `Can’t reach the server (${e.message}). Retrying…`);
      await sleep(e.status === 409 ? 60e3 : Math.min(60e3, 2000 * failures));
    }
  }
  await goingOffline;
}
