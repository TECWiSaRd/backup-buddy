// Shared accounts for several Backup Buddy servers. One sign-in works on every server that
// uses this service, and each person has one encryption key everywhere. Pods and backups
// stay on the servers; this service only holds accounts.
//
// Backup Buddy servers call it with their own server key. A server can only read or change
// accounts that have signed in to that server, so one compromised server can't reach the
// rest. Server keys are managed with ADMIN_TOKEN (see accounts/admin.js).
//
//   PORT=8090 ADMIN_TOKEN=… DATA_DIR=./accounts-data node accounts/server.js

import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, bad, notFound, sendJson, readJson, str, now, validVault, validEmail } from '../lib/util.js';
import { hashPassword, verifyPassword, rateLimit } from '../lib/auth.js';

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
`;

const sha = (s) => createHash('sha256').update(s).digest();
const PASSWORD_HASH = /^scrypt\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$/;

export function createAccountsService({ dataDir = process.env.DATA_DIR || './accounts-data', adminToken = process.env.ADMIN_TOKEN } = {}) {
  mkdirSync(resolve(dataDir), { recursive: true });
  const db = new DatabaseSync(join(resolve(dataDir), 'accounts.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const get = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);

  if (adminToken && adminToken.length < 24) throw new Error('ADMIN_TOKEN must be at least 24 characters.');

  const account = (a) => ({ id: a.id, email: a.email, name: a.name, keyId: a.key_id, keyInUse: !!a.key_in_use, pwChangedAt: a.pw_changed_at });
  const byId = (id) => get('SELECT * FROM accounts WHERE id = ?', id);
  const link = (server, accountId) => run('INSERT OR IGNORE INTO links (server_id, account_id, created_at) VALUES (?, ?, ?)', server.id, accountId, now());
  const linked = (server, accountId) => {
    const a = byId(accountId);
    if (!a || !get('SELECT 1 FROM links WHERE server_id = ? AND account_id = ?', server.id, a.id)) throw notFound('No such account on this server.');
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
    servers: all('SELECT s.id, s.name, s.created_at, s.last_seen_at, (SELECT COUNT(*) FROM links l WHERE l.server_id = s.id) AS accounts FROM servers s ORDER BY s.id'),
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
    const r = run('INSERT INTO accounts (email, name, pw_hash, pw_changed_at, created_at) VALUES (?, ?, ?, ?, ?)', email, name, await hashPassword(password), t, t);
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
    const r = run('INSERT INTO accounts (email, name, pw_hash, pw_changed_at, vault, key_id, key_in_use, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      email, name, b.pwHash, t, b.vault ? JSON.stringify(b.vault) : null, b.vault?.keyId ?? null, b.vault && b.keyInUse ? 1 : 0, t);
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
    if (!a || !(await verifyPassword(String(b.password || ''), a.pw_hash))) throw new HttpError(401, 'Email or password is incorrect.');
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

  // ---- HTTP ------------------------------------------------------------------------------

  const adminHash = adminToken ? sha(adminToken) : null;
  function caller(req, who) {
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (who === 'admin') {
      if (!adminHash) throw new HttpError(403, 'Administration is turned off. Set ADMIN_TOKEN to turn it on.');
      if (!timingSafeEqual(sha(token), adminHash)) throw new HttpError(401, 'Wrong admin token.');
      return null;
    }
    const server = token && get('SELECT * FROM servers WHERE key_hash = ?', sha(token).toString('hex'));
    if (!server) throw new HttpError(401, 'Unknown server key.', { code: 'server-key' });
    if (!server.last_seen_at || now() - server.last_seen_at > 60e3) run('UPDATE servers SET last_seen_at = ? WHERE id = ?', now(), server.id);
    return server;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
      let match;
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (m) { match = { r, m }; break; }
      }
      if (!match) throw notFound();
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, decodeURIComponent(match.m[i + 1])]));
      const c = { req, params, server: caller(req, match.r.who), json: () => readJson(req, 64 * 1024) };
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
  const close = () => (closing ||= new Promise((r) => server.close(() => { db.close(); r(); })));
  return { server, db, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8090);
  const { server } = createAccountsService();
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Backup Buddy accounts service listening on port ${port}`);
    if (!process.env.ADMIN_TOKEN) console.log('ADMIN_TOKEN is not set, so no servers can be added.');
  });
}
