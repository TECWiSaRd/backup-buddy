#!/usr/bin/env node
// Backup Buddy command-line client: scheduled, incremental, optionally end-to-end encrypted
// backups and restores. Shares its chunking, encryption and zip code with the web app.
//
//   node cli.js help

import { readFile, writeFile, mkdir, stat, opendir, utimes, chmod, rm, rename } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, basename, dirname, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import readline from 'node:readline';
import { Keyring, unwrapMaster, decodeRecoveryKey, createVault } from './public/js/vault.js';
import { SealedUploader, readSealedFile, openNames, deepVerify } from './public/js/ebackup.js';
import { DEFAULT_EXCLUDES, makeExcluder } from './public/js/exclude.js';

const CONFIG_DIR = process.env.BB_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'backup-buddy');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const CONCURRENCY = 3;
const tty = process.stdout.isTTY;

// ---- output ------------------------------------------------------------------------------

const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c(1), dim = c(2), green = c(32), red = c(31), yellow = c(33), cyan = c(36);
let quiet = false;
const log = (...a) => { if (!quiet) console.log(...a); };
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

class Progress {
  constructor(label, total) {
    Object.assign(this, { label, total, done: 0, start: Date.now(), last: 0 });
  }
  add(n) {
    this.done += n;
    const t = Date.now();
    if (t - this.last < (tty ? 120 : 15000)) return;
    this.last = t;
    this.paint();
  }
  paint() {
    if (quiet) return;
    const secs = (Date.now() - this.start) / 1000;
    const speed = secs > 0.5 ? this.done / secs : 0;
    const pct = this.total ? Math.min(100, (this.done / this.total) * 100) : 100;
    const eta = speed ? (this.total - this.done) / speed : 0;
    const line = `${this.label} ${pct.toFixed(0).padStart(3)}%  ${fmtBytes(this.done)} / ${fmtBytes(this.total)}  ${speed ? `${fmtBytes(speed)}/s  ~${Math.ceil(eta)}s left` : ''}`;
    if (tty) process.stdout.write(`\r\x1b[2K${line}`);
    else console.log(line);
  }
  end() { if (!quiet && tty) process.stdout.write('\r\x1b[2K'); }
}

function fail(msg, code = 1) {
  console.error(red(`✖ ${msg}`));
  process.exit(code);
}

// Loaded on demand because it needs SQLite, which Node still labels "experimental". That one
// warning is hidden so a scheduled mirror doesn't send cron mail every night.
function loadMirror() {
  const warn = process.emitWarning;
  process.emitWarning = (w, ...rest) => { if (!String(w).startsWith('SQLite')) warn.call(process, w, ...rest); };
  return import('./lib/mirror-client.js');
}

// ---- config & HTTP -----------------------------------------------------------------------

async function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(await readFile(CONFIG_FILE, 'utf8')); } catch { /* none yet */ }
  if (process.env.BB_SERVER) cfg.server = process.env.BB_SERVER;
  if (process.env.BB_TOKEN) cfg.token = process.env.BB_TOKEN;
  return cfg;
}
async function saveConfig(cfg) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await chmod(CONFIG_FILE, 0o600);
}

let waitedAt = 0;
async function waitForRoom(e) {
  if (Date.now() - waitedAt > 60e3) log(yellow(`\n… ${e.message}`));
  waitedAt = Date.now();
  await new Promise((r) => setTimeout(r, (e.data.retryAfter || 15) * 1000));
}

