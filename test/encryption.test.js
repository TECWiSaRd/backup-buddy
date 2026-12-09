import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server.js';
import { createVault, unwrapMaster, Keyring, decodeRecoveryKey, wrapMaster } from '../public/js/vault.js';
import { SealedUploader, readSealedFile, openNames, deepVerify } from '../public/js/ebackup.js';
import { ZipWriter } from '../public/js/zip.js';

const MB = 1024 * 1024;
let app, base, dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-enc-'));
  app = createApp({ dataDir: dir, quiet: true });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

// A transport like the browser's: cookie session + CSRF header.
function client() {
  let cookie = '';
  const req = async (method, path, body, headers = {}) => {
    const h = { 'X-Requested-With': 'BackupBuddy', ...headers };
    if (cookie) h.Cookie = cookie;
    let payload;
    if (body instanceof Uint8Array) { payload = body; h['Content-Type'] = 'application/octet-stream'; }
    else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    const res = await fetch(base + path, { method, headers: h, body: payload });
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
    status: async (method, path, body) => (await req(method, path, body)).status,
  };
}

async function register(name) {
  const c = client();
  const r = await c.json('POST', '/api/auth/register', { name, email: `${name}@example.com`, password: 'correct horse' });
  c.user = r.user;
  return c;
}

const sha = (b) => createHash('sha256').update(b).digest('hex');
async function collect(gen) {
  const parts = [];
  for await (const p of gen) parts.push(Buffer.from(p));
  return Buffer.concat(parts);
}
const source = (buf) => async function* () { for (let i = 0; i < buf.length; i += 1 << 20) yield buf.subarray(i, i + (1 << 20)); };

async function encryptedBackup(c, keyring, podId, name, files) {
  const keys = await keyring.pod(podId);
  const { snapshot } = await c.json('POST', `/api/pods/${podId}/snapshots`, { name, encrypted: true });
  const up = new SealedUploader({ transport: c, keys, snapshotId: snapshot.id });
  const ids = await up.pathIds(files.map((f) => f.path));
  const { reused } = await c.json('POST', `/api/snapshots/${snapshot.id}/reuse`, { files: files.map((f) => ({ path: ids.get(f.path), size: f.data.length, mtime: f.mtime ?? 1000 })) });
  const skip = new Set(reused);
  for (const f of files) {
    if (skip.has(ids.get(f.path))) continue;
    await up.add({ path: f.path, size: f.data.length, mtime: f.mtime ?? 1000, open: source(f.data) });
  }
  await up.flush();
  const done = await c.json('POST', `/api/snapshots/${snapshot.id}/finish`);
  return { ...done, reused: reused.length, stats: up.stats, keys };
}

// Scan every file under the data dir (DB + chunks) for a byte string.
function diskContains(needle) {
  const n = Buffer.from(needle);
  const walk = (d) => readdirSync(d).some((name) => {
    const p = join(d, name);
    return statSync(p).isDirectory() ? walk(p) : readFileSync(p).includes(n);
  });
  return walk(dir);
}

let alice, bob, keyring, recovery, podId;
const SECRET_NAME = 'Taxes/secret-plan-2026.txt';
const SECRET_TEXT = 'The treasure is buried under the old oak tree. '.repeat(40000); // ~1.8 MB, compressible
const photo = randomBytes(2 * MB + 12345);

