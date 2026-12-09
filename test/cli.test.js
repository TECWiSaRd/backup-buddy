import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, symlinkSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import { createVault } from '../public/js/vault.js';

const CLI = fileURLToPath(new URL('../cli.js', import.meta.url));
let app, base, dir, cfgDir, src;
let cookie = '';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bb-cli-'));
  cfgDir = join(dir, 'config');
  app = createApp({ dataDir: join(dir, 'data'), quiet: true });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const api = async (method, path, body, c = { v: cookie }) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BackupBuddy', Cookie: c.v }, body: body && JSON.stringify(body) });
  const set = res.headers.get('set-cookie');
  if (set) c.v = set.split(';')[0];
  return res.json();
};

// The server runs in this process, so the CLI must run asynchronously.
function cli(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env: { ...process.env, BB_CONFIG_DIR: cfgDir, ...env }, timeout: 60000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, out: stdout + stderr });
    });
  });
}

const PASS = 'cli test passphrase 42';

test('setup: account, token, live pod, source folder', async () => {
  const a = { v: '' };
  await api('POST', '/api/auth/register', { name: 'Cli User', email: 'cli@example.com', password: 'correct horse' }, a);
  cookie = a.v;
  const b = { v: '' };
  await api('POST', '/api/auth/register', { name: 'Buddy', email: 'buddy@example.com', password: 'correct horse' }, b);
  const pod = await api('POST', '/api/pods', { name: 'CLI pod', allocation: 50 * 2 ** 20 });
  await api('POST', '/api/join', { code: pod.pod.buddyCode, allocation: 50 * 2 ** 20 }, b);
  const { token } = await api('POST', '/api/tokens', { name: 'test' });

  src = join(dir, 'Documents');
  mkdirSync(join(src, 'Work', 'Reports'), { recursive: true });
  mkdirSync(join(src, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(src, 'Work', 'Reports', 'q4.txt'), 'Quarterly numbers\n'.repeat(5000));
  writeFileSync(join(src, 'Work', 'big.bin'), randomBytes(3 * 2 ** 20));
  writeFileSync(join(src, 'readme.md'), '# hello');
  writeFileSync(join(src, 'empty.txt'), '');
  writeFileSync(join(src, '.DS_Store'), 'junk');
  writeFileSync(join(src, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1');
  symlinkSync(join(src, 'readme.md'), join(src, 'link.md'));

  const r = await cli(['login', '--server', base, '--token', token]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Signed in .* as Cli User/);
  assert.match(readFileSync(join(cfgDir, 'config.json'), 'utf8'), /"token"/);
});

test('login rejects a mistyped token and does not save it', async () => {
  const other = join(dir, 'config-bad');
  const r = await cli(['login', '--server', base, '--token', 'bb_not_a_real_token'], { BB_CONFIG_DIR: other });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /rejected your token/);
  assert.equal(existsSync(join(other, 'config.json')), false);
});

let plainId;
test('plain backup, incremental second run, list', async () => {
  const r1 = await cli(['backup', src, '--pod', '1', '--name', 'Docs']);
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /4 files/);
  assert.match(r1.out, /2 excluded/);
  assert.match(r1.out, /1 symlinks skipped/);
  assert.match(r1.out, /complete/);

  writeFileSync(join(src, 'readme.md'), '# hello again');
  utimesSync(join(src, 'readme.md'), new Date(), new Date(Date.now() + 5000));
  const r2 = await cli(['backup', src, '--pod', '1', '--name', 'Docs']);
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /3 files unchanged since the last backup/);
  const m = r2.out.match(/Backup #(\d+)/);
  plainId = Number(m[1]);

  const list = await cli(['list', '--pod', '1']);
  assert.equal(list.out.trim().split('\n').length, 2);
});

test('plain restore reproduces the folder exactly', async () => {
  const dest = join(dir, 'restore-plain');
  const r = await cli(['restore', String(plainId), dest]);
  assert.equal(r.code, 0, r.out);
  for (const f of ['Work/Reports/q4.txt', 'Work/big.bin', 'readme.md', 'empty.txt']) {
    assert.deepEqual(readFileSync(join(dest, 'Documents', f)), readFileSync(join(src, f)), f);
  }
  assert.equal(existsSync(join(dest, 'Documents', '.DS_Store')), false);
  const again = await cli(['restore', String(plainId), dest]);
  assert.match(again.out, /already up to date/);
  const partial = await cli(['restore', String(plainId), join(dir, 'partial'), '--path', 'Documents/Work/Reports']);
  assert.equal(partial.code, 0, partial.out);
  assert.ok(existsSync(join(dir, 'partial', 'Documents', 'Work', 'Reports', 'q4.txt')));
  assert.equal(existsSync(join(dir, 'partial', 'Documents', 'readme.md')), false);
});

let encId;
test('encrypted backup via CLI: names hidden from the server, restorable with the passphrase', async () => {
  const { vault } = await createVault(PASS);
  await api('PUT', '/api/vault', { vault });
  const r = await cli(['backup', src, '--pod', '1', '--name', 'Secret'], { BB_PASSPHRASE: PASS });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /end-to-end encrypted/);
  encId = Number(r.out.match(/Backup #(\d+)/)[1]);
  const snap = app.db.get('SELECT encrypted FROM snapshots WHERE id = ?', encId);
  assert.equal(snap.encrypted, 1);
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM files WHERE snapshot_id = ? AND path LIKE '%q4%'", encId).n, 0);

  const files = await cli(['files', String(encId)], { BB_PASSPHRASE: PASS });
  assert.match(files.out, /Documents\/Work\/Reports\/q4\.txt/);

  const dest = join(dir, 'restore-enc');
  const rr = await cli(['restore', String(encId), dest], { BB_PASSPHRASE: PASS });
  assert.equal(rr.code, 0, rr.out);
  assert.deepEqual(readFileSync(join(dest, 'Documents', 'Work', 'big.bin')), readFileSync(join(src, 'Work', 'big.bin')));
  assert.equal(readFileSync(join(dest, 'Documents', 'readme.md'), 'utf8'), '# hello again');
});

test('deep verify, wrong passphrase, dry run', async () => {
  const v = await cli(['verify', String(encId), '--deep'], { BB_PASSPHRASE: PASS });
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /Deep check passed/);
  const wrong = await cli(['files', String(encId)], { BB_PASSPHRASE: 'not it' });
  assert.notEqual(wrong.code, 0);
  assert.match(wrong.out, /Wrong passphrase/);
  const dry = await cli(['backup', src, '--pod', '1', '--dry-run', '--no-encrypt']);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /Documents\/Work\/big\.bin/);
  const status = await cli(['encryption', 'status']);
  assert.match(status.out, /on · key [0-9a-f]{16} · 1 encrypted backup/);
});