function client(cfg) {
  if (!cfg.server || !cfg.token) fail('Not signed in. Run: node cli.js login --server <url> --token <token>');
  const base = cfg.server.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${cfg.token}` };
  const error = async (res) => {
    let data = {};
    try { data = await res.json(); } catch { /* not json */ }
    const e = new Error(data.error || `HTTP ${res.status}`);
    e.status = res.status;
    e.data = data;
    return e;
  };
  const request = async (method, path, init = {}) => {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(base + path, { method, ...init, headers: { ...headers, ...init.headers } });
      } catch (e) {
        // Retry transient network failures, but never a streamed body (it can't be replayed).
        if (attempt < 3 && !init.duplex) { await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); continue; }
        throw new Error(`Can't reach ${base}: ${e.cause?.code || e.message}`);
      }
      if (res.status === 401) fail('The server rejected your token. Create a new one in Settings and run login again.');
      if (!res.ok) {
        const e = await error(res);
        // The founders' computers are catching up: wait, then send it again.
        if (e.status === 503 && e.data.waiting && !init.duplex) { await waitForRoom(e); attempt = -1; continue; }
        throw e;
      }
      return res;
    }
  };
  return {
    base,
    json: async (method, path, body) => (await request(method, path, body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })).json(),
    putBytes: async (path, bytes, h = {}) => (await request('PUT', path, { body: bytes, headers: { 'Content-Type': 'application/octet-stream', ...h } })).json(),
    getBytes: async (path) => new Uint8Array(await (await request('GET', path)).arrayBuffer()),
    putStream: async (path, stream) => (await request('PUT', path, { body: Readable.toWeb(stream), duplex: 'half', headers: { 'Content-Type': 'application/octet-stream' } })).json(),
    getStream: async (path) => (await request('GET', path)).body,
  };
}

// ---- prompts & keys ----------------------------------------------------------------------

function prompt(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) fail(`${question.trim()} Needed, but there is no terminal to ask in. Set BB_PASSPHRASE or use --passphrase-file.`);
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const write = rl._writeToOutput.bind(rl);
      rl._writeToOutput = (s) => { if (s.startsWith(question)) write(question); };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      res(answer);
    });
  });
}

async function passphrase(opts, question = 'Encryption passphrase: ') {
  if (opts['passphrase-file']) return (await readFile(opts['passphrase-file'], 'utf8')).replace(/\r?\n$/, '');
  if (process.env.BB_PASSPHRASE) return process.env.BB_PASSPHRASE;
  return prompt(question, { hidden: true });
}

let keyringCache = null;
async function unlock(api, opts) {
  if (keyringCache) return keyringCache;
  const { vault } = await api.json('GET', '/api/vault');
  if (!vault) fail('Encryption is not set up for this account. Run: node cli.js encryption setup');
  let master;
  if (process.env.BB_RECOVERY_KEY) master = await decodeRecoveryKey(process.env.BB_RECOVERY_KEY);
  else {
    for (let attempt = 0; ; attempt++) {
      try { master = await unwrapMaster(vault, await passphrase(opts)); break; } catch (e) {
        if (attempt >= 2 || !process.stdin.isTTY || opts['passphrase-file'] || process.env.BB_PASSPHRASE) fail(e.message);
        console.error(yellow(`${e.message} Try again.`));
      }
    }
  }
  const kr = await Keyring.open(master);
  master.fill(0);
  if (kr.keyId !== vault.keyId) fail('That recovery key belongs to a different encryption key.');
  // A pod's keys are tied to its original id, which differs from its id on a server it was
  // recovered onto (server-network pods).
  const scopes = new Map();
  const scope = async (podId) => {
    if (!scopes.has(podId)) scopes.set(podId, (await api.json('GET', `/api/pods/${podId}`)).pod.keyScope ?? podId);
    return scopes.get(podId);
  };
  keyringCache = { keyId: kr.keyId, pod: async (podId) => kr.pod(await scope(podId)), rewrap: (p) => kr.rewrap(p) };
  return keyringCache;
}

// ---- file walking ------------------------------------------------------------------------

// File times in whole milliseconds, like browsers' File.lastModified. The small epsilon
// matters: a time set with utimes() often reads back as x.999 ms, and flooring that would
// make restored files look changed to the next incremental backup.
const fileMs = (st) => Math.floor(st.mtimeMs + 0.01);

