import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.js';
import { createAccountsService } from '../accounts/server.js';
import { createVault } from '../public/js/vault.js';

const ADMIN = 'admin-token-for-tests-0123456789';
let dir, service, serviceUrl;
const servers = {};

const listen = async (a) => {
  await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${a.server.address().port}`;
};

async function call(base, who, method, path, body, headers = {}) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BackupBuddy', Cookie: who.cookie || '', ...headers }, body: body && JSON.stringify(body) });
  const set = res.headers.get('set-cookie');
  if (set) who.cookie = set.split(';')[0];
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}
const admin = (method, path, body) => call(serviceUrl, {}, method, path, body, { Authorization: `Bearer ${ADMIN}` });

// refreshMs 0: re-check accounts on every request, so changes show up at once.
async function start(name, key, { shared = true } = {}) {
  servers[name]?.app && await servers[name].app.close();
  const app = createApp({ dataDir: join(dir, name), quiet: true, sharedAccounts: shared ? { url: serviceUrl, key, refreshMs: 0 } : {} });
  servers[name] = { app, url: await listen(app), key };
  await new Promise((r) => setTimeout(r, 100)); // let the start-up import finish
  return servers[name].url;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-accounts-'));
  service = createAccountsService({ dataDir: join(dir, 'service'), adminToken: ADMIN });
  serviceUrl = await listen(service);
});
after(async () => {
  for (const s of Object.values(servers)) await s.app.close().catch(() => {});
  await service.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

const alice = {}, aliceOnB = {};
let A, B;

test('servers need a key from the admin', async () => {
  assert.equal((await call(serviceUrl, {}, 'GET', '/admin/servers', undefined, { Authorization: 'Bearer wrong' })).status, 401);
  const a = await admin('POST', '/admin/servers', { name: 'A' });
  const b = await admin('POST', '/admin/servers', { name: 'B' });
  assert.match(a.key, /^srv_/);
  assert.equal((await admin('POST', '/admin/servers', { name: 'A' })).status, 409);
  A = await start('A', a.key);
  B = await start('B', b.key);

  const stranger = await start('stranger', 'srv_made_up');
  const r = await call(stranger, {}, 'POST', '/api/auth/register', { name: 'X', email: 'x@example.com', password: 'correct horse' });
  assert.equal(r.status, 503);
  assert.match(r.error, /ACCOUNTS_KEY/);
});

test('an account made on one server signs in on another', async () => {
  const r = await call(A, alice, 'POST', '/api/auth/register', { name: 'Alice', email: 'alice@example.com', password: 'correct horse' });
  assert.equal(r.status, 200, r.error);
  assert.equal((await call(B, aliceOnB, 'POST', '/api/auth/login', { email: 'alice@example.com', password: 'wrong password' })).status, 401);
  assert.equal((await call(B, aliceOnB, 'POST', '/api/auth/login', { email: 'ALICE@example.com', password: 'correct horse' })).status, 200);
  assert.equal((await call(B, {}, 'POST', '/api/auth/register', { name: 'Imposter', email: 'alice@example.com', password: 'other password' })).status, 409);
  assert.equal((await call(B, aliceOnB, 'GET', '/api/system')).sharedAccounts, new URL(serviceUrl).host);
  // Each server keeps its own check of the password, for when the service is away.
  for (const s of ['A', 'B']) assert.match(servers[s].app.db.get('SELECT pw_hash FROM users').pw_hash, /^scrypt\$/);
});

test('name and encryption key follow the account', async () => {
  await call(B, aliceOnB, 'PATCH', '/api/me', { name: 'Alice Liddell' });
  assert.equal((await call(A, alice, 'GET', '/api/me')).user.name, 'Alice Liddell');
  const { vault } = await createVault('alice passphrase 1');
  await call(A, alice, 'PUT', '/api/vault', { vault });
  assert.equal((await call(B, aliceOnB, 'GET', '/api/vault')).vault.keyId, vault.keyId);
  assert.equal((await call(B, aliceOnB, 'GET', '/api/me')).user.encryption.keyId, vault.keyId);
});

test('a key with encrypted backups on one server cannot be replaced from another', async () => {
  const bob = {};
  await call(B, bob, 'POST', '/api/auth/register', { name: 'Bob', email: 'bob@example.com', password: 'correct horse' });
  const pod = (await call(B, aliceOnB, 'POST', '/api/pods', { name: 'P', allocation: 20 * 2 ** 20 })).pod;
  await call(B, bob, 'POST', '/api/join', { code: pod.buddyCode, allocation: 20 * 2 ** 20 });
  assert.equal((await call(B, aliceOnB, 'POST', `/api/pods/${pod.id}/snapshots`, { name: 'S', encrypted: true })).status, 200);
  await call(B, aliceOnB, 'GET', '/api/me'); // B reports that the key is in use
  const other = (await createVault('a different passphrase')).vault;
  const r = await call(A, alice, 'PUT', '/api/vault', { vault: other });
  assert.equal(r.status, 409);
  assert.equal((await call(A, alice, 'DELETE', '/api/vault')).status, 400);
});

test('a server cannot touch accounts that never signed in to it', async () => {
  const id = (await admin('GET', '/admin/servers')).servers.length && service.db.prepare("SELECT id FROM accounts WHERE email = 'bob@example.com'").get().id;
  const r = await call(serviceUrl, {}, 'GET', `/v1/accounts/${id}/vault`, undefined, { Authorization: `Bearer ${servers.A.key}` });
  assert.equal(r.status, 404);
});

test('a password change works everywhere and signs out other servers', async () => {
  const r = await call(A, alice, 'POST', '/api/me/password', { current: 'correct horse', next: 'battery staple' });
  assert.equal(r.status, 200, r.error);
  assert.equal((await call(A, alice, 'GET', '/api/me')).user.email, 'alice@example.com');
  assert.equal((await call(B, aliceOnB, 'GET', '/api/me')).user, null);
  assert.equal((await call(B, aliceOnB, 'POST', '/api/auth/login', { email: 'alice@example.com', password: 'correct horse' })).status, 401);
  assert.equal((await call(B, aliceOnB, 'POST', '/api/auth/login', { email: 'alice@example.com', password: 'battery staple' })).status, 200);
});

test('a server that joins later brings its accounts, and nobody can take them over', async () => {
  // C starts with accounts of its own.
  const C0 = await start('C', null, { shared: false });
  const dave = {}, erin = {};
  await call(C0, dave, 'POST', '/api/auth/register', { name: 'Dave', email: 'dave@example.com', password: 'dave password' });
  await call(C0, erin, 'POST', '/api/auth/register', { name: 'Erin', email: 'erin@example.com', password: 'erin password' });
  const pod = (await call(C0, erin, 'POST', '/api/pods', { name: 'Erin’s pod', allocation: 20 * 2 ** 20 })).pod;
  // Someone else registers Erin's email elsewhere first.
  await call(A, {}, 'POST', '/api/auth/register', { name: 'Not Erin', email: 'erin@example.com', password: 'attacker password' });

  const c = await admin('POST', '/admin/servers', { name: 'C' });
  const C = await start('C', c.key);
  // Dave moved over with his password: it works on C, and on A too.
  assert.equal((await call(C, {}, 'POST', '/api/auth/login', { email: 'dave@example.com', password: 'dave password' })).status, 200);
  assert.equal((await call(A, {}, 'POST', '/api/auth/login', { email: 'dave@example.com', password: 'dave password' })).status, 200);
  // Sessions from before the switch must sign in again.
  assert.equal((await call(C, erin, 'GET', '/api/me')).user, null);

  // The shared "erin" can't take over C's Erin without her old password.
  const attempt = await call(C, {}, 'POST', '/api/auth/login', { email: 'erin@example.com', password: 'attacker password' });
  assert.equal(attempt.status, 409);
  assert.equal(attempt.code, 'old-password');
  assert.equal((await call(C, {}, 'POST', '/api/auth/login', { email: 'erin@example.com', password: 'attacker password', oldPassword: 'guess' })).status, 409);
  // With both passwords, the accounts are joined and the old pods are still there.
  const joined = {};
  assert.equal((await call(C, joined, 'POST', '/api/auth/login', { email: 'erin@example.com', password: 'attacker password', oldPassword: 'erin password' })).status, 200);
  assert.deepEqual((await call(C, joined, 'GET', '/api/pods')).pods.map((p) => p.id), [pod.id]);
});

test('logins unused for 3 months leave the service; servers put them back', async () => {
  const pat = {}, patOnB = {};
  await call(A, pat, 'POST', '/api/auth/register', { name: 'Pat', email: 'pat@example.com', password: 'pat password' });
  await call(A, pat, 'PUT', '/api/vault', { vault: (await createVault('pat passphrase')).vault });
  await call(B, patOnB, 'POST', '/api/auth/login', { email: 'pat@example.com', password: 'pat password' });
  const old = Date.now() - 100 * 864e5;
  const age = () => service.db.prepare("UPDATE accounts SET last_used_at = ?, created_at = ? WHERE email = 'pat@example.com'").run(old, old);
  const exists = () => !!service.db.prepare("SELECT 1 FROM accounts WHERE email = 'pat@example.com'").get();
  const keyId = (await call(A, pat, 'GET', '/api/me')).user.encryption.keyId;
  assert.ok(keyId);
  age();
  service.cleanup();
  assert.equal(exists(), false);
  // Signed in on A: the next check puts the login back, with the encryption key.
  assert.equal((await call(A, pat, 'GET', '/api/me')).user.encryption.keyId, keyId);
  assert.equal(exists(), true);
  // Signing in on B after another removal works too, and links B to the new login.
  age();
  service.cleanup();
  assert.equal((await call(B, {}, 'POST', '/api/auth/login', { email: 'pat@example.com', password: 'wrong password' })).status, 401);
  assert.equal((await call(B, patOnB, 'POST', '/api/auth/login', { email: 'pat@example.com', password: 'pat password' })).status, 200);
  assert.equal(exists(), true);
  // A can't prove Pat's password to the new login by itself: Pat signs in on A once more.
  assert.equal((await call(A, pat, 'GET', '/api/me')).user, null);
  assert.equal((await call(A, pat, 'POST', '/api/auth/login', { email: 'pat@example.com', password: 'pat password' })).status, 200);
  assert.equal((await call(A, pat, 'GET', '/api/me')).user.encryption.keyId, keyId);
  assert.equal((await call(B, patOnB, 'GET', '/api/me')).user.encryption.keyId, keyId);
  // Activity keeps a login: syncs count as use.
  const used = service.db.prepare("SELECT last_used_at FROM accounts WHERE email = 'pat@example.com'").get().last_used_at;
  assert.ok(used > Date.now() - 60e3);
});

test('servers without a srv_ key sign their requests and solve a puzzle', async () => {
  assert.equal((await call(serviceUrl, {}, 'POST', '/v1/login', { email: 'x@example.com', password: 'x' })).code, 'signature');
  const K = await start('K', undefined);
  const kim = {};
  assert.equal((await call(K, kim, 'POST', '/api/auth/register', { name: 'Kim', email: 'kim@example.com', password: 'kim password' })).status, 200);
  assert.equal((await call(A, {}, 'POST', '/api/auth/login', { email: 'kim@example.com', password: 'kim password' })).status, 200);
  const row = service.db.prepare('SELECT * FROM servers WHERE public_key IS NOT NULL').get();
  assert.ok(row && row.name.startsWith('server-'));
  // The same key again is the same server.
  const K2 = await start('K', undefined);
  assert.equal((await call(K2, {}, 'POST', '/api/auth/login', { email: 'kim@example.com', password: 'kim password' })).status, 200);
  assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM servers WHERE public_key IS NOT NULL').get().n, 1);
});

test('if the service is down, signed-in people carry on, and can sign in with the password this server knows', async () => {
  const { vault } = await call(A, alice, 'GET', '/api/vault');
  await service.close();
  assert.equal((await call(A, alice, 'GET', '/api/pods')).status, 200);
  assert.equal((await call(A, alice, 'GET', '/api/vault')).vault.keyId, vault.keyId);
  assert.equal((await call(A, {}, 'POST', '/api/auth/login', { email: 'alice@example.com', password: 'wrong password' })).status, 503);
  assert.equal((await call(A, {}, 'POST', '/api/auth/login', { email: 'alice@example.com', password: 'battery staple' })).status, 200);
  const r = await call(A, {}, 'POST', '/api/auth/register', { name: 'New', email: 'new@example.com', password: 'new password' });
  assert.equal(r.status, 503);
  assert.match(r.error, /Can’t reach the account service/);
});
