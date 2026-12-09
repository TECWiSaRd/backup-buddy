import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server.js';
import { Chunker } from '../lib/chunker.js';

const MB = 1024 * 1024;
let app, base, dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-test-'));
  app = createApp({ dataDir: dir, quiet: true });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

function client() {
  let cookie = '';
  const call = async (method, path, body, { raw = false, headers = {} } = {}) => {
    const h = { 'X-Requested-With': 'BackupBuddy', ...headers };
    if (cookie) h.Cookie = cookie;
    let payload;
    if (Buffer.isBuffer(body)) { payload = body; h['Content-Type'] = 'application/octet-stream'; }
    else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    const res = await fetch(base + path, { method, headers: h, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    if (raw) return res;
    const data = await res.json();
    return { status: res.status, ...data };
  };
  return { call, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b), patch: (p, b) => call('PATCH', p, b), del: (p, b) => call('DELETE', p, b) };
}

async function register(name) {
  const c = client();
  const r = await c.post('/api/auth/register', { name, email: `${name.toLowerCase()}@example.com`, password: 'correct horse' });
  assert.equal(r.status, 200, r.error);
  c.user = r.user;
  return c;
}

async function backup(c, podId, name, files) {
  const { snapshot } = await c.post(`/api/pods/${podId}/snapshots`, { name });
  const reuse = await c.post(`/api/snapshots/${snapshot.id}/reuse`, { files: files.map((f) => ({ path: f.path, size: f.data.length, mtime: f.mtime ?? 1000 })) });
  const skip = new Set(reuse.reused);
  for (const f of files) {
    if (skip.has(f.path)) continue;
    const r = await c.put(`/api/snapshots/${snapshot.id}/files?path=${encodeURIComponent(f.path)}&mtime=${f.mtime ?? 1000}`, f.data);
    if (r.status !== 200) return r;
  }
  const done = await c.post(`/api/snapshots/${snapshot.id}/finish`);
  return { ...done, reused: reuse.reused };
}

const text = (n) => Buffer.from(Array.from({ length: n / 32 }, (_, i) => `line ${i} of a very compressible file\n`.slice(0, 32)).join(''));
const sha = (b) => createHash('sha256').update(b).digest('hex');

let alice, bob, carol, podId;

test('chunker is deterministic and resynchronises after an insertion', () => {
  const data = randomBytes(12 * MB);
  const cut = (buf) => { const c = new Chunker(); const out = []; for (let i = 0; i < buf.length; i += 65536) for (const x of c.push(buf.subarray(i, i + 65536))) out.push(sha(x)); for (const x of c.flush()) out.push(sha(x)); return out; };
  const a = cut(data);
  assert.deepEqual(a, cut(data));
  const shifted = Buffer.concat([data.subarray(0, 1000), Buffer.from('INSERTED'), data.subarray(1000)]);
  const b = cut(shifted);
  const shared = b.filter((h) => a.includes(h)).length;
  assert.ok(shared >= a.length - 2, `only ${shared}/${a.length} chunks survived an insertion`);
});

test('accounts: register, sign in, CSRF header required', async () => {
  alice = await register('Alice');
  bob = await register('Bob');
  carol = await register('Carol');
  const dup = await client().post('/api/auth/register', { name: 'A', email: 'alice@example.com', password: 'whatever1' });
  assert.equal(dup.status, 400);
  const bad = await client().post('/api/auth/login', { email: 'alice@example.com', password: 'nope' });
  assert.equal(bad.status, 401);
  const me = await alice.get('/api/me');
  assert.equal(me.user.name, 'Alice');
  const noHeader = await alice.call('POST', '/api/pods', { name: 'x', allocation: 20 * MB }, { headers: { 'X-Requested-With': '' } });
  assert.equal(noHeader.status, 403);
});

test('pods: two founders pair up with a buddy code, then members join', async () => {
  const created = await alice.post('/api/pods', { name: 'Family', allocation: 30 * MB });
  assert.equal(created.status, 200, created.error);
  podId = created.pod.id;
  assert.equal(created.pod.status, 'pending');
  assert.match(created.pod.buddyCode, /^BUDDY-/);

  const early = await alice.post(`/api/pods/${podId}/snapshots`, { name: 'too early' });
  assert.equal(early.status, 403, 'no backups before the buddy joins');

  const self = await alice.post('/api/join', { code: created.pod.buddyCode, allocation: 20 * MB });
  assert.equal(self.status, 400);

  const joined = await bob.post('/api/join', { code: created.pod.buddyCode.toLowerCase().replace(/-/g, ' '), allocation: 20 * MB });
  assert.equal(joined.status, 200, joined.error);
  assert.equal(joined.role, 'founder');

  const detail = await alice.get(`/api/pods/${podId}`);
  assert.equal(detail.pod.status, 'active');
  assert.equal(detail.pod.stats.capacity, 50 * MB);
  assert.equal(detail.pod.buddyCode, null);

  const reuseBuddy = await carol.post('/api/join', { code: created.pod.buddyCode, allocation: 20 * MB });
  assert.equal(reuseBuddy.status, 404, 'buddy code is single use');

  const member = await carol.post('/api/join', { code: detail.pod.inviteCode });
  assert.equal(member.role, 'member');
});

let firstSnap;
test('backups: compression, dedup, incremental reuse', async () => {
  const photo = randomBytes(3 * MB);        // incompressible
  const doc = text(4 * MB);                  // very compressible
  const r1 = await backup(carol, podId, 'Laptop', [
    { path: 'Pictures/beach.jpg', data: photo },
    { path: 'Docs/notes.txt', data: doc },
    { path: 'Docs/copy-of-beach.jpg', data: photo }, // duplicate content
  ]);
  assert.equal(r1.snapshot.file_count, 3);
  firstSnap = r1.snapshot;
  const stats = (await carol.get(`/api/pods/${podId}`)).pod.stats;
  assert.equal(stats.logicalBytes, 10 * MB);
  assert.ok(stats.uniqueBytes <= 7 * MB + 1, 'duplicate photo stored once');
  assert.ok(stats.storedBytes < 3.5 * MB, `text should compress well, stored ${stats.storedBytes}`);

  // Second backup: one changed file, others unchanged → reused without uploading.
  const r2 = await backup(carol, podId, 'Laptop', [
    { path: 'Pictures/beach.jpg', data: photo },
    { path: 'Docs/notes.txt', data: Buffer.concat([doc, Buffer.from('one more line\n')]), mtime: 2000 },
    { path: 'Docs/copy-of-beach.jpg', data: photo },
  ]);
  assert.deepEqual(r2.reused.sort(), ['Docs/copy-of-beach.jpg', 'Pictures/beach.jpg']);
  assert.ok(r2.snapshot.new_bytes < 64 * 1024, `changed text file should mostly dedup, added ${r2.snapshot.new_bytes}`);
});

test('restore: file download, zip download, verify, compare, history', async () => {
  const photo = randomBytes(1 * MB);
  const r = await backup(alice, podId, 'Desk', [
    { path: 'a/ünïcode name.bin', data: photo },
    { path: 'a/b/readme.md', data: Buffer.from('# hi\n') },
    { path: 'top.txt', data: Buffer.from('top') },
  ]);
  const snap = (await alice.get(`/api/snapshots/${r.snapshot.id}`));
  const f = snap.files.find((x) => x.path === 'a/ünïcode name.bin');
  const dl = await alice.call('GET', `/api/files/${f.id}/download`, undefined, { raw: true });
  assert.equal(sha(Buffer.from(await dl.arrayBuffer())), sha(photo));

  const forbidden = await bob.get(`/api/snapshots/${r.snapshot.id}`);
  assert.equal(forbidden.status, 403, 'other members cannot read your backups');

  const zipRes = await alice.call('GET', `/api/snapshots/${r.snapshot.id}/zip`, undefined, { raw: true });
  const zipFile = join(dir, 'out.zip');
  writeFileSync(zipFile, Buffer.from(await zipRes.arrayBuffer()));
  try {
    const out = execFileSync('unzip', ['-t', zipFile]).toString();
    assert.match(out, /No errors detected/);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const folderZip = await alice.call('GET', `/api/snapshots/${r.snapshot.id}/zip?prefix=a/b`, undefined, { raw: true });
  assert.equal(folderZip.status, 200);

  const v = await alice.post(`/api/snapshots/${r.snapshot.id}/verify`);
  assert.equal(v.ok, true);

  const r2 = await backup(alice, podId, 'Desk', [
    { path: 'a/b/readme.md', data: Buffer.from('# hello\n'), mtime: 5000 },
    { path: 'top.txt', data: Buffer.from('top') },
    { path: 'new.txt', data: Buffer.from('new') },
  ]);
  const cmp = await alice.get(`/api/snapshots/${r.snapshot.id}/compare/${r2.snapshot.id}`);
  assert.deepEqual(cmp.counts, { added: 1, removed: 1, changed: 1, unchanged: 1 });
  const hist = await alice.get(`/api/pods/${podId}/history?path=${encodeURIComponent('a/b/readme.md')}`);
  assert.equal(hist.versions.length, 2);
});

test('quota: pod capacity and member limits are enforced', async () => {
  await alice.patch(`/api/pods/${podId}`, { memberQuota: 2 * MB });
  const over = await backup(carol, podId, 'Big', [{ path: 'big.bin', data: randomBytes(3 * MB) }]);
  assert.equal(over.status, 507);
  await alice.patch(`/api/pods/${podId}`, { memberQuota: null });

  const full = await backup(alice, podId, 'Huge', [{ path: 'huge.bin', data: randomBytes(60 * MB) }]);
  assert.equal(full.status, 507);
  const stats = (await alice.get(`/api/pods/${podId}`)).pod.stats;
  assert.ok(stats.used <= stats.capacity, 'failed upload must not leak space');

  const shrink = await alice.put(`/api/pods/${podId}/allocation`, { allocation: 10 * MB });
  assert.equal(shrink.status, 200);
});

test('retention keeps the newest N, pinned backups survive, delete frees space', async () => {
  await bob.patch(`/api/pods/${podId}/me`, { keepLast: 2 });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await backup(bob, podId, 'Phone', [{ path: 'p.bin', data: randomBytes(200 * 1024), mtime: i }]);
    ids.push(r.snapshot.id);
    if (i === 0) await bob.patch(`/api/snapshots/${r.snapshot.id}`, { pinned: true });
  }
  const list = (await bob.get(`/api/pods/${podId}/snapshots`)).snapshots.map((s) => s.id).sort();
  assert.deepEqual(list, ids.sort(), 'pinned first + newest two kept');
  const r4 = await backup(bob, podId, 'Phone', [{ path: 'p.bin', data: randomBytes(200 * 1024), mtime: 9 }]);
  assert.equal(r4.pruned, 1);

  const cantDelete = await bob.del(`/api/snapshots/${ids[0]}`);
  assert.equal(cantDelete.status, 400);
  await bob.patch(`/api/snapshots/${ids[0]}`, { pinned: false });
  const del = await bob.del(`/api/snapshots/${ids[0]}`);
  assert.ok(del.freed > 150 * 1024);
});

test('approval flow, members leaving, activity and messages', async () => {
  await alice.patch(`/api/pods/${podId}`, { requireApproval: true });
  const dave = await register('Dave');
  const code = (await alice.get(`/api/pods/${podId}`)).pod.inviteCode;
  const j = await dave.post('/api/join', { code });
  assert.equal(j.role, 'requested');
  assert.equal((await dave.get(`/api/pods/${podId}`)).status, 403);
  await alice.post(`/api/pods/${podId}/members/${dave.user.id}/approve`);
  assert.equal((await dave.get(`/api/pods/${podId}`)).me.role, 'member');

  const usedBefore = (await alice.get(`/api/pods/${podId}`)).pod.stats.used;
  assert.equal((await carol.del(`/api/pods/${podId}/members/${carol.user.id}`)).status, 200);
  const usedAfter = (await alice.get(`/api/pods/${podId}`)).pod.stats.used;
  assert.ok(usedAfter < usedBefore, 'leaving deletes the member’s backups');
  assert.equal((await bob.del(`/api/pods/${podId}/members/${alice.user.id}`)).status, 403, 'founders cannot remove each other');

  await dave.post(`/api/pods/${podId}/messages`, { body: 'Thanks for having me!' });
  const msgs = await alice.get(`/api/pods/${podId}/messages`);
  assert.equal(msgs.messages.at(-1).body, 'Thanks for having me!');
  const ev = await alice.get(`/api/pods/${podId}/events`);
  assert.ok(ev.events.some((e) => e.type === 'buddy'));
});

test('API tokens authenticate without CSRF header', async () => {
  const t = await alice.post('/api/tokens', { name: 'laptop cron' });
  assert.match(t.token, /^bb_/);
  const res = await fetch(`${base}/api/pods`, { headers: { Authorization: `Bearer ${t.token}` } });
  assert.equal(res.status, 200);
  const created = await fetch(`${base}/api/pods/${podId}/snapshots`, { method: 'POST', headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'cli' }) });
  assert.equal((await created.json()).snapshot.source, 'cli');
  await alice.del(`/api/tokens/${t.id}`);
  const revoked = await fetch(`${base}/api/pods`, { headers: { Authorization: `Bearer ${t.token}` } });
  assert.equal(revoked.status, 401);
});

test('deleting a pod removes everything', async () => {
  const wrong = await alice.del(`/api/pods/${podId}`, { confirm: 'nope' });
  assert.equal(wrong.status, 400);
  const ok = await alice.del(`/api/pods/${podId}`, { confirm: 'Family' });
  assert.equal(ok.status, 200);
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM chunks').n, 0);
});
