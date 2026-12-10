// Pods kept on the founders' own computers: the server relays pieces to both founders'
// storage apps, drops its copy once both hold them, and fetches them back for restores.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApp } from '../server.js';
import { runStorage, recoverMirror } from '../lib/mirror-client.js';

const MB = 2 ** 20;
let app, base, dir, podId, hostPodId;
const people = {};
const apps = {}; // running storage apps: name → AbortController

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-storage-'));
  app = createApp({
    dataDir: join(dir, 'server'), quiet: true,
    relay: { perPod: 3 * MB, total: 100 * MB },
    storageTimings: { onlineMs: 2500, offlineGiveUpMs: 4000 },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  for (const a of Object.values(apps)) a.abort();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(who, method, path, body, raw) {
  const headers = { 'X-Requested-With': 'BackupBuddy', Cookie: who.cookie || '' };
  if (!raw) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: raw ?? (body && JSON.stringify(body)) });
  const set = res.headers.get('set-cookie');
  if (set) who.cookie = set.split(';')[0];
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

// The same shape as the CLI's client, which is what the storage app is given.
function client(token) {
  const req = async (method, path, init = {}) => {
    const res = await fetch(base + path, { method, ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
    if (!res.ok) {
      let data = {};
      try { data = await res.json(); } catch { /* empty */ }
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
    }
    return res;
  };
  return {
    base,
    json: async (m, p, b) => (await req(m, p, b === undefined ? {} : { body: JSON.stringify(b), headers: { 'Content-Type': 'application/json' } })).json(),
    getBytes: async (p) => new Uint8Array(await (await req('GET', p)).arrayBuffer()),
    getStream: async (p) => (await req('GET', p)).body,
    putBytes: async (p, bytes) => (await req('PUT', p, { body: bytes, headers: { 'Content-Type': 'application/octet-stream' } })).json(),
  };
}

function start(name) {
  const abort = new AbortController();
  apps[name] = abort;
  const logs = [];
  const done = runStorage({ api: client(people[name].token), dir: join(dir, `${name}-storage`), name: `${name}-laptop`, signal: abort.signal, pollWait: 300, log: (m) => logs.push(m) });
  return Object.assign(abort, { done, logs });
}
async function stop(name) {
  apps[name].abort();
  await apps[name].done;
  delete apps[name];
}

async function until(what, fn, ms = 20000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const hostPieces = (pod) => {
  const root = join(dir, 'server', 'pods', String(pod));
  return existsSync(root) ? readdirSync(root, { recursive: true }).filter((f) => /[0-9a-f]{64}$/.test(f)).length : 0;
};
const status = async (pod) => (await call(people.alice, 'GET', `/api/pods/${pod}`)).body.storage;

async function backup(who, pod, files) {
  const { body: { snapshot } } = await call(who, 'POST', `/api/pods/${pod}/snapshots`, { name: 'Docs' });
  for (const [path, data] of Object.entries(files)) {
    const r = await call(who, 'PUT', `/api/snapshots/${snapshot.id}/files?path=${encodeURIComponent(path)}&mtime=1`, null, data);
    if (r.status !== 200) return { snapshot, refused: r };
  }
  const done = await call(who, 'POST', `/api/snapshots/${snapshot.id}/finish`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return { snapshot: done.body.snapshot };
}

const text = Buffer.from('the quick brown fox jumps over the lazy dog\n'.repeat(20000));
const photo = randomBytes(2 * MB);
let fileIds;

test('setup: a pod on the founders’ computers, with a member', async () => {
  for (const name of ['alice', 'bob', 'carol']) {
    const who = (people[name] = {});
    await call(who, 'POST', '/api/auth/register', { name, email: `${name}@example.com`, password: 'correct horse' });
    who.token = (await call(who, 'POST', '/api/tokens', { name: 'storage' })).body.token;
    who.id = (await call(who, 'GET', '/api/me')).body.user.id;
  }
  const { alice, bob, carol } = people;
  const created = await call(alice, 'POST', '/api/pods', { name: 'Ours', allocation: 100 * MB, storage: 'founders' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  podId = created.body.pod.id;
  assert.equal(created.body.pod.storage, 'founders');
  // The pledge is space on her own computer, so it isn't checked against the server's disk.
  await call(bob, 'POST', '/api/join', { code: created.body.pod.buddyCode, allocation: 60 * MB });
  const detail = (await call(alice, 'GET', `/api/pods/${podId}`)).body;
  assert.equal(detail.pod.stats.capacity, 60 * MB, 'both keep everything, so capacity is the smaller pledge');
  await call(carol, 'POST', '/api/join', { code: detail.pod.inviteCode });
});

test('uploads wait on the server until the founders’ computers take them, and pause when the relay is full', async () => {
  const first = await backup(people.carol, podId, { 'notes.txt': text, 'photo.bin': photo });
  assert.ok(first.snapshot);
  fileIds = Object.fromEntries((await call(people.carol, 'GET', `/api/snapshots/${first.snapshot.id}`)).body.files.map((f) => [f.path, f.id]));
  assert.ok(hostPieces(podId) > 0);
  const st = await status(podId);
  assert.ok(st.relayBytes > 2 * MB);
  assert.deepEqual(st.founders.map((f) => f.online), [false, false]);

  // Over the 3 MB relay limit: the server asks the uploader to wait, without failing the backup.
  const second = await backup(people.carol, podId, { 'big.bin': randomBytes(2 * MB), 'next.bin': randomBytes(MB) });
  assert.equal(second.refused?.status, 503);
  assert.equal(second.refused.body.waiting, true);
  await call(people.carol, 'DELETE', `/api/snapshots/${second.snapshot.id}`);
  assert.ok((await status(podId)).relayBytes < 3 * MB, 'the unfinished backup’s pieces are gone');
});

test('both storage apps copy the pod, and then the server keeps nothing', async () => {
  start('alice');
  start('bob');
  await until('both computers to hold everything', async () => {
    const st = await status(podId);
    return st.founders.every((f) => f.online && f.behindBytes === 0) && st.relayBytes === 0;
  });
  assert.equal(hostPieces(podId), 0);
  const st = await status(podId);
  assert.deepEqual(st.founders.map((f) => f.device), ['alice-laptop', 'bob-laptop']);
  assert.ok(st.founders.every((f) => f.heldBytes > 2 * MB));
});

test('a restore fetches the pieces back from a founder’s computer', async () => {
  const r = await call(people.carol, 'GET', `/api/files/${fileIds['notes.txt']}/download`);
  assert.equal(r.status, 200);
  assert.ok(r.body.equals(text));
  const p = await call(people.carol, 'GET', `/api/files/${fileIds['photo.bin']}/download`);
  assert.ok(p.body.equals(photo));
});

test('the storage-level check counts pieces on the founders’ computers', async () => {
  const snaps = (await call(people.carol, 'GET', `/api/pods/${podId}/snapshots`)).body.snapshots;
  const r = await call(people.carol, 'POST', `/api/snapshots/${snaps[0].id}/verify`);
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.equal(r.body.where, 'founders');
});

// Forget what the server brought back for the restore, so the next read has to fetch again.
const dropCache = () => {
  app.db.run('UPDATE chunks SET fetched_at = 0 WHERE pod_id = ?', podId);
  app.store.evict(podId);
  assert.equal(hostPieces(podId), 0);
};

test('with one founder’s computer off, the other one serves the restore', async () => {
  dropCache();
  await stop('alice');
  assert.equal((await status(podId)).founders[0].online, false, 'a stopping app says so');
  const r = await call(people.carol, 'GET', `/api/files/${fileIds['photo.bin']}/download`);
  assert.equal(r.status, 200);
  assert.ok(r.body.equals(photo));
});

test('a storage app whose connection drops shows as offline soon after', async () => {
  const ac = new AbortController();
  const q = new URLSearchParams({ device: 'droppeddevice01', name: 'flaky', wait: '20000' });
  const poll = fetch(`${base}/api/storage/poll?${q}`, { headers: { Authorization: `Bearer ${people.carol.token}` }, signal: ac.signal }).catch(() => {});
  const online = () => app.hub.online(people.carol.id);
  await until('carol online', online);
  ac.abort();
  await poll;
  await until('carol offline', () => !online(), 3000);
});

test('a second computer for the same person is turned away while the first is running', async () => {
  const r = await fetch(`${base}/api/storage/poll?device=someotherdevice1&wait=0`, { headers: { Authorization: `Bearer ${people.bob.token}` } });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /already running on “bob-laptop”/);
});

test('with both computers off, a restore says so instead of hanging', async () => {
  dropCache();
  await stop('bob');
  await new Promise((r) => setTimeout(r, 2600));
  const r = await call(people.carol, 'GET', `/api/files/${fileIds['photo.bin']}/download`);
  assert.equal(r.status, 503);
  assert.match(r.body.error, /offline/);
});

test('a computer that lost a piece reports it, and the other founder’s copy is used', async () => {
  start('alice');
  await until('alice online', async () => (await status(podId)).founders[0].online);
  // Delete one piece from Alice's folder. Bob is off, so she is the one asked.
  const piece = app.db.get('SELECT fc.hash FROM file_chunks fc WHERE fc.file_id = ? LIMIT 1', fileIds['notes.txt']).hash;
  const file = join(dir, 'alice-storage', `pod-${podId}`, 'pods', String(podId), piece.slice(0, 2), piece);
  unlinkSync(file);
  const download = call(people.carol, 'GET', `/api/files/${fileIds['notes.txt']}/download`);
  await until('alice to report it missing', () => !app.db.get('SELECT 1 FROM holders WHERE pod_id = ? AND hash = ? AND user_id = ?', podId, piece, people.alice.id));
  start('bob'); // the restore was waiting for him
  const r = await download;
  assert.equal(r.status, 200);
  assert.ok(r.body.equals(text));
  // Alice's app fetches a good copy back by itself, and confirms it again.
  await until('alice to repair her copy', () => existsSync(file) && app.db.get('SELECT 1 FROM holders WHERE pod_id = ? AND hash = ? AND user_id = ?', podId, piece, people.alice.id));
});

test('deleting a backup removes its pieces from the founders’ computers', async () => {
  const before = (await status(podId)).founders[0].heldBytes;
  const snaps = (await call(people.carol, 'GET', `/api/pods/${podId}/snapshots`)).body.snapshots;
  for (const s of snaps) await call(people.carol, 'DELETE', `/api/snapshots/${s.id}`);
  const st = await status(podId);
  assert.ok(st.founders.every((f) => f.heldBytes === 0), 'the server forgets who held deleted pieces');
  assert.ok(before > 0);
});

test('a host pod can move onto the founders’ computers, but not back', async () => {
  const { alice, bob } = people;
  const pod = (await call(alice, 'POST', '/api/pods', { name: 'On the server', allocation: 20 * MB })).body.pod;
  hostPodId = pod.id;
  await call(bob, 'POST', '/api/join', { code: pod.buddyCode, allocation: 20 * MB });
  await backup(alice, hostPodId, { 'a.txt': text });
  assert.ok(hostPieces(hostPodId) > 0);
  const moved = await call(alice, 'PATCH', `/api/pods/${hostPodId}`, { storage: 'founders' });
  assert.equal(moved.body.pod.storage, 'founders');
  await until('the moved pod to leave the server', async () => hostPieces(hostPodId) === 0);
  const back = await call(alice, 'PATCH', `/api/pods/${hostPodId}`, { storage: 'host' });
  assert.equal(back.status, 400);
});

test('a founder’s storage folder can be recovered into a new server', async () => {
  await stop('alice');
  const r = await recoverMirror({ from: join(dir, 'alice-storage', `pod-${hostPodId}`), to: join(dir, 'recovered') });
  assert.equal(r.damaged, 0);
  const again = createApp({ dataDir: join(dir, 'recovered'), quiet: true });
  try {
    const row = again.db.get('SELECT COUNT(*) AS n, SUM(on_host) AS here FROM chunks');
    assert.ok(row.n > 0);
    assert.equal(row.here, row.n, 'every piece is on the recovered server');
    assert.equal(again.db.get('SELECT COUNT(*) AS n FROM holders').n, 0);
  } finally {
    await again.close();
  }
});
