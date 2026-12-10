// Server-network pods: several Backup Buddy servers, each member on their own, with invites
// through an in-process accounts service. Timings are shortened so a run takes seconds.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { createApp } from '../server.js';
import { createAccountsService } from '../accounts/server.js';
import { createVault, Keyring } from '../public/js/vault.js';
import { SealedUploader, readSealedFile, openNames } from '../public/js/ebackup.js';
import { runStorage } from '../lib/mirror-client.js';

const MB = 2 ** 20;
// Small machines (a Raspberry Pi) run four servers in one process much more slowly.
const SLOW = totalmem() < 4 * 2 ** 30 ? 4 : 1;
const TIMINGS = { tickMs: 200 * SLOW, offlineMs: 2500 * SLOW, requestMs: 1500 * SLOW, checksPerTick: 50 };
let dir, service, serviceUrl;
const servers = {}; // name → { app, url, port }
const people = {};  // name → client

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function startServer(name, port = 0) {
  const app = createApp({ dataDir: join(dir, name), quiet: true, directoryUrl: serviceUrl, networkTimings: TIMINGS, sharedAccounts: {} });
  await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
  const p = app.server.address().port;
  servers[name] = { app, url: `http://127.0.0.1:${p}`, port: p };
  return servers[name];
}
async function stopServer(name) {
  await servers[name].app.close();
}