test('vault: create, unlock, wrong passphrase, recovery key', async () => {
  const { master, vault, recoveryKey } = await createVault('long passphrase here');
  assert.equal(vault.iterations, 600000);
  const again = await unwrapMaster(vault, 'long passphrase here');
  assert.deepEqual(Buffer.from(again), Buffer.from(master));
  await assert.rejects(unwrapMaster(vault, 'wrong passphrase'), /Wrong passphrase/);
  assert.deepEqual(Buffer.from(await decodeRecoveryKey(recoveryKey)), Buffer.from(master));
  assert.deepEqual(Buffer.from(await decodeRecoveryKey(recoveryKey.toLowerCase().replace(/-/g, ' '))), Buffer.from(master));
  const typo = (recoveryKey[0] === 'A' ? 'B' : 'A') + recoveryKey.slice(1);
  await assert.rejects(decodeRecoveryKey(typo), /typo/);
  const kr = await Keyring.open(master);
  const rewrapped = await kr.rewrap('a new passphrase');
  assert.equal(rewrapped.keyId, vault.keyId, 're-wrapping keeps the same key');
  assert.notEqual(rewrapped.salt, vault.salt);
});

test('setup: accounts, vault stored server-side only in wrapped form, live pod', async () => {
  alice = await register('alice');
  bob = await register('bob');
  const created = await createVault('alice passphrase 1');
  recovery = created.recoveryKey;
  const r = await alice.json('PUT', '/api/vault', { vault: created.vault });
  assert.equal(r.user.encryption.keyId, created.vault.keyId);
  keyring = await Keyring.open(created.master);
  assert.equal(diskContains(Buffer.from(created.master).toString('base64')), false, 'raw master key never reaches the server');

  const pod = await alice.json('POST', '/api/pods', { name: 'Secure', allocation: 40 * MB });
  podId = pod.pod.id;
  await bob.json('POST', '/api/join', { code: pod.pod.buddyCode, allocation: 40 * MB });
});

let snap1;
test('encrypted backup: server never sees names or contents', async () => {
  const r = await encryptedBackup(alice, keyring, podId, 'Laptop', [
    { path: SECRET_NAME, data: Buffer.from(SECRET_TEXT) },
    { path: 'Photos/beach.jpg', data: photo },
    { path: 'Photos/copy.jpg', data: photo },          // duplicate content
    { path: 'empty.txt', data: Buffer.alloc(0) },
  ]);
  snap1 = r.snapshot;
  assert.equal(snap1.encrypted, 1);
  assert.equal(snap1.file_count, 4);
  assert.equal(r.stats.files, 4);
  const stored = app.db.get('SELECT COALESCE(SUM(stored_size), 0) AS s FROM chunks WHERE pod_id = ?', podId).s;
  assert.ok(stored < photo.length + 200 * 1024, `duplicate photo stored once and text compressed (stored ${stored})`);

  assert.equal(diskContains('secret-plan'), false, 'file name must not appear anywhere on the server');
  assert.equal(diskContains('treasure is buried'), false, 'file content must not appear anywhere on the server');
  assert.equal(diskContains(photo.subarray(100000, 100064)), false, 'binary content must not appear on disk');
  const paths = app.db.all('SELECT path FROM files WHERE snapshot_id = ?', snap1.id).map((f) => f.path);
  assert.ok(paths.every((p) => /^e:[0-9a-f]{64}$/.test(p)));
});