async function walk(root, excluded) {
  const top = basename(resolve(root));
  const files = [];
  let skipped = 0;
  let links = 0;
  async function visit(dir, rel) {
    let handle;
    try { handle = await opendir(dir); } catch (e) { console.error(yellow(`! Can't read ${dir}: ${e.code}`)); return; }
    for await (const ent of handle) {
      const abs = join(dir, ent.name);
      const relPath = `${rel}/${ent.name}`;
      if (ent.isSymbolicLink()) { links++; continue; }
      if (ent.isDirectory()) {
        if (excluded.dir(ent.name)) { skipped++; continue; }
        await visit(abs, relPath);
      } else if (ent.isFile()) {
        if (excluded(relPath)) { skipped++; continue; }
        try {
          const st = await stat(abs);
          files.push({ abs, path: relPath, size: st.size, mtime: fileMs(st) });
        } catch (e) { console.error(yellow(`! Skipping ${abs}: ${e.code}`)); }
      }
    }
  }
  await visit(resolve(root), top);
  return { files, skipped, links };
}

async function* readChunks(abs) {
  for await (const chunk of createReadStream(abs, { highWaterMark: 1024 * 1024 })) yield chunk;
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// ---- commands ----------------------------------------------------------------------------

const commands = {
  async login(args, opts) {
    const server = opts.server || (await prompt('Server URL (e.g. http://192.168.1.20:8080): '));
    const token = opts.token || process.env.BB_TOKEN || (await prompt('API token (create one under Settings → API tokens): ', { hidden: true }));
    const cfg = { server: server.replace(/\/+$/, ''), token: token.trim() };
    const { user } = await client(cfg).json('GET', '/api/me');
    await saveConfig(cfg);
    log(green(`✔ Signed in to ${cfg.server} as ${user.name} <${user.email}>`));
    log(dim(`  Saved to ${CONFIG_FILE} (readable only by you)`));
  },

  async logout() {
    await rm(CONFIG_FILE, { force: true });
    log(green('✔ Signed out. The token itself still works until you revoke it in Settings.'));
  },

  async whoami(args, opts, api) {
    const { user } = await api.json('GET', '/api/me');
    log(`${bold(user.name)} <${user.email}> on ${api.base}`);
    log(`Encryption: ${user.encryption ? green(`on (key ${user.encryption.keyId})`) : dim('not set up')}`);
  },

  async pods(args, opts, api) {
    const { pods, requested } = await api.json('GET', '/api/pods');
    if (!pods.length) log(dim('You are not in any pods yet. Create or join one in the web app.'));
    for (const p of pods) {
      const s = p.stats;
      log(`${bold(`#${p.id}`)} ${bold(p.name)} ${dim(`(${p.role}${p.status === 'pending' ? ', waiting for buddy' : ''})`)}`);
      log(`    ${fmtBytes(s.used)} of ${fmtBytes(s.capacity)} used · ${plural(s.members, 'member')} · your last backup: ${p.myLastBackup ? new Date(p.myLastBackup).toLocaleString() : 'never'}`);
    }
    for (const r of requested) log(dim(`#${r.id} ${r.name} (waiting for approval)`));
  },

  async backup(args, opts, api) {
    const dir = args[0];
    if (!dir) fail('Usage: backup <folder> --pod <id> [--name <name>]');
    const st = await stat(dir).catch(() => null);
    if (!st?.isDirectory()) fail(`${dir} is not a folder.`);
    const podId = Number(opts.pod);
    if (!podId) fail('Pass --pod <id>. See your pods with: node cli.js pods');
    const [{ pod }, { user }] = await Promise.all([api.json('GET', `/api/pods/${podId}`), api.json('GET', '/api/me')]);
    let encrypt = opts.encrypt ? true : opts['no-encrypt'] ? false : !!user.encryption;
    if (pod.requireEncryption) {
      if (opts['no-encrypt']) fail('This pod only accepts end-to-end encrypted backups.');
      encrypt = true;
    }
    if (encrypt && !user.encryption) fail('Encryption is not set up. Run: node cli.js encryption setup (or pass --no-encrypt).');
    if (opts.keep) await api.json('PATCH', `/api/pods/${podId}/me`, { keepLast: Number(opts.keep) });

    const rules = [...(opts['no-default-excludes'] ? [] : DEFAULT_EXCLUDES), ...(opts.exclude || [])];
    const { files, skipped, links } = await walk(dir, makeExcluder(rules));
    if (!files.length) fail('No files to back up (everything was excluded or the folder is empty).');
    const total = files.reduce((a, f) => a + f.size, 0);
    const name = opts.name || basename(resolve(dir));
    log(`${bold(name)} → ${pod.name}: ${plural(files.length, 'file')}, ${fmtBytes(total)}${skipped ? dim(` (${skipped} excluded)`) : ''}${links ? dim(` (${links} symlinks skipped)`) : ''}${encrypt ? cyan('  🔒 end-to-end encrypted') : ''}`);
    if (opts['dry-run']) { for (const f of files.slice(0, 50)) log(dim(`  ${f.path}`)); if (files.length > 50) log(dim(`  …and ${files.length - 50} more`)); return; }

    const keyring = encrypt ? await unlock(api, opts) : null;
    const { snapshot } = await api.json('POST', `/api/pods/${podId}/snapshots`, { name, note: opts.note || '', encrypted: encrypt });
    let ok = false;
    let progress = null;
    try {
      const keys = keyring ? await keyring.pod(podId) : null;
      const sealer = keys ? new SealedUploader({ transport: api, keys, snapshotId: snapshot.id, onProgress: (n) => progress?.add(n) }) : null;
      const ids = sealer ? await sealer.pathIds(files.map((f) => f.path)) : null;
      const keyOf = (f) => (ids ? ids.get(f.path) : f.path);
      const reused = new Set();
      for (let i = 0; i < files.length; i += 2000) {
        const batch = files.slice(i, i + 2000).map((f) => ({ path: keyOf(f), size: f.size, mtime: f.mtime }));
        (await api.json('POST', `/api/snapshots/${snapshot.id}/reuse`, { files: batch })).reused.forEach((p) => reused.add(p));
      }
      const todo = files.filter((f) => !reused.has(keyOf(f)));
      const upBytes = todo.reduce((a, f) => a + f.size, 0);
      if (reused.size) log(dim(`  ${plural(reused.size, 'file')} unchanged since the last backup, skipped.`));
      progress = new Progress(sealer ? 'Encrypting & uploading' : 'Uploading', upBytes);
      await pool(todo, CONCURRENCY, async (f) => {
        if (sealer) {
          await sealer.add({ path: f.path, size: f.size, mtime: f.mtime, open: () => readChunks(f.abs) });
        } else {
          for (;;) {
            let sent = 0;
            const counted = Readable.from((async function* () {
              for await (const chunk of createReadStream(f.abs)) { sent += chunk.length; progress.add(chunk.length); yield chunk; }
            })());
            try {
              await api.putStream(`/api/snapshots/${snapshot.id}/files?path=${encodeURIComponent(f.path)}&mtime=${f.mtime}`, counted);
              break;
            } catch (e) {
              if (!(e.status === 503 && e.data?.waiting)) throw e;
              progress.add(-sent); // sent again below
              await waitForRoom(e);
            }
          }
        }
      });
      if (sealer) await sealer.flush();
      progress.end();
      const done = await api.json('POST', `/api/snapshots/${snapshot.id}/finish`);
      ok = true;
      const s = done.snapshot;
      log(green(`✔ Backup #${s.id} “${s.name}” complete: ${plural(s.file_count, 'file')}, ${fmtBytes(s.logical_bytes)} protected, ${fmtBytes(s.new_bytes)} of new space used.`));
      if (done.pruned) log(dim(`  Removed ${plural(done.pruned, 'older backup')} to keep the newest ${opts.keep || 'N'}.`));
    } finally {
      if (!ok) await api.json('DELETE', `/api/snapshots/${snapshot.id}`).catch(() => {});
    }
  },

  async list(args, opts, api) {
    const podId = Number(opts.pod || args[0]);
    if (!podId) fail('Usage: list --pod <id>');
    const { snapshots } = await api.json('GET', `/api/pods/${podId}/snapshots`);
    if (!snapshots.length) return log(dim('No backups yet.'));
    for (const s of snapshots) {
      const flags = [s.encrypted && '🔒', s.pinned && '📌', s.verify_ok === 1 && green('verified'), s.verify_ok === 0 && red('DAMAGED')].filter(Boolean).join(' ');
      log(`${bold(`#${String(s.id).padEnd(5)}`)} ${new Date(s.finished_at).toLocaleString().padEnd(24)} ${s.name.padEnd(20)} ${plural(s.file_count, 'file').padStart(12)} ${fmtBytes(s.logical_bytes).padStart(9)} ${flags}`);
    }
  },

  async files(args, opts, api) {
    const { snapshot, files } = await loadFiles(api, opts, args[0]);
    for (const f of files) log(`${fmtBytes(f.size).padStart(9)}  ${new Date(f.mtime).toISOString().slice(0, 10)}  ${f.realPath}`);
    log(dim(`${plural(files.length, 'file')} in #${snapshot.id} “${snapshot.name}”`));
  },

  async restore(args, opts, api) {
    const [sid, dest] = args;
    if (!sid || !dest) fail('Usage: restore <backup-id> <destination-folder> [--path <folder-or-file>] [--overwrite]');
    const { snapshot, files: all, keyring } = await loadFiles(api, opts, sid);
    const prefix = (opts.path || '').replace(/^\/+|\/+$/g, '');
    const files = prefix ? all.filter((f) => f.realPath === prefix || f.realPath.startsWith(`${prefix}/`)) : all;
    if (!files.length) fail(`Nothing in #${snapshot.id} matches “${prefix}”.`);
    const root = resolve(dest);
    await mkdir(root, { recursive: true });
    const total = files.reduce((a, f) => a + f.size, 0);
    log(`Restoring ${plural(files.length, 'file')} (${fmtBytes(total)}) from #${snapshot.id} “${snapshot.name}” into ${root}`);
    const keys = keyring ? await keyring.pod(snapshot.pod_id) : null;
    const progress = new Progress(keys ? 'Downloading & decrypting' : 'Downloading', total);
    let skippedExisting = 0;
    await pool(files, CONCURRENCY, async (f) => {
      const target = resolve(root, ...f.realPath.split('/'));
      if (!target.startsWith(root + sep)) throw new Error(`Refusing to write outside the destination: ${f.realPath}`);
      const existing = await stat(target).catch(() => null);
      if (existing && !opts.overwrite) {
        if (existing.size === f.size && fileMs(existing) === f.mtime) { skippedExisting++; progress.add(f.size); return; }
        throw new Error(`${target} already exists. Pass --overwrite to replace it.`);
      }
      await mkdir(dirname(target), { recursive: true });
      const tmp = `${target}.bbpart`;
      const out = createWriteStream(tmp);
      const write = async (buf) => { if (!out.write(buf)) await once(out, 'drain'); progress.add(buf.length); };
      try {
        if (keys) {
          for await (const chunk of readSealedFile({ transport: api, keys, snapshotId: snapshot.id, fileId: f.id })) await write(chunk);
        } else {
          for await (const chunk of await api.getStream(`/api/files/${f.id}/download`)) await write(chunk);
        }
        out.end();
        await once(out, 'finish');
        await rename(tmp, target);
        await utimes(target, new Date(), new Date(f.mtime));
      } catch (e) {
        out.destroy();
        await rm(tmp, { force: true });
        throw new Error(`${f.realPath}: ${e.message}`);
      }
    });
    progress.end();
    log(green(`✔ Restored ${plural(files.length - skippedExisting, 'file')} to ${root}`) + (skippedExisting ? dim(` (${skippedExisting} already up to date)`) : ''));
  },

  async verify(args, opts, api) {
    const sid = Number(args[0]);
    if (!sid) fail('Usage: verify <backup-id> [--deep]');
    const r = await api.json('POST', `/api/snapshots/${sid}/verify`);
    const label = r.mode === 'storage' ? 'Storage check' : 'Verification';
    if (!r.ok) {
      console.error(red(`✖ ${label} failed: ${plural(r.errorCount, 'damaged file')}`));
      for (const e of r.errors.slice(0, 20)) console.error(red(`  ${e.path}: ${e.error}`));
      process.exitCode = 2;
      return;
    }
    log(green(`✔ ${label} passed: ${plural(r.files, 'file')}, ${fmtBytes(r.bytes)}`));
    if (r.mode === 'storage') {
      if (r.where === 'founders') log(dim('  Every piece is on at least one founder’s computer; their storage apps check each piece as it arrives.'));
      if (r.encrypted === false) return;
      if (!opts.deep) return log(dim('  This backup is encrypted. Run with --deep to download and decrypt everything as well.'));
      const { snapshot, files, keyring } = await loadFiles(api, opts, sid);
      const total = files.reduce((a, f) => a + f.size, 0);
      const progress = new Progress('Decrypting & checking', total);
      const deep = await deepVerify({ transport: api, keys: await keyring.pod(snapshot.pod_id), snapshotId: sid, files, onProgress: (n) => progress.add(n) });
      progress.end();
      await api.json('POST', `/api/snapshots/${sid}/verify-report`, { ok: deep.ok, errorCount: deep.errorCount });
      if (deep.ok) log(green(`✔ Deep check passed: every piece decrypted and matched its fingerprint.`));
      else {
        console.error(red(`✖ Deep check failed: ${plural(deep.errorCount, 'damaged file')}`));
        for (const e of deep.errors.slice(0, 20)) console.error(red(`  ${e.path}: ${e.error}`));
        process.exitCode = 2;
      }
    }
  },

  async mirror(args, opts, api) {
    const podId = Number(opts.pod);
    if (!podId || !opts.to) fail('Usage: node cli.js mirror --pod <id> --to <folder>');
    const keepDays = opts['keep-deleted'] === undefined ? 30 : Number(opts['keep-deleted']);
    if (!(keepDays >= 0)) fail('--keep-deleted takes a number of days.');
    const { syncMirror } = await loadMirror();
    const r = await syncMirror({ api, podId, dir: opts.to, keepDays, onDownload: (total) => new Progress('Copying', total) });
    log(green(`✔ Your copy of “${r.pod}” is up to date: ${plural(r.snapshots, 'backup')}, ${fmtBytes(r.bytes)}.`));
    log(dim(`  ${plural(r.downloaded, 'new piece')} (${fmtBytes(r.downloadedBytes)}) copied${r.removed ? `, ${plural(r.removed, 'expired piece')} removed` : ''}.`));
  },

  async storage(args, opts, api) {
    const dir = opts.dir || args[0];
    if (!dir) fail('Usage: node cli.js storage --dir <folder>');
    const keepDays = opts['keep-deleted'] === undefined ? 30 : Number(opts['keep-deleted']);
    if (!(keepDays >= 0)) fail('--keep-deleted takes a number of days.');
    const { runStorage } = await loadMirror();
    const abort = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { log('Stopping…'); abort.abort(); setTimeout(() => process.exit(0), 3000).unref(); });
    await runStorage({ api, dir, keepDays, name: opts.name || process.env.BB_STORAGE_NAME || undefined, signal: abort.signal, log });
  },

  async recover(args, opts) {
    const [from, to] = args;
    const { recoverMirror, mirrorHistory } = await loadMirror();
    if (from && !to) {
      const history = await mirrorHistory(from);
      if (!history.length) return log('No earlier states: nothing has been removed from this pod recently.');
      for (const h of history) log(`${h.name}   state before ${new Date(h.replacedAt).toLocaleString()}`);
      return;
    }
    if (!from || !to) fail('Usage: node cli.js recover <mirror-folder> <new-data-folder> [--as-of <history entry>]');
    const r = await recoverMirror({ from, to, asOf: opts['as-of'] });
    // Always printed: these passwords exist nowhere else.
    console.log(green(`✔ Recovered “${r.pod}” into ${resolve(to)}`));
    console.log(`\nStart a server on it with:\n\n    DATA_DIR="${resolve(to)}" npm start\n\nTemporary passwords (give each person theirs, and ask them to change it):\n`);
    for (const u of r.users) console.log(`    ${u.email}   ${bold(u.password)}   ${dim(u.name)}`);
    console.log('\nEncryption passphrases and recovery keys work as before. API tokens need to be created again.');
    if (r.damaged) {
      console.error(red(`\n✖ ${plural(r.damaged, 'piece')} missing or damaged in the copy. Verify each backup after starting the server.`));
      process.exitCode = 2;
    }
  },

  async encryption(args, opts, api) {
    const sub = args[0] || 'status';
    if (sub === 'status') {
      const { vault, encryptedBackups } = await api.json('GET', '/api/vault');
      if (!vault) return log(`Encryption: ${dim('not set up')}. Run: node cli.js encryption setup`);
      return log(`Encryption: ${green('on')} · key ${vault.keyId} · ${plural(encryptedBackups, 'encrypted backup')}`);
    }
    if (sub === 'setup') {
      const { vault: existing } = await api.json('GET', '/api/vault');
      if (existing) fail('Encryption is already set up. Use “encryption change-passphrase” to change your passphrase.');
      const p1 = await prompt('Choose a passphrase (10+ characters, several words is best): ', { hidden: true });
      if (p1.length < 10) fail('Use at least 10 characters.');
      const p2 = await prompt('Repeat passphrase: ', { hidden: true });
      if (p1 !== p2) fail('The passphrases don’t match.');
      const { vault, recoveryKey } = await createVault(p1);
      await api.json('PUT', '/api/vault', { vault });
      log(green('✔ Encryption is set up.'));
      log(`\n${bold('Your recovery key')} (the only way back in if you forget your passphrase):\n\n    ${bold(recoveryKey)}\n`);
      log(yellow('Store it somewhere safe, like a password manager or on paper. Nobody can recover your encrypted backups without it.'));
      return;
    }
    if (sub === 'change-passphrase') {
      const keyring = await unlock(api, opts);
      const p1 = await prompt('New passphrase: ', { hidden: true });
      if (p1.length < 10) fail('Use at least 10 characters.');
      if (p1 !== (await prompt('Repeat new passphrase: ', { hidden: true }))) fail('The passphrases don’t match.');
      await api.json('PUT', '/api/vault', { vault: await keyring.rewrap(p1) });
      return log(green('✔ Passphrase changed. Your key and recovery key are unchanged.'));
    }
    fail(`Unknown encryption command “${sub}”. Use status, setup or change-passphrase.`);
  },

  help() {
    console.log(`${bold('Backup Buddy CLI')}

${bold('Setup')}
  login --server <url> --token <token>     Sign in with an API token (Settings → API tokens)
  logout | whoami | pods

${bold('Backups')}
  backup <folder> --pod <id>               Back up a folder. Only changed files are uploaded.
      --name <name>                        Backup name (default: folder name)
      --note <text>                        Optional note
      --encrypt / --no-encrypt             End-to-end encryption (default: on if you've set it up)
      --keep <n>                           Set your retention for this pod: keep the newest n of each name
      --exclude <pattern>                  Extra exclusion rule (repeatable), e.g. --exclude "*.iso" --exclude build/
      --no-default-excludes                Don't skip .DS_Store, node_modules/, .git/ etc.
      --dry-run                            Show what would be backed up
  list --pod <id>                          List your backups in a pod
  files <backup-id>                        List files in a backup
  restore <backup-id> <folder>             Restore a backup (decrypts on this computer)
      --path <folder-or-file>              Restore only part of it
      --overwrite                          Replace existing files
  verify <backup-id> [--deep]              Check integrity (--deep: decrypt everything)

${bold('Storage')} (founders)
  storage --dir <folder>                   Keep every pod you founded on this computer, and stay
                                           connected so the server can fetch pieces back. Leave it
                                           running (see "Founders' computers" in README.md).
      --name <name>                        What to call this computer (default: its hostname)

${bold('Second copy')} (founders)
  mirror --pod <id> --to <folder>          Keep a copy of the whole pod on this computer
      --keep-deleted <days>                How long removed backups stay in the copy (default 30)
  recover <mirror-folder> <new-folder>     Turn a copy back into a server data folder
      --as-of <entry>                      Use an earlier state (list them: recover <mirror-folder>)

${bold('Encryption')}
  encryption status | setup | change-passphrase

${bold('Unattended use')} (cron, launchd, Task Scheduler)
  BB_PASSPHRASE or --passphrase-file <file> supplies the passphrase for encrypted backups.
  BB_SERVER / BB_TOKEN override the saved login. BB_CONFIG_DIR changes where it's saved.

  Example crontab line, every night at 2am:
  0 2 * * * cd /path/to/backup-buddy && node cli.js backup ~/Documents --pod 1 --keep 14 --passphrase-file ~/.bb-pass --quiet
`);
  },
};

async function loadFiles(api, opts, sidArg) {
  const sid = Number(sidArg);
  if (!sid) fail('Pass a backup id. See them with: node cli.js list --pod <id>');
  const { snapshot, files } = await api.json('GET', `/api/snapshots/${sid}`);
  let keyring = null;
  if (snapshot.encrypted) {
    keyring = await unlock(api, opts);
    await openNames(await keyring.pod(snapshot.pod_id), files);
  } else {
    files.forEach((f) => { f.realPath = f.path; });
  }
  files.sort((a, b) => a.realPath.localeCompare(b.realPath));
  return { snapshot, files, keyring };
}

// ---- main --------------------------------------------------------------------------------

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string' }, token: { type: 'string' }, pod: { type: 'string' }, name: { type: 'string' }, note: { type: 'string' },
    encrypt: { type: 'boolean' }, 'no-encrypt': { type: 'boolean' }, keep: { type: 'string' }, exclude: { type: 'string', multiple: true },
    'no-default-excludes': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, path: { type: 'string' }, overwrite: { type: 'boolean' },
    deep: { type: 'boolean' }, to: { type: 'string' }, dir: { type: 'string' }, 'keep-deleted': { type: 'string' }, 'as-of': { type: 'string' }, 'passphrase-file': { type: 'string' }, quiet: { type: 'boolean', short: 'q' }, help: { type: 'boolean', short: 'h' },
  },
});
quiet = !!opts.quiet;
const [cmd, ...args] = positionals;
if (!cmd || opts.help || cmd === 'help') commands.help();
else if (!commands[cmd]) fail(`Unknown command “${cmd}”. Run: node cli.js help`);
else {
  try {
    const needsAuth = !['login', 'logout', 'recover'].includes(cmd);
    await commands[cmd](args, opts, needsAuth ? client(await loadConfig()) : null);
  } catch (e) {
    fail(e.message, e.status === 507 ? 3 : 1);
  }
}