function client(base) {
  let cookie = '';
  const req = async (method, path, body, headers = {}) => {
    const h = { 'X-Requested-With': 'BackupBuddy', ...headers };
    if (cookie) h.Cookie = cookie;
    let payload;
    if (body instanceof Uint8Array) { payload = body; h['Content-Type'] = 'application/octet-stream'; }
    else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    const res = await fetch(base() + path, { method, headers: h, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  const json = async (method, path, body) => {
    const res = await req(method, path, body);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || res.status); e.status = res.status; e.data = data; throw e; }
    return data;
  };
  return {
    json,
    putBytes: async (path, bytes, headers) => {
      const res = await req('PUT', path, bytes, headers);
      const data = await res.json();
      if (!res.ok) { const e = new Error(data.error); e.status = res.status; e.data = data; throw e; }
      return data;
    },
    getBytes: async (path) => {
      const res = await req('GET', path);
      if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

async function person(name, server, vault) {
  const c = client(() => servers[server].url);
  c.server = server;
  await c.json('POST', '/api/auth/register', { name, email: `${name}@example.com`, password: 'correct horse' });
  const v = vault || await createVault(`${name} passphrase`);
  await c.json('PUT', '/api/vault', { vault: v.vault });
  c.vault = v;
  c.keyring = await Keyring.open(v.master.slice());
  people[name] = c;
  return c;
}

const source = (buf) => async function* () { for (let i = 0; i < buf.length; i += MB) yield buf.subarray(i, i + MB); };
async function backup(c, podId, name, files) {
  const { pod } = await c.json('GET', `/api/pods/${podId}`);
  const keys = await c.keyring.pod(pod.keyScope);
  const { snapshot } = await c.json('POST', `/api/pods/${podId}/snapshots`, { name, encrypted: true });
  const up = new SealedUploader({ transport: c, keys, snapshotId: snapshot.id });
  await up.pathIds(files.map((f) => f.path));
  for (const f of files) await up.add({ path: f.path, size: f.data.length, mtime: 1000, open: source(f.data) });
  await up.flush();
  return (await c.json('POST', `/api/snapshots/${snapshot.id}/finish`)).snapshot;
}
async function restore(c, podId, snapshotId) {
  const { pod } = await c.json('GET', `/api/pods/${podId}`);
  const keys = await c.keyring.pod(pod.keyScope);
  const { files } = await c.json('GET', `/api/snapshots/${snapshotId}`);
  await openNames(keys, files);
  const out = {};
  for (const f of files) {
    const parts = [];
    for await (const p of readSealedFile({ transport: c, keys, snapshotId, fileId: f.id })) parts.push(Buffer.from(p));
    out[f.realPath] = Buffer.concat(parts);
  }
  return out;
}

const net = async (c, podId) => (await c.json('GET', `/api/pods/${podId}`)).network;
async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms * SLOW;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}
const heldFiles = (server) => {
  const out = [];
  const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); if (n.isDirectory()) walk(p); else if (/^e[0-9a-f]{64}$/.test(n.name)) out.push(p); } };
  try { walk(join(dir, server, 'net')); } catch { /* none */ }
  return out;
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-network-'));
  service = createAccountsService({ dataDir: join(dir, 'service'), adminToken: 'admin-token-for-tests-0123456789', workBits: 4, quiet: true });
  await new Promise((r) => service.server.listen(0, '127.0.0.1', r));
  serviceUrl = `http://127.0.0.1:${service.server.address().port}`;
  for (const n of ['A', 'B', 'C', 'D']) await startServer(n);
});
after(async () => {
  for (const s of Object.values(servers)) await s.app.close().catch(() => {});
  await service.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

let podA, podB, podC, podD, recoveryA, firstSnap;
const fileOne = randomBytes(900 * 1024);
const fileTwo = Buffer.from('Notes that matter. '.repeat(20000));

test('create a network pod: encryption required, recovery key, invites need an admin', async () => {
  const alice = await person('alice', 'A');
  await assert.rejects(alice.json('POST', '/api/pods', { name: 'Net', storage: 'network', allocation: 40 * MB, address: 'not a url' }), /address/);
  const r = await alice.json('POST', '/api/pods', { name: 'Net', storage: 'network', allocation: 60 * MB, address: servers.A.url });
  assert.match(r.recoveryKey, /^[2-9A-Z]{5}(-[2-9A-Z]{5}){4}$/);
  recoveryA = r.recoveryKey;
  podA = r.pod.id;
  assert.equal(r.pod.storage, 'network');
  assert.equal(r.pod.requireEncryption, true);
  assert.equal(r.network.admin, true);
  assert.equal(r.network.members.length, 1);
  assert.equal(r.pod.stats.capacity, 30 * MB, 'half the pledge: every piece is kept twice');
  await assert.rejects(alice.json('POST', `/api/pods/${podA}/snapshots`, { name: 'plain', encrypted: false }), /encrypted/);
});

test('one-time invite codes: claimed once through the service, then servers talk directly', async () => {
  const alice = people.alice;
  const bob = await person('bob', 'B');
  const carol = await person('carol', 'C');
  const { code, expiresAt } = await alice.json('POST', `/api/pods/${podA}/network/invites`);
  assert.match(code, /^[2-9A-Z]{4}(-[2-9A-Z]{4}){3}$/);
  assert.ok(expiresAt > Date.now() + 6 * 864e5);
  // Only an id derived from the code and a sealed blob reach the service.
  const row = service.db.prepare('SELECT * FROM invites').get();
  assert.ok(!row.blob.includes('127.0.0.1') && !row.id.includes(code.replace(/-/g, '')));

  const j = await bob.json('POST', '/api/network/join', { code: code.toLowerCase().replace(/-/g, ' '), pledge: 40 * MB, address: servers.B.url });
  podB = j.pod.id;
  assert.match(j.recoveryKey, /^[2-9A-Z]{5}(-[2-9A-Z]{5}){4}$/);
  assert.equal(j.network.members.length, 2);
  assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0, 'deleted from the service when claimed');
  await assert.rejects(carol.json('POST', '/api/network/join', { code, pledge: 40 * MB, address: servers.C.url }), (e) => e.status === 404);

  // Not an admin: can't invite.
  await assert.rejects(bob.json('POST', `/api/pods/${podB}/network/invites`), (e) => e.status === 403);

  const second = await alice.json('POST', `/api/pods/${podA}/network/invites`);
  podC = (await carol.json('POST', '/api/network/join', { code: second.code, pledge: 40 * MB, address: servers.C.url })).pod.id;
  const dave = await person('dave', 'D');
  const third = await alice.json('POST', `/api/pods/${podA}/network/invites`);
  podD = (await dave.json('POST', '/api/network/join', { code: third.code, pledge: 40 * MB, address: servers.D.url })).pod.id;

  // Everyone learns about everyone, with addresses, without the service.
  for (const [c, id] of [[alice, podA], [bob, podB], [carol, podC], [dave, podD]]) {
    await until(`${c.server} sees 4 online members`, async () => {
      const n = await net(c, id);
      return n.members.length === 4 && n.members.every((m) => m.online);
    });
  }
  const n = await net(alice, podA);
  assert.deepEqual(n.invites.filter((i) => i.usedAt).map((i) => i.usedName).sort(), ['bob', 'carol', 'dave']);
});

test('backups are copied to two other members, and restore on the owner’s server', async () => {
  const alice = people.alice;
  firstSnap = await backup(alice, podA, 'Docs', [{ path: 'one.bin', data: fileOne }, { path: 'notes.txt', data: fileTwo }]);
  await until('every piece has 2 copies', async () => {
    const n = await net(alice, podA);
    return n.copies.pieces > 0 && n.copies.full === n.copies.pieces;
  });
  const total = heldFiles('B').length + heldFiles('C').length + heldFiles('D').length;
  const pieces = (await net(alice, podA)).copies.pieces;
  assert.equal(total, pieces * 2);
  assert.equal(heldFiles('A').length, 0, 'the owner keeps its own pieces in its pod, not as held pieces');
  // Everyone can see everyone's usage.
  await until('usage reaches the others', async () => {
    const m = (await net(people.bob, podB)).members.find((x) => x.name === 'alice');
    return m.stored > 0;
  });
  const back = await restore(alice, podA, firstSnap.id);
  assert.equal(sha(back['one.bin']), sha(fileOne));
  assert.equal(back['notes.txt'].toString(), fileTwo.toString());
});

test('a missing copy is noticed and copied again', async () => {
  const victim = heldFiles('B')[0] ? 'B' : heldFiles('C')[0] ? 'C' : 'D';
  const lost = heldFiles(victim);
  for (const f of lost) unlinkSync(f);
  await until('copies repaired', async () => {
    const n = await net(people.alice, podA);
    return n.copies.full === n.copies.pieces && heldFiles('B').length + heldFiles('C').length + heldFiles('D').length === n.copies.pieces * 2;
  });
  const events = (await people.alice.json('GET', `/api/pods/${podA}/events`)).events;
  assert.ok(events.some((e) => e.type === 'repair'));
});

test('a member offline for the grace period: its copies are replaced, extras removed when it returns', async () => {
  const before = heldFiles('C').length;
  assert.ok(before > 0 || heldFiles('B').length > 0);
  const off = heldFiles('C').length ? 'C' : 'B';
  const port = servers[off].port;
  await stopServer(off);
  await until('copies made elsewhere', async () => {
    const n = await net(people.alice, podA);
    const m = n.members.find((x) => x.name === (off === 'C' ? 'carol' : 'bob'));
    return !m.counted && n.copies.full === n.copies.pieces;
  }, 20000);
  await startServer(off, port);
  await until('extras removed after it returns', async () => {
    const n = await net(people.alice, podA);
    const total = heldFiles('B').length + heldFiles('C').length + heldFiles('D').length;
    return n.members.every((m) => m.online) && total === n.copies.pieces * 2;
  }, 20000);
});

test('lowering a pledge moves pieces to members with room, or says how far it can go now', async () => {
  const { alice, bob } = people;
  const big = await backup(alice, podA, 'Big', [{ path: 'big.bin', data: randomBytes(20 * MB) }]);
  await until('big backup copied', async () => { const n = await net(alice, podA); return n.copies.full === n.copies.pieces; }, 30000);
  await until('bob’s report is current', async () => (await net(bob, podB)).members.find((m) => m.me).held > 10 * MB);
  const me = (await net(bob, podB)).members.find((m) => m.me);

  // No room for Bob's pieces anywhere else (as Bob's server sees it): it says how far.
  const db = servers.B.app.db;
  const nw = servers.B.app.network;
  nw.closed = true; // hold Bob's check-ins, so the others' reports stay as set here
  await Promise.all([...nw.busy.values()].map((b) => b.promise.catch(() => {})));
  const saved = db.prepare('SELECT member_id, pledge FROM net_peers WHERE pod_id = ?').all(podB);
  db.prepare('UPDATE net_peers SET pledge = held + ? WHERE pod_id = ?').run(MB, podB);
  await assert.rejects(bob.json('PUT', `/api/pods/${podB}/allocation`, { allocation: 10 * MB }), /You can lower your pledge to/);
  for (const r of saved) db.prepare('UPDATE net_peers SET pledge = ? WHERE pod_id = ? AND member_id = ?').run(r.pledge, podB, r.member_id);
  nw.closed = false;

  await bob.json('PUT', `/api/pods/${podB}/allocation`, { allocation: 10 * MB });
  await until('pieces moved off bob', async () => {
    const n = await net(alice, podA);
    return (await net(bob, podB)).members.find((m) => m.me).held <= 10 * MB && n.copies.full === n.copies.pieces;
  }, 30000);
  assert.ok(me.held > 10 * MB);
  await bob.json('PUT', `/api/pods/${podB}/allocation`, { allocation: 40 * MB });

  // Deleting a backup deletes its pieces from the other members too.
  const heldBefore = heldFiles('B').length + heldFiles('C').length + heldFiles('D').length;
  await alice.json('DELETE', `/api/snapshots/${big.id}`);
  await until('pieces deleted elsewhere', async () => {
    const n = await net(alice, podA);
    const total = heldFiles('B').length + heldFiles('C').length + heldFiles('D').length;
    return total < heldBefore && total === n.copies.pieces * 2;
  });
});

test('admin requests: granted after 7 days if every other non-admin approves and no admin refuses', async () => {
  const { bob, carol, dave, alice } = people;
  await bob.json('POST', `/api/pods/${podB}/network/admin-requests`);
  const req = await until('carol sees the request', async () => (await net(carol, podC)).requests.find((r) => r.name === 'bob'));
  await carol.json('POST', `/api/pods/${podC}/network/admin-requests/${req.id}`, { approve: true });
  await until('dave sees it', async () => (await net(dave, podD)).requests.length);
  await dave.json('POST', `/api/pods/${podD}/network/admin-requests/${req.id}`, { approve: true });
  await until('bob is an admin everywhere', async () => {
    for (const [c, id] of [[alice, podA], [bob, podB], [carol, podC], [dave, podD]]) {
      if (!(await net(c, id)).members.find((m) => m.name === 'bob').admin) return false;
    }
    return true;
  });
  const ev = (await alice.json('GET', `/api/pods/${podA}/events`)).events;
  assert.ok(ev.some((e) => /bob became an admin/.test(e.detail)));

  // An admin refusing stops it.
  await carol.json('POST', `/api/pods/${podC}/network/admin-requests`);
  const r2 = await until('alice sees carol’s request', async () => (await net(alice, podA)).requests.find((r) => r.name === 'carol'));
  await alice.json('POST', `/api/pods/${podA}/network/admin-requests/${r2.id}`, { approve: false });
  await until('dave sees it', async () => (await net(dave, podD)).requests.find((r) => r.name === 'carol'));
  await dave.json('POST', `/api/pods/${podD}/network/admin-requests/${r2.id}`, { approve: true });
  await sleep(TIMINGS.requestMs + 1500 * SLOW);
  assert.equal((await net(carol, podC)).members.find((m) => m.me).admin, false);
});

test('settings live in the shared roster; only admins change them', async () => {
  await assert.rejects(people.carol.json('PATCH', `/api/pods/${podC}`, { keepDays: 5 }), (e) => e.status === 403);
  await people.alice.json('PATCH', `/api/pods/${podA}`, { keepDays: 14, memberLimit: 5 * MB, name: 'Net 2' });
  await until('everyone has the new settings', async () => {
    const n = await net(people.dave, podD);
    return n.settings.keepDays === 14 && n.settings.memberLimit === 5 * MB;
  });
  const { pod } = await people.dave.json('GET', `/api/pods/${podD}`);
  assert.equal(pod.name, 'Net 2');
  assert.equal(pod.stats.capacity, 5 * MB);
  await people.alice.json('PATCH', `/api/pods/${podA}`, { memberLimit: null });
});

test('clean-up removes unpinned versions past the age, keeping the newest of each name', async () => {
  const alice = people.alice;
  const s2 = await backup(alice, podA, 'Docs', [{ path: 'notes.txt', data: fileTwo }]);
  const app = servers.A.app;
  app.db.run('UPDATE snapshots SET finished_at = ? WHERE id IN (?, ?)', Date.now() - 20 * 864e5, firstSnap.id, s2.id);
  servers.A.app.network.lastRetention.clear();
  await until('old version removed', async () => {
    const { snapshots } = await alice.json('GET', `/api/pods/${podA}/snapshots`);
    return snapshots.length === 1 && snapshots[0].id === s2.id;
  });
  // Its pieces are deleted from the other members too.
  await until('held pieces shrink', async () => {
    const n = await net(alice, podA);
    return heldFiles('B').length + heldFiles('C').length + heldFiles('D').length === n.copies.pieces * 2;
  });
});

test('recovery: a lost server comes back from the recovery key and any member’s address', async () => {
  const alice = people.alice;
  const { snapshots } = await alice.json('GET', `/api/pods/${podA}/snapshots`);
  const snapBefore = snapshots[0];
  const original = await restore(alice, podA, snapBefore.id);
  await until('index copied', async () => {
    const rows = servers.B.app.db.prepare("SELECT 1 FROM net_peers").all();
    return rows.length && heldFiles('B').length >= 0 && readdirSync(join(dir, 'B', 'net'), { recursive: true }).some((f) => String(f).endsWith('index.bin'));
  });
  await until('every member has the latest records', () => {
    const db = servers.A.app.db;
    const v = db.prepare('SELECT index_version FROM net_pods WHERE pod_id = ?').get(podA).index_version;
    return db.prepare('SELECT MIN(index_sent) AS m FROM net_peers WHERE pod_id = ?').get(podA).m === v;
  });
  await stopServer('A');
  rmSync(join(dir, 'A'), { recursive: true, force: true });
  await startServer('A2');
  const again = client(() => servers.A2.url);
  await again.json('POST', '/api/auth/register', { name: 'alice', email: 'alice@example.com', password: 'correct horse' });
  await again.json('PUT', '/api/vault', { vault: alice.vault.vault });
  again.keyring = alice.keyring;
  await assert.rejects(again.json('POST', '/api/network/recover', { recoveryKey: 'AAAAA-AAAAA-AAAAA-AAAAA-AAAAA', memberAddress: servers.B.url, address: servers.A2.url }), (e) => e.status === 404);
  const r = await again.json('POST', '/api/network/recover', { recoveryKey: recoveryA.toLowerCase(), memberAddress: servers.B.url, address: servers.A2.url, pledge: 40 * MB });
  assert.equal(r.recovered, 1);
  assert.equal(r.network.admin, true);
  const newPod = r.pod.id;
  const { snapshots: back } = await again.json('GET', `/api/pods/${newPod}/snapshots`);
  assert.equal(back.length, 1);
  const files = await restore(again, newPod, back[0].id);
  assert.equal(files['notes.txt'].toString(), original['notes.txt'].toString());
  // The others now reach the recovered server at its new address.
  await until('others see alice online again', async () => (await net(people.bob, podB)).members.find((m) => m.name === 'alice').online);
  podA = newPod;
  people.alice = again;
  again.server = 'A2';
});

test('an admin removes a member; a member leaves', async () => {
  const { alice, dave, carol, bob } = people;
  const daveId = (await net(alice, podA)).members.find((m) => m.name === 'dave').id;
  await alice.json('DELETE', `/api/pods/${podA}/network/members/${daveId}`);
  await until('dave knows he was removed', async () => (await net(dave, podD)).state === 'removed', 10000);
  assert.ok((await net(dave, podD)).members.find((m) => m.me), 'the page still lists this server');
  assert.equal(heldFiles('D').length, 0, 'nothing kept for others any more');
  await until('bob forgets dave', async () => !(await net(bob, podB)).members.some((m) => m.name === 'dave'));

  const { pod } = await carol.json('GET', `/api/pods/${podC}`);
  await carol.json('DELETE', `/api/pods/${podC}`, { confirm: pod.name });
  await until('carol is gone for alice', async () => !(await net(alice, podA)).members.some((m) => m.name === 'carol'));
  await until('copies on bob only', async () => {
    const n = await net(alice, podA);
    return n.target === 1 && n.copies.full === n.copies.pieces;
  });
});

test('a pledge kept on a storage server: pieces move there and come back when needed', async () => {
  const { alice, bob } = people;
  const token = (await bob.json('POST', '/api/tokens', { name: 'Storage app' })).token;
  const base = servers.B.url;
  const req = async (method, path, init = {}) => {
    const res = await fetch(base + path, { method, ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
    if (!res.ok) { let data = {}; try { data = await res.json(); } catch { /* empty */ } throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data }); }
    return res;
  };
  const api = {
    base,
    json: async (m, p, b) => (await req(m, p, b === undefined ? {} : { body: JSON.stringify(b), headers: { 'Content-Type': 'application/json' } })).json(),
    getBytes: async (p) => new Uint8Array(await (await req('GET', p)).arrayBuffer()),
    getStream: async (p) => (await req('GET', p)).body,
    putBytes: async (p, bytes) => (await req('PUT', p, { body: bytes, headers: { 'Content-Type': 'application/octet-stream' } })).json(),
  };
  await bob.json('PUT', `/api/pods/${podB}/network/location`, { location: 'storage' });
  const stop = new AbortController();
  const storageDir = join(dir, 'bob-storage');
  const running = runStorage({ api, dir: storageDir, name: 'bob-nas', log: () => {}, signal: stop.signal, pollWait: 500 });
  try {
    const onStorage = () => { const out = []; const walk = (d) => { try { for (const n of readdirSync(d, { withFileTypes: true })) { const q = join(d, n.name); if (n.isDirectory()) walk(q); else if (/^e[0-9a-f]{64}$/.test(n.name)) out.push(q); } } catch { /* none yet */ } }; walk(storageDir); return out; };
    await until('pieces moved to the storage server', async () => onStorage().length > 0 && heldFiles('B').length === 0);
    // Spot-checks still pass: Bob's server asks the storage app for the bytes.
    const db = servers.A2.app.db;
    db.prepare('UPDATE net_copies SET checked_at = 0').run();
    await sleep(1500 * SLOW);
    const n = await net(alice, podA);
    assert.equal(n.copies.full, n.copies.pieces);
    // A piece missing from Alice's server comes back from the storage server.
    const { snapshots } = await alice.json('GET', `/api/pods/${podA}/snapshots`);
    const piece = db.prepare("SELECT hash FROM chunks WHERE pod_id = ? AND refs > 0 LIMIT 1").get(podA).hash;
    unlinkSync(servers.A2.app.store.path(podA, piece));
    db.prepare('UPDATE chunks SET on_host = 0 WHERE pod_id = ? AND hash = ?').run(podA, piece);
    const files = await restore(alice, podA, snapshots[0].id);
    assert.equal(files['notes.txt'].toString(), fileTwo.toString());
  } finally {
    stop.abort();
    await running;
  }
});

test('peer endpoints refuse unsigned or unknown callers', async () => {
  const res = await fetch(`${servers.B.url}/api/net/hello`, { method: 'POST', headers: { 'X-BB-Time': String(Date.now()), 'X-BB-Net': 'x' }, body: '{}' });
  assert.equal(res.status, 404);
  const res2 = await fetch(`${servers.B.url}/api/net/hello`, { method: 'POST', body: '{}' });
  assert.equal(res2.status, 401);
  void statSync;
});