test('restore: names decrypt, bytes match, zip is valid', async () => {
  const keys = await keyring.pod(podId);
  const { files } = await alice.json('GET', `/api/snapshots/${snap1.id}`);
  await openNames(keys, files);
  const names = files.map((f) => f.realPath).sort();
  assert.deepEqual(names, ['Photos/beach.jpg', 'Photos/copy.jpg', SECRET_NAME, 'empty.txt'].sort());
  const secret = files.find((f) => f.realPath === SECRET_NAME);
  const back = await collect(readSealedFile({ transport: alice, keys, snapshotId: snap1.id, fileId: secret.id }));
  assert.equal(back.toString(), SECRET_TEXT);
  const pic = files.find((f) => f.realPath === 'Photos/beach.jpg');
  assert.equal(sha(await collect(readSealedFile({ transport: alice, keys, snapshotId: snap1.id, fileId: pic.id }))), sha(photo));

  // Streaming zip (CRC computed on the fly, data descriptors).
  const parts = [];
  const zip = new ZipWriter((b) => { parts.push(Buffer.from(b)); });
  for (const f of files) await zip.addFile(f.realPath, f.size, null, f.mtime, readSealedFile({ transport: alice, keys, snapshotId: snap1.id, fileId: f.id }));
  await zip.finish();
  const zipFile = join(dir, 'enc.zip');
  writeFileSync(zipFile, Buffer.concat(parts));
  try {
    assert.match(execFileSync('unzip', ['-t', zipFile]).toString(), /No errors detected/);
    assert.equal(execFileSync('unzip', ['-p', zipFile, SECRET_NAME], { maxBuffer: 64 * MB }).toString(), SECRET_TEXT);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
});

test('server refuses to serve encrypted data in plaintext paths', async () => {
  const { files } = await alice.json('GET', `/api/snapshots/${snap1.id}`);
  assert.equal(await alice.status('GET', `/api/files/${files[0].id}/download`), 400);
  assert.equal(await alice.status('GET', `/api/snapshots/${snap1.id}/zip`), 400);
  const { snapshot } = await alice.json('POST', `/api/pods/${podId}/snapshots`, { name: 'x', encrypted: true });
  assert.equal(await alice.status('PUT', `/api/snapshots/${snapshot.id}/files?path=a.txt`, new Uint8Array([1, 2, 3])), 400);
  await alice.json('DELETE', `/api/snapshots/${snapshot.id}`);
});

test('other members cannot fetch your sealed pieces', async () => {
  const { files } = await alice.json('GET', `/api/snapshots/${snap1.id}`);
  const { chunks } = await alice.json('GET', `/api/files/${files.find((f) => f.size > 0).id}/chunks`);
  assert.equal(await bob.status('GET', `/api/snapshots/${snap1.id}/chunks/${chunks[0]}`), 403);
  assert.equal(await bob.status('GET', `/api/files/${files[0].id}/chunks`), 403);
});

test('incremental encrypted backups reuse unchanged files and dedup changed ones', async () => {
  const r = await encryptedBackup(alice, keyring, podId, 'Laptop', [
    { path: SECRET_NAME, data: Buffer.from(`${SECRET_TEXT}One more line.\n`), mtime: 2000 },
    { path: 'Photos/beach.jpg', data: photo },
    { path: 'Photos/copy.jpg', data: photo },
    { path: 'empty.txt', data: Buffer.alloc(0) },
  ]);
  assert.equal(r.reused, 3);
  assert.ok(r.snapshot.new_bytes < 100 * 1024, `changed file mostly dedups (added ${r.snapshot.new_bytes})`);

  const cmp = await alice.json('GET', `/api/snapshots/${snap1.id}/compare/${r.snapshot.id}`);
  assert.deepEqual(cmp.counts, { added: 0, removed: 0, changed: 1, unchanged: 3 });
  const keys = await keyring.pod(podId);
  assert.equal(await keys.openName(cmp.changed[0].path.slice(2), cmp.changed[0].name), SECRET_NAME);

  const pid = await keys.pathId(SECRET_NAME);
  const hist = await alice.json('GET', `/api/pods/${podId}/history?path=e:${pid}`);
  assert.equal(hist.versions.length, 2);
});

test('verification: storage check on the server, deep check on the device, tampering is caught', async () => {
  const keys = await keyring.pod(podId);
  const { files } = await alice.json('GET', `/api/snapshots/${snap1.id}`);
  await openNames(keys, files);
  const ok = await deepVerify({ transport: alice, keys, snapshotId: snap1.id, files });
  assert.equal(ok.ok, true);
  assert.equal((await alice.json('POST', `/api/snapshots/${snap1.id}/verify`)).ok, true);

  // Flip one byte inside a sealed chunk.
  const secret = files.find((f) => f.realPath === SECRET_NAME);
  const { chunks } = await alice.json('GET', `/api/files/${secret.id}/chunks`);
  const file = app.db.get('SELECT 1 FROM chunks WHERE hash = ?', chunks[0]) && join(dir, 'pods', String(podId), chunks[0].slice(0, 2), chunks[0]);
  const original = readFileSync(file);
  const evil = Buffer.from(original);
  evil[40] ^= 0xff;
  writeFileSync(file, evil);
  const bad = await deepVerify({ transport: alice, keys, snapshotId: snap1.id, files });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].path, SECRET_NAME);
  assert.match(bad.errors[0].error, /authentication/);

  truncateSync(file, 10);
  const storage = await alice.json('POST', `/api/snapshots/${snap1.id}/verify`);
  assert.equal(storage.ok, false);
  assert.equal(storage.mode, 'storage');
  unlinkSync(file);
  assert.match((await alice.json('POST', `/api/snapshots/${snap1.id}/verify`)).errors[0].error, /missing/);
  writeFileSync(file, original);
  assert.equal((await deepVerify({ transport: alice, keys, snapshotId: snap1.id, files })).ok, true);
});

