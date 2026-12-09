import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server.js';
import { createVault } from '../public/js/vault.js';

const CLI = fileURLToPath(new URL('../cli.js', import.meta.url));
const PASS = 'mirror test passphrase';
let app, base, dir, src, copy, podId;
const people = {};

const listen = async (a) => {
  await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${a.server.address().port}`;
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-mirror-'));
  app = createApp({ dataDir: join(dir, 'server'), quiet: true });
  base = await listen(app);
  copy = join(dir, 'copy');
});
after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(at, who, method, path, body) {
  const res = await fetch(at + path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BackupBuddy', Cookie: who.cookie || '' }, body: body && JSON.stringify(body) });
  const set = res.headers.get('set-cookie');
  if (set) who.cookie = set.split(';')[0];
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

// The server runs in this process, so the CLI must run asynchronously.
function cli(who, args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
      env: { ...process.env, BB_CONFIG_DIR: join(dir, 'no-config'), BB_SERVER: who.server || base, BB_TOKEN: who.token || '', ...env }, timeout: 60000,
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}

const pieces = (root) => (existsSync(join(root, 'pods')) ? readdirSync(join(root, 'pods'), { recursive: true }).filter((f) => /[0-9a-f]{64}$/.test(f)).length : 0);
const rows = (sql) => {
  const db = new DatabaseSync(join(copy, 'backup-buddy.db'), { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
};
const mirror = (...extra) => cli(people.bob, ['mirror', '--pod', String(podId), '--to', copy, ...extra]);

let plainId, secretId;

test('setup: two founders, one member, a plain and an encrypted backup', async () => {
  for (const name of ['alice', 'bob', 'carol']) {
    const who = (people[name] = {});
    await call(base, who, 'POST', '/api/auth/register', { name, email: `${name}@example.com`, password: 'correct horse' });
    who.token = (await call(base, who, 'POST', '/api/tokens', { name: 'test' })).body.token;
  }
  const { alice, bob, carol } = people;
  const pod = (await call(base, alice, 'POST', '/api/pods', { name: 'Mirrored', allocation: 50 * 2 ** 20 })).body.pod;
  podId = pod.id;
  await call(base, bob, 'POST', '/api/join', { code: pod.buddyCode, allocation: 50 * 2 ** 20 });
  const invite = (await call(base, alice, 'GET', `/api/pods/${podId}`)).body.pod.inviteCode;
  await call(base, carol, 'POST', '/api/join', { code: invite });

  src = join(dir, 'Documents');
  mkdirSync(src);
  writeFileSync(join(src, 'notes.txt'), 'remember the milk\n'.repeat(3000));
  writeFileSync(join(src, 'photo.bin'), randomBytes(2 ** 20));
  const plain = await cli(alice, ['backup', src, '--pod', String(podId), '--name', 'Plain']);
  assert.equal(plain.code, 0, plain.out);
  plainId = Number(plain.out.match(/Backup #(\d+)/)[1]);

  await call(base, carol, 'PUT', '/api/vault', { vault: (await createVault(PASS)).vault });
  const secret = await cli(carol, ['backup', src, '--pod', String(podId), '--name', 'Secret'], { BB_PASSPHRASE: PASS });
  assert.equal(secret.code, 0, secret.out);
  secretId = Number(secret.out.match(/Backup #(\d+)/)[1]);
});

test('only founders can copy a pod', async () => {
  const r = await cli(people.carol, ['mirror', '--pod', String(podId), '--to', join(dir, 'nope')]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Only the pod’s two founders/);
  for (const path of ['database', `pieces/${'0'.repeat(64)}`]) {
    assert.equal((await call(base, people.carol, 'GET', `/api/pods/${podId}/mirror/${path}`)).status, 403);
    assert.equal((await call(base, {}, 'GET', `/api/pods/${podId}/mirror/${path}`)).status, 401);
  }
});

test('first copy holds every piece but no passwords, sessions or tokens; the next copies nothing', async () => {
  const r = await mirror();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 backups/);
  assert.equal(pieces(copy), pieces(join(dir, 'server')));
  assert.deepEqual(rows('SELECT DISTINCT pw_hash FROM users').map((u) => u.pw_hash), ['!']);
  assert.equal(rows('SELECT * FROM sessions').length + rows('SELECT * FROM api_tokens').length, 0);
  const bytes = readFileSync(join(copy, 'backup-buddy.db'));
  assert.equal(bytes.includes('scrypt$'), false);
  assert.equal(readdirSync(join(dir, 'server', 'export-tmp')).length, 0);

  const again = await mirror();
  assert.match(again.out, /0 new pieces/);

  // Everyone in the pod can see that the copy exists.
  const seen = (await call(base, people.carol, 'GET', `/api/pods/${podId}`)).body.mirrors;
  assert.deepEqual(seen.map((m) => [m.name, m.snapshots]), [['bob', 2]]);
});

test('a folder with other files in it, or another run, is left alone', async () => {
  const mine = join(dir, 'my-stuff');
  mkdirSync(join(mine, 'pods'), { recursive: true });
  writeFileSync(join(mine, 'pods', 'keep.txt'), 'precious');
  const r = await cli(people.bob, ['mirror', '--pod', String(podId), '--to', mine]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /already has other files/);
  assert.equal(readFileSync(join(mine, 'pods', 'keep.txt'), 'utf8'), 'precious');

  writeFileSync(join(copy, 'mirror.lock'), String(process.pid));
  const busy = await mirror();
  assert.match(busy.out, /Another mirror run/);
  rmSync(join(copy, 'mirror.lock'));
});

test('a backup deleted on the server stays recoverable from the copy', async () => {
  const before = pieces(copy);
  await call(base, people.alice, 'DELETE', `/api/snapshots/${plainId}`);
  await call(base, people.carol, 'DELETE', `/api/snapshots/${secretId}`);
  assert.equal(pieces(join(dir, 'server')), 0);
  const r = await mirror();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 backups/);
  assert.equal(pieces(copy), before);
  assert.equal(readdirSync(join(copy, 'history')).length, 1);
});

test('recover: a new server from an earlier state of the copy restores both backups', async () => {
  const list = await cli({}, ['recover', copy]);
  const entry = list.out.match(/^(\d+\.db)/m)[1];
  const data = join(dir, 'recovered');
  const r = await cli({}, ['recover', copy, data, '--as-of', entry]);
  assert.equal(r.code, 0, r.out);
  const password = (email) => r.out.match(new RegExp(`${email}\\s+(\\S+)`))[1];

  const second = createApp({ dataDir: data, quiet: true });
  const at = await listen(second);
  try {
    const old = {};
    assert.equal((await call(at, old, 'POST', '/api/auth/login', { email: 'alice@example.com', password: 'correct horse' })).status, 401);
    for (const name of ['alice', 'carol']) {
      const who = {};
      assert.equal((await call(at, who, 'POST', '/api/auth/login', { email: `${name}@example.com`, password: password(`${name}@example.com`) })).status, 200);
      const token = (await call(at, who, 'POST', '/api/tokens', { name: 'again' })).body.token;
      const out = join(dir, `restored-${name}`);
      const restore = await cli({ server: at, token }, ['restore', String(name === 'alice' ? plainId : secretId), out], { BB_PASSPHRASE: PASS });
      assert.equal(restore.code, 0, restore.out);
      for (const f of ['notes.txt', 'photo.bin']) assert.deepEqual(readFileSync(join(out, 'Documents', f)), readFileSync(join(src, f)), `${name} ${f}`);
    }
  } finally {
    await second.close();
  }
});

test('removed data leaves the copy once its keep time is over', async () => {
  const r = await mirror('--keep-deleted', '0');
  assert.equal(r.code, 0, r.out);
  assert.equal(pieces(copy), 0);
  assert.equal(readdirSync(join(copy, 'history')).length, 0);
});

test('a piece damaged on the server is not copied', async () => {
  const added = await cli(people.alice, ['backup', src, '--pod', String(podId), '--name', 'Again']);
  assert.equal(added.code, 0, added.out);
  const root = join(dir, 'server', 'pods');
  const victim = join(root, readdirSync(root, { recursive: true }).find((f) => /[0-9a-f]{64}$/.test(f)));
  const data = readFileSync(victim);
  data[data.length >> 1] ^= 0xff;
  writeFileSync(victim, data);
  const r = await mirror();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /arrived damaged/);
  assert.equal(rows('SELECT * FROM snapshots').length, 0, 'previous records are kept');
});
