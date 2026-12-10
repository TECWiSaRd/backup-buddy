// Shared accounts for several Backup Buddy servers. One sign-in works on every server that
// uses this service, and each person has one encryption key everywhere. Pods and backups
// stay on the servers; this service only holds accounts.
//
// Backup Buddy servers call it either with a server key from the admin (srv_…, see
// accounts/admin.js) or, with no key, by signing each request with their own server key
// pair and solving a small proof-of-work puzzle. The signature only shows a request comes
// from the same server as before: with public code, nothing can prove a server runs
// unmodified Backup Buddy. A server can only read or change accounts that have signed in
// to it, so one bad server can't reach the rest.
//
// It also passes on invites to server-network pods: one small encrypted entry per invite,
// readable only with the invite code, deleted when it's claimed or after 7 days.
//
// Logins that no server has used for 3 months are removed. Each server keeps its own copy
// of the password check and vault, and puts the login back when the person returns.
//
//   PORT=8090 ADMIN_TOKEN=… DATA_DIR=./accounts-data node accounts/server.js

import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, bad, notFound, sendJson, readBody, str, now, validVault, validEmail } from '../lib/util.js';
import { hashPassword, verifyPassword, rateLimit } from '../lib/auth.js';
import { verifyText, requestText, checkWork, memberId, sha256hex } from '../lib/netcrypto.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  pw_changed_at INTEGER NOT NULL,
  vault TEXT,                          -- master key wrapped by the person's passphrase (JSON)
  key_id TEXT,
  key_in_use INTEGER NOT NULL DEFAULT 0, -- some server holds encrypted backups made with this key
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS servers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS links (     -- which accounts have signed in to which server
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, account_id)
);
CREATE TABLE IF NOT EXISTS counters (  -- account ids are never reused, even after removal
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (   -- server-network pod invites, sealed with the invite code
  id TEXT PRIMARY KEY,                 -- derived from the code; the code itself never arrives
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  blob TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`;
const ADDED_COLUMNS = [
  ['accounts', 'last_used_at', 'INTEGER'], // any server's activity for this person
  ['servers', 'public_key', 'TEXT'],       // servers without a srv_ key: their signing key
];

const DAY = 864e5;
const INVITE_DAYS = 7;
const UNUSED_DAYS = 90;
const MAX_INVITE = 2048;                // bytes of sealed invite
const CLOCK_SKEW = 5 * 60e3;
const { TRUST_PROXY: TP, RAILWAY_PROJECT_ID } = process.env;
const TRUST_PROXY = TP ? TP === '1' : !!RAILWAY_PROJECT_ID; // behind Railway's proxy

const sha = (s) => createHash('sha256').update(s).digest();
function parseJson(buf) {
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString('utf8'));
    if (v && typeof v === 'object') return v;
  } catch { /* below */ }
  throw bad('Invalid JSON body.');
}
const PASSWORD_HASH = /^scrypt\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$/;

export function createAccountsService({
  dataDir = process.env.DATA_DIR || './accounts-data', adminToken = process.env.ADMIN_TOKEN,
  workBits = Number(process.env.WORK_BITS) || 16, quiet = false,
} = {}) {
  mkdirSync(resolve(dataDir), { recursive: true });
  const db = new DatabaseSync(join(resolve(dataDir), 'accounts.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  for (const [table, col, type] of ADDED_COLUMNS) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS servers_public_key ON servers(public_key)');
  const get = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);

  // Logins are removed after months unused, so ids must never come round again: a server
  // still holding an old id must not find someone else behind it.
  const nextAccountId = () => {
    const seen = get("SELECT value FROM counters WHERE name = 'account'")?.value || 0;
    const id = Math.max(seen, get('SELECT COALESCE(MAX(id), 0) AS m FROM accounts').m) + 1;
    run("INSERT INTO counters (name, value) VALUES ('account', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", id);
    return id;
  };

  // Expired invites, and logins unused for 3 months (servers keep their own copy).
  const cleanup = () => {
    run('DELETE FROM invites WHERE expires_at < ?', now());
    const r = run('DELETE FROM accounts WHERE COALESCE(last_used_at, created_at) < ?', now() - UNUSED_DAYS * DAY);
    if (r.changes && !quiet) console.log(`Removed ${r.changes} login(s) unused for ${UNUSED_DAYS} days.`);
  };
  cleanup();
  const timer = setInterval(cleanup, 3600e3);
  timer.unref();

  if (adminToken && adminToken.length < 24) throw new Error('ADMIN_TOKEN must be at least 24 characters.');

  const account = (a) => ({ id: a.id, email: a.email, name: a.name, keyId: a.key_id, keyInUse: !!a.key_in_use, pwChangedAt: a.pw_changed_at });
  const byId = (id) => get('SELECT * FROM accounts WHERE id = ?', id);
  const link = (server, accountId) => {
    run('INSERT OR IGNORE INTO links (server_id, account_id, created_at) VALUES (?, ?, ?)', server.id, accountId, now());
    run('UPDATE accounts SET last_used_at = ? WHERE id = ?', now(), accountId);
  };
  const used = (accountId) => run('UPDATE accounts SET last_used_at = ? WHERE id = ?', now(), accountId);
  const linked = (server, accountId) => {
    const a = byId(accountId);
    if (!a || !get('SELECT 1 FROM links WHERE server_id = ? AND account_id = ?', server.id, a.id)) throw new HttpError(404, 'No such account on this server.', { code: 'no-account' });
    used(a.id);
    return a;
  };

  const routes = [];
  const add = (method, pattern, who, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, who, handler });
  };

  // ---- administration: which servers may use the service -------------------------------

  add('POST', '/admin/servers', 'admin', async (c) => {
    const b = await c.json();
    const name = str(b.name, 'Server name', { min: 1, max: 60 });
    const key = `srv_${randomBytes(32).toString('base64url')}`;
    const existing = get('SELECT id FROM servers WHERE name = ?', name);
    if (existing && !b.replace) throw new HttpError(409, `There is already a server called “${name}”. Pass replace to give it a new key.`);
    if (existing) run('UPDATE servers SET key_hash = ? WHERE id = ?', sha(key).toString('hex'), existing.id); // keeps its accounts
    else run('INSERT INTO servers (name, key_hash, created_at) VALUES (?, ?, ?)', name, sha(key).toString('hex'), now());
    return { name, key };
  });
  add('GET', '/admin/servers', 'admin', () => ({
    servers: all('SELECT s.id, s.name, s.created_at, s.last_seen_at, s.public_key IS NOT NULL AS signed, (SELECT COUNT(*) FROM links l WHERE l.server_id = s.id) AS accounts FROM servers s ORDER BY s.id'),
    accounts: get('SELECT COUNT(*) AS n FROM accounts').n,
  }));
  add('DELETE', '/admin/servers/:name', 'admin', (c) => {
    if (!run('DELETE FROM servers WHERE name = ?', c.params.name).changes) throw notFound('No such server.');
    return { ok: true };
  });

  // ---- used by Backup Buddy servers ----------------------------------------------------

  add('POST', '/v1/register', 'server', async (c) => {
    rateLimit(`reg:${c.server.id}`, 100, 60 * 60e3);
    const b = await c.json();
    const name = str(b.name, 'Name', { min: 1, max: 60 });
    const email = str(b.email, 'Email', { min: 3, max: 200 }).toLowerCase();
    if (!validEmail(email)) throw bad('Please enter a valid email address.');
    const password = typeof b.password === 'string' ? b.password : '';
    if (password.length < 8) throw bad('Password must be at least 8 characters.');
    if (get('SELECT 1 FROM accounts WHERE email = ?', email)) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
    const t = now();
    const pwHash = await hashPassword(password);
    const r = run('INSERT INTO accounts (id, email, name, pw_hash, pw_changed_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', nextAccountId(), email, name, pwHash, t, t);
    link(c.server, Number(r.lastInsertRowid));
    return { account: account(byId(Number(r.lastInsertRowid))) };
  });

  // Accounts a server had before it joined. Taken only if the email is still free.
  add('POST', '/v1/import', 'server', async (c) => {
    const b = await c.json();
    const email = str(b.email, 'Email', { min: 3, max: 200 }).toLowerCase();
    const name = str(b.name, 'Name', { min: 1, max: 60 });
    if (!PASSWORD_HASH.test(String(b.pwHash))) throw bad('Invalid password hash.');
    if (b.vault != null && !validVault(b.vault)) throw bad('Invalid encryption vault.');
    if (get('SELECT 1 FROM accounts WHERE email = ?', email)) return { account: null };
    const t = now();
    const r = run('INSERT INTO accounts (id, email, name, pw_hash, pw_changed_at, vault, key_id, key_in_use, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      nextAccountId(), email, name, b.pwHash, t, b.vault ? JSON.stringify(b.vault) : null, b.vault?.keyId ?? null, b.vault && b.keyInUse ? 1 : 0, t);
    link(c.server, Number(r.lastInsertRowid));
    return { account: account(byId(Number(r.lastInsertRowid))) };
  });

  add('POST', '/v1/login', 'server', async (c) => {
    const b = await c.json();
    const email = String(b.email || '').trim().toLowerCase();
    // Per account across all servers, so guessing can't be spread over several of them.
    rateLimit(`login:${email}`, 10);
    rateLimit(`login-srv:${c.server.id}`, 300);
    const a = get('SELECT * FROM accounts WHERE email = ?', email);
    // A server that knows this person from before puts a removed login back (see /v1/import).
    if (!a) throw new HttpError(401, 'Email or password is incorrect.', { code: 'no-account' });
    if (!(await verifyPassword(String(b.password || ''), a.pw_hash))) throw new HttpError(401, 'Email or password is incorrect.');
    link(c.server, a.id);
    return { account: account(a) };
  });

  // Servers check in now and then: name changes, password changes, encryption key.
  add('POST', '/v1/accounts/:id/sync', 'server', async (c) => {
    const a = linked(c.server, Number(c.params.id));
    const b = await c.json();
    if (b.keyInUse && a.key_id && b.keyId === a.key_id) run('UPDATE accounts SET key_in_use = 1 WHERE id = ?', a.id);
    return { account: account(byId(a.id)) };
  });

  add('PATCH', '/v1/accounts/:id', 'server', async (c) => {
    const a = linked(c.server, Number(c.params.id));
    const b = await c.json();
    run('UPDATE accounts SET name = ? WHERE id = ?', str(b.name, 'Name', { min: 1, max: 60 }), a.id);
    return { account: account(byId(a.id)) };
  });

  add('POST', '/v1/accounts/:id/password', 'server', async (c) => {
    const a = linked(c.server, Number(c.params.id));
    const b = await c.json();
    rateLimit(`pw:${a.id}`, 10);
    if (!(await verifyPassword(String(b.current || ''), a.pw_hash))) throw bad('Your current password is incorrect.');
    const next = typeof b.next === 'string' ? b.next : '';
    if (next.length < 8) throw bad('New password must be at least 8 characters.');
    run('UPDATE accounts SET pw_hash = ?, pw_changed_at = ? WHERE id = ?', await hashPassword(next), Math.max(now(), a.pw_changed_at + 1), a.id);
    return { account: account(byId(a.id)) };
  });

  add('GET', '/v1/accounts/:id/vault', 'server', (c) => {
    const a = linked(c.server, Number(c.params.id));
    return { vault: a.vault ? JSON.parse(a.vault) : null };
  });

  add('PUT', '/v1/accounts/:id/vault', 'server', async (c) => {
    const a = linked(c.server, Number(c.params.id));
    const b = await c.json();
    if (!validVault(b.vault)) throw bad('Invalid encryption vault.');
    // A new passphrase for the same key is always fine. A different key would make encrypted
    // backups unreadable, and those may be on any server.
    if (a.key_id && a.key_id !== b.vault.keyId && (a.key_in_use || b.keyInUse)) {
      throw new HttpError(409, 'You already have encrypted backups made with a different key. Unlock with your passphrase or recovery key instead of creating a new key.');
    }
    const inUse = a.key_id === b.vault.keyId ? a.key_in_use || (b.keyInUse ? 1 : 0) : 0;
    run('UPDATE accounts SET vault = ?, key_id = ?, key_in_use = ? WHERE id = ?', JSON.stringify(b.vault), b.vault.keyId, inUse, a.id);
    return { account: account(byId(a.id)) };
  });

  add('DELETE', '/v1/accounts/:id/vault', 'server', (c) => {
    const a = linked(c.server, Number(c.params.id));
    if (a.key_in_use) throw bad('You have encrypted backups made with this key, possibly on another server. Without the key they could never be restored.');
    run('UPDATE accounts SET vault = NULL, key_id = NULL WHERE id = ?', a.id);
    return { account: account(byId(a.id)) };
  });

  // ---- invites to server-network pods ----------------------------------------------------
  // The inviting server seals its address with a key only the invite code gives, and files
  // it under an id derived from the code. Whoever has the code claims it once.

  const INVITE_ID = /^[0-9a-f]{64}$/;
  add('POST', '/v1/invites', 'server', async (c) => {
    rateLimit(`invite:${c.server.id}`, 50, 60 * 60e3);
    rateLimit(`invite-ip:${c.ip}`, 100, 60 * 60e3);
    const b = await c.json();
    if (!INVITE_ID.test(String(b.id))) throw bad('Invalid invite id.');
    if (typeof b.blob !== 'string' || !b.blob || b.blob.length > MAX_INVITE) throw bad('Invites are at most 2 KB.');
    if (get('SELECT COUNT(*) AS n FROM invites WHERE server_id = ?', c.server.id).n >= 100) throw new HttpError(429, 'This server has too many open invites. Cancel some first.');
    const t = now();
    const r = run('INSERT OR IGNORE INTO invites (id, server_id, blob, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', b.id, c.server.id, b.blob, t, t + INVITE_DAYS * DAY);
    if (!r.changes) throw new HttpError(409, 'That invite already exists.');
    return { expiresAt: t + INVITE_DAYS * DAY };
  });

  add('POST', '/v1/invites/:id/claim', 'server', (c) => {
    rateLimit(`claim:${c.server.id}`, 30, 60 * 60e3);
    rateLimit(`claim-ip:${c.ip}`, 60, 60 * 60e3);
    const inv = get('SELECT * FROM invites WHERE id = ? AND expires_at > ?', String(c.params.id), now());
    if (!inv) throw notFound('That invite code isn’t valid. It may have been used already or expired (codes last 7 days). Ask for a new one.');
    run('DELETE FROM invites WHERE id = ?', inv.id);
    return { blob: inv.blob };
  });

  add('DELETE', '/v1/invites/:id', 'server', (c) => {
    run('DELETE FROM invites WHERE id = ? AND server_id = ?', String(c.params.id), c.server.id);
    return { ok: true };
  });

  // ---- HTTP ------------------------------------------------------------------------------

  const adminHash = adminToken ? sha(adminToken) : null;

  // A server without a srv_ key: it signs the request with its own key and solves a puzzle.
  // The first signed request registers it.
  function signedServer(req, method, path, body, ip) {
    const h = (k) => String(req.headers[k] || '');
    const publicKey = h('x-bb-key');
    const time = Number(h('x-bb-time'));
    if (!publicKey || !Number.isFinite(time) || Math.abs(now() - time) > CLOCK_SKEW) {
      throw new HttpError(401, 'Sign the request with your server key, with the current time.', { code: 'signature' });
    }
    if (!verifyText(publicKey, requestText(method, path, time, body), h('x-bb-sig'))) throw new HttpError(401, 'Bad request signature.', { code: 'signature' });
    if (!checkWork(`${publicKey}:${time}:${sha256hex(body)}`, h('x-bb-work'), workBits)) {
      throw new HttpError(401, 'Solve the proof-of-work puzzle first.', { code: 'work', workBits });
    }
    let server = get('SELECT * FROM servers WHERE public_key = ?', publicKey);
    if (!server) {
      rateLimit(`new-server:${ip}`, 20, DAY);
      const id = memberId(publicKey);
      run('INSERT INTO servers (name, key_hash, public_key, created_at) VALUES (?, ?, ?, ?)', `server-${id.slice(0, 12)}`, `pk:${id}`, publicKey, now());
      server = get('SELECT * FROM servers WHERE public_key = ?', publicKey);
    }
    rateLimit(`srv:${server.id}`, 2000, 60 * 60e3);
    return server;
  }

  function caller(req, who, { method, path, body, ip }) {
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (who === 'admin') {
      if (!adminHash) throw new HttpError(403, 'Administration is turned off. Set ADMIN_TOKEN to turn it on.');
      if (!timingSafeEqual(sha(token), adminHash)) throw new HttpError(401, 'Wrong admin token.');
      return null;
    }
    const server = token ? get('SELECT * FROM servers WHERE key_hash = ?', sha(token).toString('hex')) : signedServer(req, method, path, body, ip);
    if (!server) throw new HttpError(401, 'Unknown server key.', { code: 'server-key' });
    if (!server.last_seen_at || now() - server.last_seen_at > 60e3) run('UPDATE servers SET last_seen_at = ? WHERE id = ?', now(), server.id);
    return server;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
      if (url.pathname === '/v1/work') return sendJson(res, 200, { workBits });
      let match;
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (m) { match = { r, m }; break; }
      }
      if (!match) throw notFound();
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, decodeURIComponent(match.m[i + 1])]));
      // Read the body first: signed requests cover it.
      const body = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req, 64 * 1024);
      // Railway's proxy adds the caller's address last; anything before it could be made up.
      const forwarded = TRUST_PROXY && req.headers['x-forwarded-for'];
      const ip = forwarded ? String(forwarded).split(',').pop().trim() : req.socket.remoteAddress;
      const server = caller(req, match.r.who, { method: req.method, path: url.pathname, body, ip });
      const c = { req, params, server, ip, json: () => parseJson(body) };
      sendJson(res, 200, await match.r.handler(c));
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Something went wrong.' : e.message, ...(e.extra || {}) });
    }
  });
  server.keepAliveTimeout = 65e3;
  server.headersTimeout = 70e3;
  let closing = null;
  const close = () => (closing ||= new Promise((r) => { clearInterval(timer); server.close(() => { db.close(); r(); }); server.closeAllConnections(); }));
  return { server, db, close, cleanup };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8090);
  const { server } = createAccountsService();
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Backup Buddy accounts service listening on port ${port}`);
    if (!process.env.ADMIN_TOKEN) console.log('ADMIN_TOKEN is not set, so no servers can be added.');
  });
}