test('a different key cannot read the data', async () => {
  const other = await Keyring.open(randomBytes(32));
  const keys = await other.pod(podId);
  const { files } = await alice.json('GET', `/api/snapshots/${snap1.id}`);
  await assert.rejects(openNames(keys, files), /different key/);
});

test('vault guard: no silent key replacement while encrypted backups exist', async () => {
  const { vault } = await createVault('another passphrase');
  assert.equal(await alice.status('PUT', '/api/vault', { vault }), 409);
  assert.equal(await alice.status('DELETE', '/api/vault'), 400);
  // Changing the passphrase (same key) is fine, and the recovery key still unlocks it.
  const master = await decodeRecoveryKey(recovery);
  const kr = await Keyring.open(master);
  await alice.json('PUT', '/api/vault', { vault: await kr.rewrap('brand new passphrase') });
  const fetched = await alice.json('GET', '/api/vault');
  assert.deepEqual(Buffer.from(await unwrapMaster(fetched.vault, 'brand new passphrase')), Buffer.from(master));
  assert.equal(fetched.encryptedBackups, 2);
});

test('pods can require encryption', async () => {
  await alice.json('PATCH', `/api/pods/${podId}`, { requireEncryption: true });
  assert.equal(await bob.status('POST', `/api/pods/${podId}/snapshots`, { name: 'plain' }), 400);
  assert.equal(await bob.status('POST', `/api/pods/${podId}/snapshots`, { name: 'enc', encrypted: true }), 400, 'needs a vault first');
  const { vault } = await createVault('bob passphrase!');
  await bob.json('PUT', '/api/vault', { vault });
  assert.equal(await bob.status('POST', `/api/pods/${podId}/snapshots`, { name: 'enc', encrypted: true }), 200);
});

test('abandoned sealed uploads are garbage-collected', async () => {
  const keys = await keyring.pod(podId);
  const { snapshot } = await alice.json('POST', `/api/pods/${podId}/snapshots`, { name: 'abandoned', encrypted: true });
  const sealed = await keys.sealChunk(randomBytes(300 * 1024), false);
  const before = app.db.get('SELECT used_bytes FROM pods WHERE id = ?', podId).used_bytes;
  await alice.putBytes(`/api/snapshots/${snapshot.id}/chunks/${sealed.id}`, sealed.blob, { 'X-Plain-Size': String(sealed.plainSize) });
  assert.ok(app.db.get('SELECT used_bytes FROM pods WHERE id = ?', podId).used_bytes > before);
  const { ChunkStore } = await import('../lib/store.js');
  const n = new ChunkStore(app.db, dir).gcOrphans(-1000);
  assert.ok(n >= 1);
  assert.equal(app.db.get('SELECT used_bytes FROM pods WHERE id = ?', podId).used_bytes, before);
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM chunks WHERE refs <= 0').n, 0);
});
