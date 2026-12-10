import http from 'node:http';
import https from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { ChunkStore } from './lib/store.js';
import { Backups } from './lib/backups.js';
import { StorageHub } from './lib/storage.js';
import { Network } from './lib/network.js';
import { serverIdentity, DEFAULT_DIRECTORY } from './lib/directory.js';
import { buildRoutes } from './lib/routes.js';
import { makeAccounts } from './lib/accounts.js';
import { authenticate, pruneSessions } from './lib/auth.js';
import { HttpError, sendJson, readJson } from './lib/util.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const gb = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback) * 2 ** 30;
const PUBLIC = join(ROOT, 'public');
const VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

// Behind a reverse proxy on this machine, rate limits should count the real client.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function clientIp(req) {
  const peer = req.socket.remoteAddress;
  const forwarded = req.headers['x-forwarded-for'];
  return forwarded && LOOPBACK.has(peer) ? String(forwarded).split(',').pop().trim() : peer;
}

export function createApp({
  dataDir = process.env.DATA_DIR || join(ROOT, 'data'), quiet = false, tls = null,
  sharedAccounts = { url: process.env.ACCOUNTS_URL, key: process.env.ACCOUNTS_KEY },
  relay = { perPod: gb(process.env.RELAY_SPACE_GB, 5), total: gb(process.env.RELAY_SPACE_TOTAL_GB, 20) },
  storageTimings = {},
  // Server-network pods: invites go through this service (the shared accounts service).
  directoryUrl = process.env.DIRECTORY_URL ?? DEFAULT_DIRECTORY,
  networkTimings = {},
} = {}) {
  dataDir = resolve(dataDir);
  mkdirSync(dataDir, { recursive: true });
  const db = openDb(join(dataDir, 'backup-buddy.db'));
  const identity = serverIdentity(dataDir);
  const store = new ChunkStore(db, dataDir, { relayPerPod: relay.perPod, relayTotal: relay.total });
  const hub = new StorageHub(db, store, storageTimings);
  const backups = new Backups(db, store);
  const network = new Network({ db, store, backups, hub, dataDir, directoryUrl: directoryUrl || null, serverIdentity: identity, timings: networkTimings, quiet });
  const accounts = makeAccounts(db, { ...sharedAccounts, identity });
  const routes = buildRoutes({ db, store, backups, dataDir, version: VERSION, accounts, hub, network });
  // Move existing accounts to the service now, rather than at the first sign-in.
  accounts.importExisting?.().catch((e) => { if (!quiet) console.error(`Accounts service: ${e.message} (will retry at the next sign-in)`); });

  const maintenance = () => {
    try {
      pruneSessions(db);
      const n = backups.cleanupStale();
      if (n && !quiet) console.log(`Cleaned up ${n} abandoned upload(s).`);
      store.evict(); // pieces brought back for restores, once both founders' computers hold them
      keepAlive();
    } catch (e) {
      console.error('Maintenance failed:', e);
    }
  };
  // Once a day, tell the shared accounts service who still uses this server (signed in, CLI
  // tokens, or backups kept in a server network) so their logins aren't removed as unused.
  let lastKeepAlive = 0;
  const keepAlive = () => {
    if (!accounts.keepAlive || Date.now() - lastKeepAlive < 864e5) return;
    lastKeepAlive = Date.now();
    const ids = db.all(`SELECT id FROM users WHERE account_id IS NOT NULL AND (last_active > ?
      OR id IN (SELECT user_id FROM net_pods WHERE state = 'active')
      OR id IN (SELECT user_id FROM api_tokens WHERE last_used_at > ?))`, Date.now() - 90 * 864e5, Date.now() - 90 * 864e5).map((r) => r.id);
    accounts.keepAlive(ids).catch(() => {});
  };
  maintenance();
  const timer = setInterval(maintenance, 3600e3);
  timer.unref();

  async function handleApi(req, res, url) {
    const method = req.method;
    let match = null;
    let methodMismatch = false;
    for (const r of routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      if (r.method !== method) { methodMismatch = true; continue; }
      match = { r, m };
      break;
    }
    if (!match) throw new HttpError(methodMismatch ? 405 : 404, methodMismatch ? 'Method not allowed.' : 'Unknown API endpoint.');

    const { r, m } = match;
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    let who = authenticate(db, req);
    if (who) who = await accounts.refresh(who);
    if (who) db.run('UPDATE users SET last_active = ? WHERE id = ? AND (last_active IS NULL OR last_active < ?)', Date.now(), who.user.id, Date.now() - 3600e3);
    if (r.auth && !who) throw new HttpError(401, 'Please sign in.');
    // CSRF protection: browsers can't send custom headers cross-site without CORS approval.
    if (method !== 'GET' && who?.via !== 'token' && req.headers['x-requested-with'] !== 'BackupBuddy') {
      throw new HttpError(403, 'Missing request header.');
    }
    const ctx = {
      req, res, params, query: url.searchParams,
      user: who?.user, via: who?.via,
      ip: clientIp(req),
      json: () => readJson(req),
    };
    const out = await r.handler(ctx);
    if (!res.headersSent) sendJson(res, 200, out ?? { ok: true });
  }

  async function serveStatic(req, res, url) {
    let p = decodeURIComponent(url.pathname);
    if (p === '/' || !extname(p)) p = '/index.html';
    const file = resolve(join(PUBLIC, p));
    if (!file.startsWith(PUBLIC)) throw new HttpError(404, 'Not found.');
    try {
      const st = await stat(file);
      if (!st.isFile()) throw new Error();
      const body = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[extname(file)] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': p === '/index.html' ? 'no-cache' : 'public, max-age=300',
        ...SECURITY_HEADERS,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      throw new HttpError(404, 'Not found.');
    }
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      // Other members' servers: signed requests, no sign-in.
      if (url.pathname.startsWith('/api/net/')) await network.handle(req, res, url);
      else if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
      else throw new HttpError(405, 'Method not allowed.');
    } catch (e) {
      if (e.code === 'ENOSPC' || /disk is full/.test(e.message)) {
        console.error(e);
        e = new HttpError(507, 'The server’s disk is full. A founder needs to free up space or move the data to a bigger disk.');
      }
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) {
        // If we're rejecting an upload part-way, read and discard the rest of the body first:
        // most clients treat a response that arrives mid-upload as a network error.
        const closing = !req.complete;
        if (closing && !req.destroyed) {
          const remaining = Number(req.headers['content-length'] || 0) - req.socket.bytesRead;
          if (remaining < 512 * 1024 * 1024) {
            req.resume();
            await new Promise((r) => { req.once('end', r); req.once('close', r); });
          }
        }
        if (res.destroyed) return;
        sendJson(res, status, { error: status === 500 ? 'Something went wrong on the server.' : e.message, ...(e.extra || {}) }, closing ? { Connection: 'close' } : {});
      } else {
        res.destroy();
      }
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.requestTimeout = 0; // large uploads can take a long time
  // Keep idle connections longer than clients do, so the server never closes a socket at
  // the same moment a client reuses it (which surfaces as ECONNRESET on slow machines).
  server.keepAliveTimeout = 65e3;
  server.headersTimeout = 70e3;

  let closing;
  const close = () => (closing ??= new Promise((r) => {
    clearInterval(timer);
    network.close();
    hub.close(); // ends open long polls, so close() doesn't wait for them
    server.close(() => { db.close(); r(); });
    server.closeIdleConnections();
    // Storage apps keep their connections open between polls: don't wait the 65s for them.
    setTimeout(() => server.closeAllConnections(), 1000).unref();
  }));
  return { server, db, store, hub, network, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '127.0.0.1';
  const { TLS_CERT, TLS_KEY } = process.env;
  if (!TLS_CERT !== !TLS_KEY) {
    console.error('Set both TLS_CERT and TLS_KEY (paths to your certificate and key), or neither.');
    process.exit(1);
  }
  const tls = TLS_CERT ? { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) } : null;
  const { server } = createApp({ tls });
  server.listen(port, host, () => {
    if (process.env.ACCOUNTS_URL) console.log(`Accounts are shared through ${process.env.ACCOUNTS_URL}`);
    console.log(`Backup Buddy ${VERSION} running at ${tls ? 'https' : 'http'}://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (host === '127.0.0.1') console.log('Only this computer can connect. Set HOST=0.0.0.0 to let buddies on your network join.');
    else if (!tls) console.log('Buddies on other computers need https to use encryption in the browser. See "HTTPS" in README.md.');
  });
}
