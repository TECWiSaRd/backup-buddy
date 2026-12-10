// Server-network pods: each member runs their own Backup Buddy server and pledges space on
// it (or on a storage server, a device running the storage app) for the other members.
//
// - Every member's backups live on their own server, as in a pod "on this server". That
//   server is the coordinator for its own pieces: it keeps two copies on other members'
//   servers (fewer if the pod is smaller), checks them now and then, and makes a new copy
//   straight away when one is missing or damaged. A server that can't be reached for 2 days
//   counts as missing.
// - Backups must be end-to-end encrypted, so other members only ever hold sealed pieces.
// - Each membership has a recovery key. It derives the member's signing key and the key of
//   an encrypted copy of its records kept by the other members, so a lost server can be
//   rebuilt from the recovery key and any member's address.
// - The roster (members, admins, settings) is versioned and signed by an admin. Servers
//   pass the newest version around whenever they talk.
// - Invites go through the accounts service once (lib/directory.js); after that, servers
//   talk directly. Requests between servers are signed with the member's key.
//
// Peer endpoints are under /api/net/ and authenticated by signature, not by sign-in.

import { mkdirSync, writeFileSync, renameSync, rmSync, readFileSync, statfsSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, bad, forbidden, notFound, now, fmtBytes, sendJson, readBody, str, int } from './util.js';
import { rateLimit } from './auth.js';
import { SEALED_ID, MAX_SEALED } from './store.js';
import { logEvent, recountUsage, podCapacity } from './pods.js';
import { exportPod } from './mirror.js';
import { directoryClient } from './directory.js';
import {
  derive, identityFromSeed, memberId, signObject, verifyObject, signText, verifyText, requestText,
  seal, open, hmac, sha256hex, makeInviteCode, normalizeInviteCode, makeRecoveryKey, normalizeRecoveryKey,
} from './netcrypto.js';

const DAY = 864e5;
const MB = 2 ** 20;
const COPIES = 2;
const INVITE_DAYS = 7;
const REQUEST_DAYS = 7;
const CLOCK_SKEW = 5 * 60e3;
const MAX_INDEX = 512 * MB;
const MAX_JSON = 4 * MB;
const DEFAULT_KEEP_DAYS = 30;

const TIMINGS = {
  tickMs: 60e3,              // talk to every member, then copy, check and tidy
  offlineMs: 2 * DAY,        // unreachable this long: its copies count as missing
  requestMs: REQUEST_DAYS * DAY,
  checksPerTick: 16,         // copies spot-checked per member per tick
  pushPerTick: 400,          // pieces copied per tick
};

const validAddress = (a) => {
  try {
    const u = new URL(String(a));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.origin : null;
  } catch {
    return null;
  }
};
const readAddress = (a) => {
  const v = validAddress(a);
  if (!v) throw bad('Enter this server’s address, like https://my-server.example.ts.net');
  return v;
};
const hexId = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const clampName = (v) => String(v || '').slice(0, 60);

// ---- the roster ------------------------------------------------------------------------------

function validRoster(r) {
  return r && typeof r === 'object' && typeof r.net === 'string' && Number.isInteger(r.v) && r.v >= 1
    && typeof r.name === 'string' && Array.isArray(r.members) && r.members.length <= 200
    && r.members.every((m) => m && hexId(m.id) && typeof m.key === 'string' && memberId(m.key) === m.id && typeof m.name === 'string')
    && r.settings && typeof r.settings === 'object' && hexId(r.by) && typeof r.sig === 'string';
}

const byId = (r, id) => r.members.find((m) => m.id === id);
const nonAdmins = (r) => r.members.filter((m) => !m.admin);
const sameMembers = (a, b, skip) => {
  const strip = (r) => JSON.stringify(r.members.filter((m) => m.id !== skip).map((m) => [m.id, m.key, m.admin, m.name]).sort());
  return strip(a) === strip(b);
};

export class Network {
  constructor({ db, store, backups, hub, dataDir, directoryUrl, serverIdentity, timings = {}, quiet = false, fetchImpl = globalThis.fetch }) {
    Object.assign(this, { db, store, backups, hub, dataDir, quiet, http: fetchImpl });
    this.t = { ...TIMINGS, ...timings };
    this.dir = join(dataDir, 'net');
    this.directory = directoryUrl ? directoryClient(directoryUrl, { identity: serverIdentity }) : null;
    this.idents = new Map();
    this.busy = new Map();       // podId → promise of the running tick
    this.fetching = new Map();   // `${podId}:${hash}` → promise
    this.lastRetention = new Map();
    store.net = this;
    store.onDrop = (podId, hashes) => this.#dropped(podId, hashes);
    this.timer = setInterval(() => this.tickAll(), this.t.tickMs);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    this.closed = true;
  }

  log(...a) { if (!this.quiet) console.log(...a); }

  // ---- local state -------------------------------------------------------------------------

  net(podId) { return this.db.get('SELECT * FROM net_pods WHERE pod_id = ?', podId); }
  netByNetId(netId) { return this.db.get('SELECT * FROM net_pods WHERE net_id = ?', netId); }

  ident(np) {
    let i = this.idents.get(np.pod_id);
    if (!i || i.secret !== np.secret) {
      i = { ...identityFromSeed(derive(np.secret, 'identity')), secret: np.secret };
      this.idents.set(np.pod_id, i);
    }
    return i;
  }
  #key(np, purpose) { return derive(np.secret, purpose); }

  roster(podId) {
    const r = this.db.get('SELECT data FROM net_rosters WHERE pod_id = ? ORDER BY v DESC LIMIT 1', podId);
    return r ? JSON.parse(r.data) : null;
  }
  rosterAt(podId, v) {
    const r = this.db.get('SELECT data FROM net_rosters WHERE pod_id = ? AND v = ?', podId, v);
    return r ? JSON.parse(r.data) : null;
  }

  address() { return this.db.get("SELECT value FROM server_settings WHERE key = 'address'")?.value || process.env.PUBLIC_URL || null; }
  setAddress(a) {
    const v = readAddress(a);
    this.db.run("INSERT INTO server_settings (key, value) VALUES ('address', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", v);
    return v;
  }

  // Members' addresses are kept sealed with the membership's key.
  peerAddress(np, memberIdV) {
    const row = this.db.get('SELECT address FROM net_peers WHERE pod_id = ? AND member_id = ?', np.pod_id, memberIdV);
    if (!row?.address) return null;
    try { return open(this.#key(np, 'addresses'), Buffer.from(row.address, 'base64')).toString(); } catch { return null; }
  }
  #setPeerAddress(np, memberIdV, address) {
    const a = validAddress(address);
    if (!a || memberIdV === this.ident(np).id) return;
    this.#ensurePeer(np.pod_id, memberIdV);
    if (this.peerAddress(np, memberIdV) === a) return;
    this.db.run('UPDATE net_peers SET address = ? WHERE pod_id = ? AND member_id = ?', seal(this.#key(np, 'addresses'), Buffer.from(a)).toString('base64'), np.pod_id, memberIdV);
  }
  #ensurePeer(podId, mid) {
    this.db.run('INSERT OR IGNORE INTO net_peers (pod_id, member_id) VALUES (?, ?)', podId, mid);
  }

  pledge(podId) {
    const np = this.net(podId);
    return this.db.get('SELECT allocation FROM pod_members WHERE pod_id = ? AND user_id = ?', podId, np.user_id)?.allocation || 0;
  }
  heldBytes(podId) { return this.db.get('SELECT COALESCE(SUM(size), 0) AS b FROM net_held WHERE pod_id = ?', podId).b; }

  #myEntry(np) {
    const pod = this.db.get('SELECT used_bytes FROM pods WHERE id = ?', np.pod_id);
    return { address: this.address(), pledge: this.pledge(np.pod_id), held: this.heldBytes(np.pod_id), stored: pod.used_bytes, location: np.location };
  }

  // ---- talking to other members ---------------------------------------------------------------

  async #send(np, address, method, path, { json, bytes, timeout = 20e3, raw = false, headers: extra = {}, ident = this.ident(np) } = {}) {
    const body = bytes ?? (json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(json)));
    const time = Date.now();
    const headers = {
      'X-BB-Net': np.net_id, 'X-BB-Member': ident.id, 'X-BB-Time': String(time),
      'X-BB-Sig': signText(ident, requestText(method, path, time, body)),
      'Content-Type': bytes ? 'application/octet-stream' : 'application/json',
      ...extra,
    };
    const res = await this.http(address + path, { method, headers, body: body.length ? body : undefined, signal: AbortSignal.timeout(timeout) });
    if (raw && res.ok) return Buffer.from(await res.arrayBuffer());
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new HttpError(res.status, data.error || `Member server error (${res.status}).`), { data });
    return data;
  }

  async #toMember(np, mid, method, path, opts) {
    const address = this.peerAddress(np, mid);
    if (!address) throw new HttpError(503, 'No address for that member yet.');
    return this.#send(np, address, method, path, opts);
  }

  // ---- peer endpoints ------------------------------------------------------------------------------

  async handle(req, res, url) {
    const path = url.pathname;
    const method = req.method;
    const h = (k) => String(req.headers[k] || '');
    const time = Number(h('x-bb-time'));
    if (!Number.isFinite(time) || Math.abs(Date.now() - time) > CLOCK_SKEW) throw new HttpError(401, 'The request time is off. Check this server’s clock.');
    const reply = (out) => { if (!res.headersSent) sendJson(res, 200, out ?? { ok: true }); };
    const parse = (body) => {
      try { return body.length ? JSON.parse(body.toString()) : {}; } catch { throw bad('Invalid JSON body.'); }
    };
    const read = (limit) => (method === 'GET' ? Buffer.alloc(0) : readBody(req, limit));

    // Joining and recovering: the caller isn't on this server's roster (yet), so it signs
    // with the key it sends along.
    if (path === '/api/net/join' || path === '/api/net/recover') {
      rateLimit(`net-${path.slice(9)}:${req.socket.remoteAddress}`, 60, 60 * 60e3);
      const body = await read(64 * 1024);
      const key = h('x-bb-key');
      if (!verifyText(key, requestText(method, path + url.search, time, body), h('x-bb-sig'))) throw new HttpError(401, 'Bad signature.');
      return reply(path === '/api/net/join' ? await this.#peerJoin(parse(body), key) : this.#peerRecover(memberId(key)));
    }

    // Everything else: a member of a pod this server is in. Who it is comes from the
    // headers, so nothing big is read from strangers.
    const np = this.netByNetId(h('x-bb-net'));
    if (!np) throw notFound('This server isn’t in that pod.');
    const mid = h('x-bb-member');
    const hello = path === '/api/net/hello';
    let roster = this.roster(np.pod_id);
    const notMember = () => new HttpError(403, 'Not a member of this pod.', { code: 'not-member', rosters: this.#rostersSince(np.pod_id, Number(url.searchParams.get('v')) || 0) });
    if (!byId(roster, mid) && !hello) throw notMember();
    const limit = path === '/api/net/index' ? MAX_INDEX : path.startsWith('/api/net/pieces/') && method === 'PUT' ? MAX_SEALED : MAX_JSON;
    const body = await read(limit);
    const text = requestText(method, path + url.search, time, body);
    const json = () => parse(body);
    let member = byId(roster, mid);
    if (!member) {
      // Maybe a member added in a version this server hasn't seen: take the caller's roster.
      const b = json();
      if (Array.isArray(b.rosters)) this.adoptRosters(np.pod_id, b.rosters);
      roster = this.roster(np.pod_id);
      member = byId(roster, mid);
    }
    // A removed member learns that it was removed.
    if (!member || !verifyText(member.key, text, h('x-bb-sig'))) throw notMember();
    if (np.state === 'removed') throw new HttpError(410, 'This server is no longer in the pod.');
    this.#ensurePeer(np.pod_id, mid);

    const hash = path.match(/^\/api\/net\/pieces\/(e[0-9a-f]{64})$/)?.[1];
    if (path === '/api/net/hello' && method === 'POST') return reply(this.#peerHello(np, mid, json()));
    if (hash && method === 'PUT') return reply(await this.#peerStore(np, mid, hash, body));
    if (hash && method === 'GET') {
      const data = await this.#heldBytes(np, mid, hash);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
      return res.end(data);
    }
    if (path === '/api/net/pieces/check' && method === 'POST') return reply(await this.#peerCheck(np, mid, json()));
    if (path === '/api/net/pieces/delete' && method === 'POST') return reply(this.#peerDelete(np, mid, json()));
    if (path === '/api/net/pieces/list' && method === 'POST') return reply(this.#peerList(np, mid, json()));
    if (path === '/api/net/index' && method === 'PUT') return reply(this.#peerPutIndex(np, mid, body, Number(h('x-bb-index-version')) || 0));
    if (path === '/api/net/index' && method === 'GET') {
      const file = this.#indexFile(np.pod_id, mid);
      if (!existsSync(file)) throw notFound('No copy of that member’s records here.');
      const data = readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
      return res.end(data);
    }
    throw notFound('Unknown network endpoint.');
  }

  // Another member checking in: swap rosters, entries, addresses and admin requests.
  #peerHello(np, mid, b) {
    const podId = np.pod_id;
    if (Array.isArray(b.rosters)) this.adoptRosters(podId, b.rosters);
    if (b.entry) this.#takeEntry(np, mid, b.entry, true);
    if (Array.isArray(b.requests)) this.#mergeRequests(np, b.requests);
    const peers = {};
    for (const m of this.roster(podId).members) {
      const a = m.id === this.ident(np).id ? this.address() : this.peerAddress(np, m.id);
      if (a) peers[m.id] = a;
    }
    return { rosters: this.#rostersSince(podId, Number(b.v) || 0), entry: this.#myEntry(np), peers, requests: this.#requestsOut(podId) };
  }

  #takeEntry(np, mid, e, fromSelf) {
    if (fromSelf && e.address) this.#setPeerAddress(np, mid, e.address);
    const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);
    this.db.run('UPDATE net_peers SET pledge = ?, held = ?, stored = ?, location = ? WHERE pod_id = ? AND member_id = ?',
      n(e.pledge), n(e.held), n(e.stored), e.location === 'storage' ? 'storage' : 'server', np.pod_id, mid);
  }

  #rostersSince(podId, v) {
    return this.db.all('SELECT data FROM net_rosters WHERE pod_id = ? AND v > ? ORDER BY v LIMIT 100', podId, v).map((r) => JSON.parse(r.data));
  }

  #pieceFile(podId, owner, hash) { return join(this.dir, String(podId), owner, hash.slice(1, 3), hash); }
  #indexFile(podId, owner) { return join(this.dir, String(podId), owner, 'index.bin'); }

  #diskFree() {
    try { const s = statfsSync(this.dataDir); return s.bavail * s.bsize; } catch { return Number.MAX_SAFE_INTEGER; }
  }

  // Keep a piece for another member, within this server's pledge.
  async #peerStore(np, owner, hash, data) {
    if (data.length < 29) throw bad('Sealed piece is too small.');
    const { db } = this;
    if (db.get('SELECT 1 FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash = ?', np.pod_id, owner, hash)) return { ok: true };
    const pledge = this.pledge(np.pod_id);
    if (this.heldBytes(np.pod_id) + data.length > pledge) throw new HttpError(507, 'This member’s pledge is full.', { code: 'full' });
    if (data.length > this.#diskFree() - 256 * MB) throw new HttpError(507, 'This server’s disk is full.', { code: 'full' });
    if (np.location === 'storage') {
      const waiting = db.get('SELECT COALESCE(SUM(size), 0) AS b FROM net_held WHERE pod_id = ? AND on_storage = 0', np.pod_id).b;
      if (waiting > this.store.relay.perPod) throw new HttpError(503, 'Waiting for this member’s storage server to take what it already has.', { code: 'busy' });
    }
    const file = this.#pieceFile(np.pod_id, owner, hash);
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, file);
    db.run('INSERT OR IGNORE INTO net_held (pod_id, owner_id, hash, size, created_at) VALUES (?, ?, ?, ?, ?)', np.pod_id, owner, hash, data.length, now());
    if (np.location === 'storage') this.hub?.notifyNet(np.user_id, np.pod_id);
    return { ok: true };
  }

  async #heldBytes(np, owner, hash) {
    const row = this.db.get('SELECT on_storage FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash = ?', np.pod_id, owner, hash);
    if (!row) throw notFound('Not held here.');
    if (!row.on_storage) {
      try { return await readFile(this.#pieceFile(np.pod_id, owner, hash)); } catch { /* below */ }
      this.db.run('DELETE FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash = ?', np.pod_id, owner, hash);
      throw notFound('Not held here.');
    }
    if (!this.hub) throw new HttpError(503, 'This member’s storage server is offline.', { code: 'offline' });
    return this.hub.fetchNet(np.user_id, np.pod_id, owner, hash);
  }

  // Proof of holding: HMAC(nonce, piece) for each piece. Pieces on a storage server that is
  // offline are "unavailable", which isn't the same as missing.
  async #peerCheck(np, owner, b) {
    const nonce = Buffer.from(String(b.nonce || ''), 'base64');
    if (nonce.length < 16 || !Array.isArray(b.hashes) || b.hashes.length > 200) throw bad('Send a nonce and at most 200 pieces.');
    const proofs = {}; const missing = []; const unavailable = [];
    for (const hash of b.hashes) {
      if (!SEALED_ID.test(hash)) continue;
      try {
        proofs[hash] = hmac(nonce, await this.#heldBytes(np, owner, hash)).toString('base64');
      } catch (e) {
        if (e.status === 404) missing.push(hash); else unavailable.push(hash);
      }
    }
    return { proofs, missing, unavailable };
  }

  #peerDelete(np, owner, b) {
    if (!Array.isArray(b.hashes) || b.hashes.length > 5000) throw bad('At most 5000 pieces at a time.');
    let n = 0;
    for (const hash of b.hashes) if (SEALED_ID.test(hash)) n += this.#forget(np.pod_id, owner, hash);
    return { deleted: n };
  }

  #forget(podId, owner, hash) {
    const r = this.db.run('DELETE FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash = ?', podId, owner, hash);
    rmSync(this.#pieceFile(podId, owner, hash), { force: true });
    return r.changes;
  }

  #peerList(np, owner, b) {
    const after = typeof b.after === 'string' ? b.after : '';
    return { hashes: this.db.all('SELECT hash FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash > ? ORDER BY hash LIMIT 5000', np.pod_id, owner, after).map((r) => r.hash) };
  }

  #peerPutIndex(np, owner, data, version) {
    if (data.length > Math.max(this.pledge(np.pod_id) - this.heldBytes(np.pod_id), 64 * MB)) throw new HttpError(507, 'No room for this member’s records.');
    const file = this.#indexFile(np.pod_id, owner);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(`${file}.tmp`, data);
    renameSync(`${file}.tmp`, file);
    return { ok: true, version };
  }

  // A member with only its recovery key asking which pod it was in.
  #peerRecover(mid) {
    for (const np of this.db.all("SELECT * FROM net_pods WHERE state != 'removed'")) {
      const roster = this.roster(np.pod_id);
      if (!byId(roster, mid)) continue;
      const peers = {};
      for (const m of roster.members) {
        const a = m.id === this.ident(np).id ? this.address() : this.peerAddress(np, m.id);
        if (a) peers[m.id] = a;
      }
      return { net: np.net_id, rosters: this.#rostersSince(np.pod_id, 0), peers, hasIndex: existsSync(this.#indexFile(np.pod_id, mid)) };
    }
    throw notFound('This server doesn’t know that recovery key. Check it, or try another member’s server.');
  }

  // A new member with a one-time invite.
  async #peerJoin(b, key) {
    const np = this.netByNetId(String(b.net || ''));
    if (!np || np.state !== 'active') throw notFound('This server isn’t in that pod any more.');
    const proofHash = sha256hex(String(b.proof || ''));
    const inv = this.db.get('SELECT * FROM net_invites WHERE pod_id = ? AND proof_hash = ?', np.pod_id, proofHash);
    if (!inv || inv.used_at || inv.expires_at < now()) throw new HttpError(403, 'That invite has been used or has expired. Ask for a new one.');
    const roster = this.roster(np.pod_id);
    const me = byId(roster, this.ident(np).id);
    if (!me?.admin) throw new HttpError(403, 'The member who invited you isn’t an admin any more. Ask an admin for a new invite.');
    const mid = memberId(key);
    if (byId(roster, mid)) return { rosters: this.#rostersSince(np.pod_id, 0), peers: this.#peerHello(np, mid, {}).peers };
    const name = clampName(b.name) || 'A member';
    this.db.run('UPDATE net_invites SET used_at = ?, used_by = ?, used_name = ? WHERE id = ?', now(), mid, name, inv.id);
    this.#signRoster(np, { ...roster, members: [...roster.members, { id: mid, key, name, admin: false, joined: now() }] });
    this.#ensurePeer(np.pod_id, mid);
    if (b.entry) this.#takeEntry(np, mid, b.entry, true);
    return { rosters: this.#rostersSince(np.pod_id, 0), peers: this.#peerHello(np, mid, {}).peers };
  }

  // ---- rosters --------------------------------------------------------------------------------------

  #signRoster(np, next) {
    const ident = this.ident(np);
    const cur = this.roster(np.pod_id);
    const signed = signObject(ident, { ...next, v: cur.v + 1, by: ident.id, at: now(), sig: undefined });
    this.#storeRoster(np, cur, signed);
    this.kick(np.pod_id);
    return signed;
  }

  // Is `next` a valid successor of `cur`? Returns an error message or null.
  #checkStep(np, cur, next) {
    if (!validRoster(next) || next.net !== cur.net) return 'malformed';
    const signer = byId(cur, next.by);
    if (!signer || !verifyObject(signer.key, next)) return 'bad signature';
    if (signer.admin) return null;
    // A member leaving on their own.
    if (!byId(next, signer.id) && sameMembers(cur, next, signer.id) && JSON.stringify(cur.settings) === JSON.stringify(next.settings) && cur.name === next.name) return null;
    // An admin request that passed: every other non-admin approved, 7 days, no admin refused.
    const after = byId(next, signer.id);
    if (after?.admin && sameMembers(cur, { ...next, members: next.members.map((m) => (m.id === signer.id ? { ...m, admin: false } : m)) })
      && JSON.stringify(cur.settings) === JSON.stringify(next.settings) && cur.name === next.name) {
      return this.#grantError(np, cur, signer, next.grant) ? 'admin request not granted' : null;
    }
    return 'not allowed';
  }

  #grantError(np, roster, member, grant) {
    const req = grant?.request;
    if (!req || req.member !== member.id || req.net !== roster.net || !verifyObject(member.key, req)) return 'no request';
    if (now() - req.at < this.t.requestMs) return 'too early';
    const approvals = new Set((grant.approvals || []).filter((a) => a.request === req.id && byId(roster, a.member) && verifyObject(byId(roster, a.member).key, a)).map((a) => a.member));
    if (nonAdmins(roster).some((m) => m.id !== member.id && !approvals.has(m.id))) return 'missing approvals';
    const known = this.#request(np.pod_id, req.id);
    if (known && Object.keys(known.refusals).some((id) => byId(roster, id)?.admin)) return 'refused';
    return null;
  }

  // Newer rosters from another member. Applied in order; each must follow from the last.
  adoptRosters(podId, list) {
    const np = this.net(podId);
    let changed = false;
    for (const next of [...list].filter(validRoster).sort((a, b) => a.v - b.v)) {
      const cur = this.roster(podId);
      if (next.net !== np.net_id) continue;
      if (next.v === cur.v + 1) {
        if (this.#checkStep(np, cur, next)) continue;
        this.#storeRoster(np, cur, next);
        changed = true;
      } else if (next.v === cur.v && next.sig !== cur.sig && next.sig < cur.sig) {
        // Two admins changed the roster at once: everyone keeps the same one of the two.
        const base = this.rosterAt(podId, cur.v - 1);
        if (!base || this.#checkStep(np, base, next)) continue;
        this.db.run('DELETE FROM net_rosters WHERE pod_id = ? AND v = ?', podId, cur.v);
        this.#storeRoster(np, cur, next);
        changed = true;
        // If the change that lost was ours, make it again on top.
        if (cur.by === this.ident(np).id && byId(next, cur.by)?.admin) this.#reapply(np, base, cur, next);
      }
    }
    return changed;
  }

  #reapply(np, base, mine, winner) {
    let members = winner.members.slice();
    for (const m of mine.members) if (!byId(base, m.id) && !byId(winner, m.id)) members.push(m);
    for (const m of base.members) if (!byId(mine, m.id)) members = members.filter((x) => x.id !== m.id);
    for (const m of mine.members) {
      const b = byId(base, m.id);
      if (b && b.admin !== m.admin) members = members.map((x) => (x.id === m.id ? { ...x, admin: m.admin } : x));
    }
    const settings = { ...winner.settings };
    for (const k of Object.keys(mine.settings)) if (JSON.stringify(mine.settings[k]) !== JSON.stringify(base.settings[k])) settings[k] = mine.settings[k];
    const name = mine.name !== base.name ? mine.name : winner.name;
    this.#signRoster(np, { ...winner, members, settings, name });
  }

  // Store a roster and act on what changed.
  #storeRoster(np, old, next) {
    const { db } = this;
    const podId = np.pod_id;
    db.run('INSERT OR REPLACE INTO net_rosters (pod_id, v, data) VALUES (?, ?, ?)', podId, next.v, JSON.stringify(next));
    if (!old) return;
    const meId = this.ident(np).id;
    const actor = byId(old, next.by)?.name || byId(next, next.by)?.name || 'An admin';
    const local = (id) => (id === meId ? 'you' : byId(next, id)?.name || byId(old, id)?.name || 'a member');
    for (const m of next.members) {
      if (!byId(old, m.id)) {
        this.#ensurePeer(podId, m.id);
        if (m.id !== meId) logEvent(db, podId, null, 'joined', `${m.name} joined the pod with their own server.`);
      }
    }
    for (const m of old.members) {
      if (byId(next, m.id)) continue;
      if (m.id === meId) {
        this.#removedHere(np, next.by === meId ? 'left' : `${actor} removed this server from the pod`);
        continue;
      }
      // Its copies of our pieces no longer count, and we stop holding its pieces.
      db.run('DELETE FROM net_copies WHERE pod_id = ? AND member_id = ?', podId, m.id);
      for (const h of db.all('SELECT hash FROM net_held WHERE pod_id = ? AND owner_id = ?', podId, m.id)) this.#forget(podId, m.id, h.hash);
      rmSync(join(this.dir, String(podId), m.id), { recursive: true, force: true });
      db.run('DELETE FROM net_peers WHERE pod_id = ? AND member_id = ?', podId, m.id);
      logEvent(db, podId, null, 'removed', next.by === m.id ? `${m.name} left the pod.` : `${actor} removed ${m.name} from the pod.`);
    }
    for (const m of next.members) {
      const o = byId(old, m.id);
      if (o && !o.admin && m.admin) {
        logEvent(db, podId, null, 'admin', next.grant ? `${m.name} became an admin: every other member approved and no admin refused within ${REQUEST_DAYS} days.` : `${actor} made ${local(m.id)} an admin.`);
        db.run("DELETE FROM net_requests WHERE pod_id = ? AND json_extract(data, '$.request.member') = ?", podId, m.id);
      }
      if (o && o.admin && !m.admin) logEvent(db, podId, null, 'admin', `${actor} removed ${local(m.id)} as an admin.`);
    }
    if (next.name !== old.name) {
      db.run('UPDATE pods SET name = ? WHERE id = ?', next.name, podId);
      logEvent(db, podId, null, 'settings', `${actor} renamed the pod to “${next.name}”.`);
    }
    const s0 = old.settings; const s1 = next.settings;
    if (s1.keepDays !== s0.keepDays) logEvent(db, podId, null, 'settings', s1.keepDays ? `${actor} set clean-up to remove unpinned versions older than ${s1.keepDays} days.` : `${actor} turned off automatic clean-up.`);
    if (s1.memberLimit !== s0.memberLimit) logEvent(db, podId, null, 'settings', s1.memberLimit ? `${actor} set the per-member limit to ${fmtBytes(s1.memberLimit)}.` : `${actor} removed the per-member limit.`);
    if (np.state === 'removed' && byId(next, meId)) db.run("UPDATE net_pods SET state = 'active' WHERE pod_id = ?", podId);
  }

  #removedHere(np, why) {
    const { db } = this;
    db.run("UPDATE net_pods SET state = 'removed' WHERE pod_id = ?", np.pod_id);
    db.run('DELETE FROM net_copies WHERE pod_id = ?', np.pod_id);
    db.run('DELETE FROM net_held WHERE pod_id = ?', np.pod_id);
    rmSync(join(this.dir, String(np.pod_id)), { recursive: true, force: true });
    logEvent(db, np.pod_id, null, 'removed', `${why[0].toUpperCase()}${why.slice(1)}. Your backups are still on this server, but no other member keeps copies any more.`);
  }

  // ---- admin requests -----------------------------------------------------------------------------

  #request(podId, id) {
    const r = this.db.get('SELECT data FROM net_requests WHERE pod_id = ? AND id = ?', podId, id);
    return r ? JSON.parse(r.data) : null;
  }
  #requestsOut(podId) { return this.db.all('SELECT data FROM net_requests WHERE pod_id = ?', podId).map((r) => JSON.parse(r.data)); }

  #mergeRequests(np, list) {
    const podId = np.pod_id;
    const roster = this.roster(podId);
    for (const rec of list.slice(0, 50)) {
      const req = rec?.request;
      const who = req && byId(roster, req.member);
      if (!who || who.admin || req.net !== np.net_id || typeof req.id !== 'string' || req.id.length > 40 || !verifyObject(who.key, req)) continue;
      const known = this.#request(podId, req.id);
      const cur = known || { request: req, approvals: {}, refusals: {} };
      if (!known) logEvent(this.db, podId, null, 'admin-request', `${who.name} asked to become an admin. It's granted in ${REQUEST_DAYS} days if every other member approves and no admin refuses.`);
      for (const [kind, field] of [['approvals', 'approve'], ['refusals', 'refuse']]) {
        for (const a of Object.values(rec[kind] || {})) {
          const m = a && byId(roster, a.member);
          if (!m || cur[kind][m.id] || a.request !== req.id || a.type !== field || !verifyObject(m.key, a)) continue;
          cur[kind][m.id] = a;
          logEvent(this.db, podId, null, 'admin-request', `${m.name} ${field === 'approve' ? 'approved' : 'refused'} ${who.name}'s request to become an admin.`);
        }
      }
      this.db.run('INSERT OR REPLACE INTO net_requests (pod_id, id, data) VALUES (?, ?, ?)', podId, req.id, JSON.stringify(cur));
    }
  }

  // ---- background work ---------------------------------------------------------------------------

  tickAll() {
    if (this.closed) return;
    for (const { pod_id: podId } of this.db.all("SELECT pod_id FROM net_pods WHERE state != 'removed'")) this.tick(podId).catch((e) => this.log(`Network pod ${podId}: ${e.message}`));
  }

  // Run a tick for this pod soon (after a change), or right after the current one.
  kick(podId) {
    if (this.closed) return;
    setImmediate(() => this.tick(podId).catch((e) => this.log(`Network pod ${podId}: ${e.message}`)));
  }

  tick(podId) {
    const running = this.busy.get(podId);
    if (running) { running.again = true; return running.promise; }
    const state = { again: false };
    state.promise = (async () => {
      try {
        do {
          state.again = false;
          await this.#tick(podId);
        } while (state.again && !this.closed);
      } finally {
        this.busy.delete(podId);
      }
    })();
    this.busy.set(podId, state);
    return state.promise;
  }

  async #tick(podId) {
    let np = this.net(podId);
    if (!np || this.closed) return;
    await this.#helloAll(np);
    np = this.net(podId);
    if (!np || np.state === 'removed' || this.closed) return;
    await this.#sendDeletes(np);
    await this.#checkCopies(np);
    await this.#replicate(np);
    await this.#fetchBack(np);
    await this.#sendIndex(np);
    this.#grantRequests(np);
    this.#retention(np);
    await this.#pullFromStorage(np);
  }

  #others(np) {
    const me = this.ident(np).id;
    return this.roster(np.pod_id).members.filter((m) => m.id !== me);
  }

  async #helloAll(np) {
    const podId = np.pod_id;
    const roster = this.roster(podId);
    const body = { v: roster.v, rosters: [roster], entry: this.#myEntry(np), requests: this.#requestsOut(podId) };
    await Promise.all(this.#others(np).map(async (m) => {
      const t = now();
      this.db.run('UPDATE net_peers SET last_try = ? WHERE pod_id = ? AND member_id = ?', t, podId, m.id);
      try {
        const r = await this.#toMember(np, m.id, 'POST', `/api/net/hello?v=${roster.v}`, { json: body, timeout: 15e3 });
        if (Array.isArray(r.rosters)) this.adoptRosters(podId, r.rosters);
        if (r.entry) this.#takeEntry(np, m.id, r.entry, true);
        // Addresses of members we couldn't reach before, from someone who can.
        for (const [id, a] of Object.entries(r.peers || {})) if (byId(this.roster(podId), id) && !this.peerAddress(np, id)) this.#setPeerAddress(np, id, a);
        if (Array.isArray(r.requests)) this.#mergeRequests(np, r.requests);
        this.db.run('UPDATE net_peers SET last_ok = ?, error = NULL WHERE pod_id = ? AND member_id = ?', now(), podId, m.id);
      } catch (e) {
        if (e.data?.code === 'not-member' && Array.isArray(e.data.rosters)) this.adoptRosters(podId, e.data.rosters);
        this.db.run('UPDATE net_peers SET error = ? WHERE pod_id = ? AND member_id = ?', String(e.message).slice(0, 200), podId, m.id);
      }
    }));
  }

  // Members whose copies count: reachable within the last 2 days.
  #counted(np) {
    const cutoff = now() - this.t.offlineMs;
    const ids = new Set(this.#others(np).map((m) => m.id));
    return this.db.all('SELECT * FROM net_peers WHERE pod_id = ? AND last_ok >= ?', np.pod_id, cutoff).filter((p) => ids.has(p.member_id));
  }
  // Reachable right now: the latest check-in got an answer (and not too long ago).
  #isLive(p) { return !!p.last_ok && p.last_ok >= (p.last_try || 0) && now() - p.last_ok < Math.max(this.t.tickMs * 3, 60e3); }
  #live(np) { return this.#counted(np).filter((p) => this.#isLive(p)); }
  target(np) { return Math.min(COPIES, this.#others(np).length); }

  async #push(np, peer, hash) {
    const data = await readFile(this.store.path(np.pod_id, hash));
    await this.#toMember(np, peer.member_id, 'PUT', `/api/net/pieces/${hash}`, { bytes: data, timeout: 120e3 });
    this.db.run('INSERT OR IGNORE INTO net_copies (pod_id, hash, member_id, checked_at) VALUES (?, ?, ?, ?)', np.pod_id, hash, peer.member_id, now());
    peer.held += data.length;
  }

  // Copy pieces that have fewer than two counted copies to the members with the most room.
  async #replicate(np) {
    const { db } = this;
    const podId = np.pod_id;
    const target = this.target(np);
    if (!target) return;
    const counted = this.#counted(np);
    const live = this.#live(np);
    const countedIds = counted.map((p) => p.member_id);
    const inList = countedIds.length ? countedIds.map(() => '?').join(',') : "''";
    const room = (p) => p.pledge - p.held;
    const full = new Set();
    let pushed = 0;

    // Members over their (lowered) pledge: move our copies elsewhere first.
    for (const over of live.filter((p) => p.held > p.pledge)) {
      let excess = over.held - over.pledge;
      for (const c of db.all('SELECT c.hash, k.stored_size FROM net_copies c JOIN chunks k ON k.pod_id = c.pod_id AND k.hash = c.hash WHERE c.pod_id = ? AND c.member_id = ? AND k.on_host = 1 LIMIT 500', podId, over.member_id)) {
        if (excess <= 0 || this.closed) break;
        const holders = new Set(db.all('SELECT member_id FROM net_copies WHERE pod_id = ? AND hash = ?', podId, c.hash).map((r) => r.member_id));
        const dest = live.filter((p) => !holders.has(p.member_id) && p.held <= p.pledge && room(p) > c.stored_size && !full.has(p.member_id)).sort((a, b) => room(b) - room(a))[0];
        if (!dest) break;
        try {
          await this.#push(np, dest, c.hash);
          await this.#toMember(np, over.member_id, 'POST', '/api/net/pieces/delete', { json: { hashes: [c.hash] } });
          db.run('DELETE FROM net_copies WHERE pod_id = ? AND hash = ? AND member_id = ?', podId, c.hash, over.member_id);
          excess -= c.stored_size; over.held -= c.stored_size;
        } catch (e) {
          if (e.status === 507) full.add(dest.member_id); else break;
        }
      }
    }

    // Too few copies.
    const need = db.all(`SELECT * FROM (SELECT k.hash, k.stored_size, k.created_at, (SELECT COUNT(*) FROM net_copies c WHERE c.pod_id = k.pod_id AND c.hash = k.hash AND c.member_id IN (${inList})) AS n
      FROM chunks k WHERE k.pod_id = ? AND k.on_host = 1 AND (k.refs > 0 OR k.created_at > ?)) WHERE n < ? ORDER BY created_at LIMIT ?`,
    ...countedIds, podId, now() - DAY, target, this.t.pushPerTick);
    for (const c of need) {
      if (this.closed) return;
      let n = c.n;
      const holders = new Set(db.all('SELECT member_id FROM net_copies WHERE pod_id = ? AND hash = ?', podId, c.hash).map((r) => r.member_id));
      while (n < target) {
        const dest = live.filter((p) => !holders.has(p.member_id) && !full.has(p.member_id) && room(p) >= c.stored_size).sort((a, b) => room(b) - room(a))[0];
        if (!dest) break;
        try {
          await this.#push(np, dest, c.hash);
          holders.add(dest.member_id); n++; pushed++;
        } catch (e) {
          if (e.status === 507 || e.status === 503) full.add(dest.member_id);
          else if (e.code === 'ENOENT') break;
          else { dest.last_ok = 0; live.splice(live.indexOf(dest), 1); }
        }
      }
    }

    // More copies than needed (a member came back after its copies were replaced): remove
    // the extras from the members with the least room.
    const extra = db.all(`SELECT hash FROM net_copies WHERE pod_id = ? AND member_id IN (${inList}) GROUP BY hash HAVING COUNT(*) > ? LIMIT 500`, podId, ...countedIds, target);
    for (const { hash } of extra) {
      const holders = db.all('SELECT member_id FROM net_copies WHERE pod_id = ? AND hash = ?', podId, hash).map((r) => live.find((p) => p.member_id === r.member_id)).filter(Boolean).sort((a, b) => room(a) - room(b));
      const drop = holders.slice(0, Math.max(0, holders.length - target));
      for (const p of drop) {
        try {
          await this.#toMember(np, p.member_id, 'POST', '/api/net/pieces/delete', { json: { hashes: [hash] } });
          db.run('DELETE FROM net_copies WHERE pod_id = ? AND hash = ? AND member_id = ?', podId, hash, p.member_id);
        } catch { /* next time */ }
      }
    }
    if (pushed) this.log(`Network pod ${podId}: copied ${pushed} piece(s) to other members.`);
  }

  // Spot-check copies: each member proves it still has the exact bytes. Missing or damaged
  // copies are forgotten, so the next step copies them again straight away.
  async #checkCopies(np) {
    const { db } = this;
    const podId = np.pod_id;
    let lost = 0;
    for (const p of this.#live(np)) {
      const rows = db.all('SELECT hash FROM net_copies WHERE pod_id = ? AND member_id = ? ORDER BY checked_at LIMIT ?', podId, p.member_id, this.t.checksPerTick);
      if (!rows.length) continue;
      const nonce = randomBytes(24);
      let r;
      try {
        r = await this.#toMember(np, p.member_id, 'POST', '/api/net/pieces/check', { json: { nonce: nonce.toString('base64'), hashes: rows.map((x) => x.hash) } });
      } catch { continue; }
      for (const { hash } of rows) {
        let bad = (r.missing || []).includes(hash);
        if (!bad && r.proofs?.[hash]) {
          const local = await readFile(this.store.path(podId, hash)).catch(() => null);
          if (local && hmac(nonce, local).toString('base64') !== r.proofs[hash]) {
            bad = true;
            this.#toMember(np, p.member_id, 'POST', '/api/net/pieces/delete', { json: { hashes: [hash] } }).catch(() => {});
          }
        }
        if (bad) { db.run('DELETE FROM net_copies WHERE pod_id = ? AND hash = ? AND member_id = ?', podId, hash, p.member_id); lost++; } else if (r.proofs?.[hash]) db.run('UPDATE net_copies SET checked_at = ? WHERE pod_id = ? AND hash = ? AND member_id = ?', now(), podId, hash, p.member_id);
      }
    }
    if (lost) logEvent(db, podId, null, 'repair', `Found ${lost} missing or damaged cop${lost === 1 ? 'y' : 'ies'} of your pieces on other members’ servers. Copying ${lost === 1 ? 'it' : 'them'} again.`);
  }

  // Pieces this server deleted: tell the members holding copies.
  #dropped(podId, hashes) {
    if (!this.net(podId)) return;
    for (const h of hashes) {
      if (this.db.get('SELECT 1 FROM net_copies WHERE pod_id = ? AND hash = ?', podId, h)) this.db.run('INSERT OR IGNORE INTO net_gone (pod_id, hash) VALUES (?, ?)', podId, h);
    }
  }

  async #sendDeletes(np) {
    const { db } = this;
    const podId = np.pod_id;
    const gone = db.all('SELECT g.hash, c.member_id FROM net_gone g JOIN net_copies c ON c.pod_id = g.pod_id AND c.hash = g.hash WHERE g.pod_id = ? LIMIT 20000', podId);
    const byMember = new Map();
    for (const r of gone) (byMember.get(r.member_id) || byMember.set(r.member_id, []).get(r.member_id)).push(r.hash);
    for (const [mid, hashes] of byMember) {
      for (let i = 0; i < hashes.length; i += 5000) {
        const part = hashes.slice(i, i + 5000);
        try {
          await this.#toMember(np, mid, 'POST', '/api/net/pieces/delete', { json: { hashes: part } });
          db.tx(() => { for (const h of part) db.run('DELETE FROM net_copies WHERE pod_id = ? AND hash = ? AND member_id = ?', podId, h, mid); });
        } catch { break; }
      }
    }
    // Forget members that left; then deletes with no copies left are done.
    db.run('DELETE FROM net_gone WHERE pod_id = ? AND NOT EXISTS (SELECT 1 FROM net_copies c WHERE c.pod_id = net_gone.pod_id AND c.hash = net_gone.hash)', podId);
    db.run('DELETE FROM net_gone WHERE pod_id = ? AND EXISTS (SELECT 1 FROM chunks k WHERE k.pod_id = net_gone.pod_id AND k.hash = net_gone.hash)', podId);
  }

  // ---- reading pieces back from other members ------------------------------------------------------

  // A piece this server should have but doesn't (after recovering it): from a member holding it.
  fetch(podId, hash) {
    const key = `${podId}:${hash}`;
    let p = this.fetching.get(key);
    if (!p) {
      p = this.#fetch(podId, hash).finally(() => this.fetching.delete(key));
      this.fetching.set(key, p);
    }
    return p;
  }

  async #fetch(podId, hash) {
    const np = this.net(podId);
    const c = this.db.get('SELECT * FROM chunks WHERE pod_id = ? AND hash = ?', podId, hash);
    if (!np || !c) throw new HttpError(404, 'That piece is missing from storage.');
    const holders = this.db.all('SELECT member_id FROM net_copies WHERE pod_id = ? AND hash = ?', podId, hash).map((r) => r.member_id);
    const others = this.#others(np).map((m) => m.id).filter((id) => !holders.includes(id));
    for (const mid of [...holders, ...others]) {
      try {
        const data = await this.#toMember(np, mid, 'GET', `/api/net/pieces/${hash}`, { raw: true, timeout: 60e3 });
        if (data.length !== c.stored_size || !this.store.restore(podId, hash, data)) continue;
        this.db.run('INSERT OR IGNORE INTO net_copies (pod_id, hash, member_id, checked_at) VALUES (?, ?, ?, ?)', podId, hash, mid, now());
        this.db.run('UPDATE chunks SET fetched_at = NULL WHERE pod_id = ? AND hash = ?', podId, hash);
        return data;
      } catch { /* next member */ }
    }
    throw new HttpError(503, 'No member that holds this piece could be reached. Try again later.', { offline: true });
  }

  // After a recovery: bring every piece back onto this server, a batch per tick.
  async #fetchBack(np) {
    const rows = this.db.all('SELECT hash FROM chunks WHERE pod_id = ? AND on_host = 0 LIMIT 200', np.pod_id);
    for (const r of rows) {
      if (this.closed) return;
      await this.fetch(np.pod_id, r.hash).catch(() => {});
    }
    if (rows.length && !this.db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND on_host = 0', np.pod_id)) {
      logEvent(this.db, np.pod_id, null, 'recovered', 'All pieces are back on this server.');
    }
  }

  // ---- the encrypted copy of this member's records ------------------------------------------------

  #markIndex(podId) { this.db.run('UPDATE net_pods SET index_version = index_version + 1 WHERE pod_id = ?', podId); }
  changed(podId) {
    if (!this.net(podId)) return;
    this.#markIndex(podId);
    this.kick(podId);
  }

  #buildIndex(np) {
    const file = join(tmpdir(), `bb-index-${process.pid}-${randomBytes(6).toString('hex')}.db`);
    try {
      exportPod(this.db, np.pod_id, file);
      const data = zlib.zstdCompressSync(readFileSync(file));
      return seal(this.#key(np, 'index'), data);
    } finally {
      for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
    }
  }

  async #sendIndex(np) {
    const live = this.#live(np).filter((p) => (p.index_sent || 0) < np.index_version);
    if (!live.length) return;
    const blob = this.#buildIndex(np);
    for (const p of live) {
      try {
        await this.#toMember(np, p.member_id, 'PUT', '/api/net/index', { bytes: blob, timeout: 300e3, headers: { 'X-BB-Index-Version': String(np.index_version) } });
        this.db.run('UPDATE net_peers SET index_sent = ? WHERE pod_id = ? AND member_id = ?', np.index_version, np.pod_id, p.member_id);
      } catch { /* next tick */ }
    }
  }

  // ---- admin requests that passed, and clean-up ------------------------------------------------------

  #grantRequests(np) {
    const roster = this.roster(np.pod_id);
    const me = byId(roster, this.ident(np).id);
    if (!me || me.admin) return;
    for (const rec of this.#requestsOut(np.pod_id)) {
      if (rec.request.member !== me.id) continue;
      const grant = { request: rec.request, approvals: Object.values(rec.approvals) };
      if (this.#grantError(np, roster, me, grant)) continue;
      this.#signRoster(np, { ...roster, members: roster.members.map((m) => (m.id === me.id ? { ...m, admin: true } : m)), grant });
      return;
    }
  }

  // Versions older than the pod's clean-up age, unless pinned; the newest of each name stays.
  #retention(np) {
    const last = this.lastRetention.get(np.pod_id) || 0;
    if (now() - last < Math.min(3600e3, this.t.tickMs * 10)) return;
    this.lastRetention.set(np.pod_id, now());
    const days = this.roster(np.pod_id).settings.keepDays;
    if (!days) return;
    const old = this.db.all(`SELECT s.id, s.name FROM snapshots s WHERE s.pod_id = ? AND s.status = 'complete' AND s.pinned = 0 AND s.finished_at < ?
      AND s.id != (SELECT t.id FROM snapshots t WHERE t.pod_id = s.pod_id AND t.user_id = s.user_id AND t.name = s.name AND t.status = 'complete' ORDER BY t.finished_at DESC, t.id DESC LIMIT 1)`,
    np.pod_id, now() - days * DAY);
    for (const s of old) this.backups.delete(s.id);
    if (old.length) {
      logEvent(this.db, np.pod_id, np.user_id, 'retention', `automatically removed ${old.length} unpinned version${old.length === 1 ? '' : 's'} older than ${days} days, keeping the newest of each backup.`);
      this.changed(np.pod_id);
    }
  }

  // Pieces held on a storage server, coming back after the pledge moved to this server.
  async #pullFromStorage(np) {
    if (np.location !== 'server' || !this.hub) return;
    const rows = this.db.all('SELECT owner_id, hash FROM net_held WHERE pod_id = ? AND on_storage = 1 LIMIT 100', np.pod_id);
    for (const r of rows) {
      try {
        const data = await this.hub.fetchNet(np.user_id, np.pod_id, r.owner_id, r.hash);
        const file = this.#pieceFile(np.pod_id, r.owner_id, r.hash);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, data);
        this.db.run('UPDATE net_held SET on_storage = 0 WHERE pod_id = ? AND owner_id = ? AND hash = ?', np.pod_id, r.owner_id, r.hash);
      } catch { return; }
    }
  }

  // ---- for the storage app (pledge kept on a storage server) -------------------------------------------

  storagePending(podId, after = '', limit = 1000) {
    return this.db.all("SELECT owner_id AS owner, hash, size FROM net_held WHERE pod_id = ? AND on_storage = 0 AND owner_id || ':' || hash > ? ORDER BY owner_id, hash LIMIT ?", podId, after, limit);
  }
  storagePiece(podId, owner, hash) {
    if (!this.db.get('SELECT 1 FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash = ? AND on_storage = 0', podId, owner, hash)) throw notFound('Not waiting here.');
    return readFile(this.#pieceFile(podId, owner, hash));
  }
  storageHave(podId, items) {
    let n = 0;
    for (const { owner, hash } of items) {
      if (!this.db.run('UPDATE net_held SET on_storage = 1 WHERE pod_id = ? AND owner_id = ? AND hash = ? AND on_storage = 0', podId, owner, hash).changes) continue;
      rmSync(this.#pieceFile(podId, owner, hash), { force: true });
      n++;
    }
    return n;
  }
  storageKeep(podId, items) {
    return items.filter(({ owner, hash }) => this.db.get('SELECT 1 FROM net_held WHERE pod_id = ? AND owner_id = ? AND hash = ?', podId, owner, hash));
  }

  // ---- actions from people using this server -----------------------------------------------------------

  #newMembership(user, { name, pledge, location, netId, secret }) {
    const { db } = this;
    return db.tx(() => {
      const r = db.run("INSERT INTO pods (name, description, status, storage, require_encryption, created_by, created_at) VALUES (?, '', 'active', 'network', 1, ?, ?)", name, user.id, now());
      const podId = Number(r.lastInsertRowid);
      db.run("INSERT INTO pod_members (pod_id, user_id, role, allocation, joined_at) VALUES (?, ?, 'founder', ?, ?)", podId, user.id, pledge, now());
      db.run('INSERT INTO net_pods (pod_id, net_id, user_id, secret, location, created_at) VALUES (?, ?, ?, ?, ?, ?)', podId, netId, user.id, secret, location, now());
      return podId;
    });
  }

  create(user, b) {
    const name = str(b.name, 'Pod name', { min: 1, max: 60 });
    const pledge = int(b.pledge, 'Pledge', { min: 10 * MB });
    const location = b.location === 'storage' ? 'storage' : 'server';
    const address = this.setAddress(b.address ?? this.address());
    const keepDays = int(b.keepDays ?? DEFAULT_KEEP_DAYS, 'Clean-up age', { min: 0, max: 3650 });
    const memberLimit = int(b.memberLimit, 'Member limit', { min: MB, optional: true }) ?? null;
    if (location === 'server') this.#checkDisk(pledge);
    const secret = makeRecoveryKey();
    const netId = randomBytes(16).toString('hex');
    const podId = this.#newMembership(user, { name, pledge, location, netId, secret });
    const np = this.net(podId);
    const ident = this.ident(np);
    const roster = signObject(ident, { net: netId, v: 1, name, members: [{ id: ident.id, key: ident.publicKey, name: clampName(user.name), admin: true, joined: now() }], settings: { keepDays, memberLimit }, by: ident.id, at: now() });
    this.#storeRoster(np, null, roster);
    logEvent(this.db, podId, user.id, 'created', `created the pod on this server (${address}) and pledged ${fmtBytes(pledge)}${location === 'storage' ? ' on their storage server' : ''}.`);
    return { podId, recoveryKey: secret };
  }

  #checkDisk(bytes) {
    const free = this.#diskFree();
    if (bytes > free) throw bad(`This server only has ${fmtBytes(free)} of free disk space.`);
  }

  #requireNet(podId, userId, { admin = false, active = true } = {}) {
    const np = this.net(podId);
    if (!np || np.user_id !== userId) throw notFound('Pod not found.');
    if (active && np.state === 'removed') throw bad('This server is no longer in the pod.');
    const roster = this.roster(podId);
    const me = byId(roster, this.ident(np).id);
    if (admin && !me?.admin) throw forbidden('Only the pod’s admins can do this.');
    return { np, roster, me };
  }

  async invite(podId, user) {
    const { np } = this.#requireNet(podId, user.id, { admin: true });
    if (!this.address()) throw bad('Set this server’s address first, so the new member’s server can reach it.');
    if (!this.directory) throw bad('Invites need the Backup Buddy service. Set DIRECTORY_URL.');
    const code = makeInviteCode();
    const lookup = derive(code, 'lookup').toString('hex');
    const proof = derive(code, 'join').toString('hex');
    const payload = { address: this.address(), net: np.net_id, name: this.roster(podId).name, inviter: user.name };
    const blob = seal(derive(code, 'invite'), Buffer.from(JSON.stringify(payload))).toString('base64');
    const { expiresAt } = await this.directory.call('POST', '/v1/invites', { id: lookup, blob });
    this.db.run('INSERT INTO net_invites (id, pod_id, proof_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)', lookup, podId, sha256hex(proof), user.id, now(), expiresAt || now() + INVITE_DAYS * DAY);
    logEvent(this.db, podId, user.id, 'invite', 'created a one-time invite code.');
    return { code, expiresAt };
  }

  async cancelInvite(podId, user, id) {
    this.#requireNet(podId, user.id, { admin: true });
    const inv = this.db.get('SELECT * FROM net_invites WHERE id = ? AND pod_id = ?', id, podId);
    if (!inv) throw notFound('No such invite.');
    if (!inv.used_at) await this.directory?.call('DELETE', `/v1/invites/${id}`).catch(() => {});
    this.db.run('DELETE FROM net_invites WHERE id = ?', id);
    return { ok: true };
  }

  async join(user, b) {
    const code = normalizeInviteCode(b.code);
    if (!code) throw bad('Invite codes look like XXXX-XXXX-XXXX-XXXX.');
    const pledge = int(b.pledge, 'Pledge', { min: 10 * MB });
    const location = b.location === 'storage' ? 'storage' : 'server';
    if (location === 'server') this.#checkDisk(pledge);
    const address = this.setAddress(b.address ?? this.address());
    if (!this.directory) throw bad('Invites need the Backup Buddy service. Set DIRECTORY_URL.');
    // Claiming deletes the entry from the service, so each code works once.
    const { blob } = await this.directory.call('POST', `/v1/invites/${derive(code, 'lookup').toString('hex')}/claim`);
    let inv;
    try { inv = JSON.parse(open(derive(code, 'invite'), Buffer.from(blob, 'base64')).toString()); } catch { throw bad('That invite couldn’t be opened.'); }
    if (this.netByNetId(inv.net)) throw bad('This server is already in that pod.');
    const inviter = validAddress(inv.address);
    if (!inviter) throw bad('That invite has no usable server address.');

    const secret = makeRecoveryKey();
    const ident = identityFromSeed(derive(secret, 'identity'));
    const fake = { pod_id: 0, net_id: inv.net, secret };
    let r;
    try {
      r = await this.#send(fake, inviter, 'POST', '/api/net/join', {
        ident,
        json: { net: inv.net, proof: derive(code, 'join').toString('hex'), name: clampName(user.name), entry: { address, pledge, held: 0, stored: 0, location } },
        headers: { 'X-BB-Key': ident.publicKey },
      });
    } catch (e) {
      throw new HttpError(e.status === 403 ? 403 : 502, e.status ? e.message : `Couldn’t reach the inviting server at ${inviter}. It has to be on and reachable from this server.`);
    }
    const rosters = (r.rosters || []).filter(validRoster).sort((a, c) => a.v - c.v);
    const latest = rosters.at(-1);
    if (!latest || !byId(latest, ident.id)) throw new HttpError(502, 'The inviting server didn’t add this server to the pod.');
    const podId = this.#newMembership(user, { name: latest.name, pledge, location, netId: inv.net, secret });
    const np = this.net(podId);
    for (const x of rosters) this.db.run('INSERT OR REPLACE INTO net_rosters (pod_id, v, data) VALUES (?, ?, ?)', podId, x.v, JSON.stringify(x));
    for (const m of latest.members) if (m.id !== ident.id) this.#ensurePeer(podId, m.id);
    for (const [id, a] of Object.entries(r.peers || {})) if (byId(latest, id)) this.#setPeerAddress(np, id, a);
    logEvent(this.db, podId, user.id, 'joined', `joined the pod with this server and pledged ${fmtBytes(pledge)}${location === 'storage' ? ' on their storage server' : ''}.`);
    this.kick(podId);
    return { podId, recoveryKey: secret };
  }

  // Rebuild a membership on a new server from its recovery key and any member's address.
  async recover(user, b) {
    const secret = normalizeRecoveryKey(b.recoveryKey);
    if (!secret) throw bad('Recovery keys look like XXXXX-XXXXX-XXXXX-XXXXX-XXXXX.');
    const from = readAddress(b.memberAddress);
    const address = this.setAddress(b.address ?? this.address());
    const ident = identityFromSeed(derive(secret, 'identity'));
    const fake = { pod_id: 0, net_id: '', secret };
    let info; let indexBlob;
    try {
      info = await this.#send(fake, from, 'POST', '/api/net/recover', { ident, json: {}, headers: { 'X-BB-Key': ident.publicKey } });
      fake.net_id = info.net;
      if (this.netByNetId(info.net)) throw bad('This server is already in that pod.');
      const holders = [from, ...Object.values(info.peers || {})];
      for (const a of [...new Set(holders)]) {
        try { indexBlob = await this.#send(fake, a, 'GET', '/api/net/index', { ident, raw: true, timeout: 300e3 }); break; } catch { /* next */ }
      }
    } catch (e) {
      throw new HttpError(e.status && e.status < 500 ? e.status : 502, e.status ? e.message : `Couldn’t reach ${from}.`);
    }
    const rosters = (info.rosters || []).filter(validRoster).sort((a, c) => a.v - c.v);
    const latest = rosters.at(-1);
    const meEntry = latest && byId(latest, ident.id);
    if (!meEntry) throw bad('That member’s server doesn’t list this recovery key in the pod.');
    const pledge = int(b.pledge ?? 0, 'Pledge', { min: 0 }) || 10 * MB;

    const podId = this.#newMembership(user, { name: latest.name, pledge, location: 'server', netId: info.net, secret });
    const np = this.net(podId);
    for (const x of rosters) this.db.run('INSERT OR REPLACE INTO net_rosters (pod_id, v, data) VALUES (?, ?, ?)', podId, x.v, JSON.stringify(x));
    for (const m of latest.members) if (m.id !== ident.id) this.#ensurePeer(podId, m.id);
    for (const [id, a] of Object.entries(info.peers || {})) if (byId(latest, id)) this.#setPeerAddress(np, id, a);
    let restored = 0;
    if (indexBlob) restored = this.#importIndex(np, user, indexBlob);
    // Where each piece is: ask every member.
    for (const m of latest.members) {
      if (m.id === ident.id) continue;
      let after = '';
      for (;;) {
        let r;
        try { r = await this.#toMember(np, m.id, 'POST', '/api/net/pieces/list', { json: { after } }); } catch { break; }
        this.db.tx(() => { for (const h of r.hashes) if (this.db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND hash = ?', podId, h)) this.db.run('INSERT OR IGNORE INTO net_copies (pod_id, hash, member_id, checked_at) VALUES (?, ?, ?, ?)', podId, h, m.id, now()); });
        if (r.hashes.length < 5000) break;
        after = r.hashes.at(-1);
      }
    }
    logEvent(this.db, podId, user.id, 'recovered', `recovered this membership on a new server (${address}) with the recovery key: ${restored} backup${restored === 1 ? '' : 's'}. Pieces come back from the other members in the background.`);
    this.kick(podId);
    return { podId, backups: restored };
  }

  #importIndex(np, user, blob) {
    const file = join(tmpdir(), `bb-recover-${process.pid}-${randomBytes(6).toString('hex')}.db`);
    const { db } = this;
    try {
      writeFileSync(file, zlib.zstdDecompressSync(open(this.#key(np, 'index'), blob)));
      const src = new DatabaseSync(file, { readOnly: true });
      try {
        const pod = src.prepare('SELECT * FROM pods LIMIT 1').get();
        if (!pod) return 0;
        db.run('UPDATE pods SET key_scope = ? WHERE id = ?', pod.key_scope ?? pod.id, np.pod_id);
        const snaps = src.prepare('SELECT * FROM snapshots WHERE pod_id = ?').all(pod.id);
        db.tx(() => {
          for (const c of src.prepare('SELECT * FROM chunks WHERE pod_id = ?').all(pod.id)) {
            db.run('INSERT OR IGNORE INTO chunks (pod_id, hash, size, stored_size, codec, refs, owner_id, created_at, on_host) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)', np.pod_id, c.hash, c.size, c.stored_size, c.codec, c.refs, user.id, c.created_at);
          }
          for (const s of snaps) {
            const r = db.run(`INSERT INTO snapshots (pod_id, user_id, name, note, status, pinned, source, encrypted, file_count, logical_bytes, new_bytes, reused_files, created_at, finished_at)
              VALUES (?, ?, ?, ?, 'complete', ?, ?, ?, ?, ?, ?, ?, ?, ?)`, np.pod_id, user.id, s.name, s.note, s.pinned, s.source, s.encrypted, s.file_count, s.logical_bytes, s.new_bytes, s.reused_files, s.created_at, s.finished_at);
            const sid = Number(r.lastInsertRowid);
            for (const f of src.prepare('SELECT * FROM files WHERE snapshot_id = ?').all(s.id)) {
              const fr = db.run('INSERT INTO files (snapshot_id, path, size, mtime, crc32, name_enc) VALUES (?, ?, ?, ?, ?, ?)', sid, f.path, f.size, f.mtime, f.crc32, f.name_enc);
              const fid = Number(fr.lastInsertRowid);
              for (const fc of src.prepare('SELECT seq, hash FROM file_chunks WHERE file_id = ?').all(f.id)) db.run('INSERT INTO file_chunks (file_id, seq, hash) VALUES (?, ?, ?)', fid, fc.seq, fc.hash);
            }
          }
          recountUsage(db, np.pod_id);
        });
        return snaps.length;
      } finally {
        src.close();
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw bad('The copy of your records couldn’t be opened with this recovery key.');
    } finally {
      rmSync(file, { force: true });
    }
  }

  // Settings kept in the roster: name, clean-up age, per-member limit. Admins only.
  settings(podId, user, b) {
    const { np, roster } = this.#requireNet(podId, user.id, { admin: true });
    const next = { ...roster, settings: { ...roster.settings } };
    if (b.name !== undefined) next.name = str(b.name, 'Pod name', { min: 1, max: 60 });
    if (b.keepDays !== undefined) next.settings.keepDays = int(b.keepDays, 'Clean-up age', { min: 0, max: 3650 });
    if (b.memberLimit !== undefined) next.settings.memberLimit = int(b.memberLimit, 'Member limit', { min: MB, optional: true }) ?? null;
    if (JSON.stringify(next) !== JSON.stringify(roster)) this.#signRoster(np, next);
  }

  removeMember(podId, user, mid) {
    const { np, roster } = this.#requireNet(podId, user.id, { admin: true });
    if (mid === this.ident(np).id) throw bad('To leave the pod yourself, delete it from Settings.');
    if (!byId(roster, mid)) throw notFound('No such member.');
    this.#signRoster(np, { ...roster, members: roster.members.filter((m) => m.id !== mid) });
  }

  makeAdmin(podId, user, mid, admin = true) {
    const { np, roster } = this.#requireNet(podId, user.id, { admin: true });
    if (!byId(roster, mid)) throw notFound('No such member.');
    if (!admin && roster.members.filter((m) => m.admin).length === 1) throw bad('The pod needs at least one admin.');
    this.#signRoster(np, { ...roster, members: roster.members.map((m) => (m.id === mid ? { ...m, admin } : m)) });
  }

  requestAdmin(podId, user) {
    const { np, me } = this.#requireNet(podId, user.id);
    if (me.admin) throw bad('You are already an admin.');
    if (this.#requestsOut(podId).some((r) => r.request.member === me.id)) throw bad('You already asked. It’s shown on the pod page.');
    const req = signObject(this.ident(np), { type: 'admin-request', net: np.net_id, id: randomBytes(8).toString('hex'), member: me.id, at: now() });
    this.#mergeRequests(np, [{ request: req, approvals: {}, refusals: {} }]);
    this.kick(podId);
  }

  answerRequest(podId, user, requestId, approve) {
    const { np, me } = this.#requireNet(podId, user.id);
    const rec = this.#request(podId, requestId);
    if (!rec) throw notFound('No such request.');
    if (rec.request.member === me.id) throw bad('You can’t answer your own request.');
    if (approve && me.admin) {
      // An admin approving simply makes them an admin.
      this.makeAdmin(podId, user, rec.request.member, true);
      return;
    }
    const type = approve ? 'approve' : 'refuse';
    const a = signObject(this.ident(np), { type, net: np.net_id, request: requestId, member: me.id, at: now() });
    this.#mergeRequests(np, [{ ...rec, [approve ? 'approvals' : 'refusals']: { [me.id]: a } }]);
    this.kick(podId);
  }

  // Lowering a pledge: the pieces over the new amount move to members with room. If there
  // isn't room for them anywhere, say how far it can go down now.
  setPledge(podId, user, pledge) {
    const { np } = this.#requireNet(podId, user.id);
    pledge = int(pledge, 'Pledge', { min: 10 * MB });
    const cur = this.pledge(podId);
    const held = this.heldBytes(podId);
    const pod = this.db.get('SELECT used_bytes FROM pods WHERE id = ?', podId);
    if (pledge > cur && np.location === 'server') this.#checkDisk(pledge - cur);
    if (Math.floor(pledge / COPIES) < pod.used_bytes) throw bad(`Your own backups take ${fmtBytes(pod.used_bytes)}, and each is kept twice on others’ servers, so your pledge can’t go below ${fmtBytes(pod.used_bytes * COPIES)} until you delete some.`);
    if (pledge < held) {
      // Each owner's pieces can go to any member but that owner (and not back here).
      const peers = this.db.all('SELECT member_id, pledge, held FROM net_peers WHERE pod_id = ? AND last_ok >= ?', podId, now() - this.t.offlineMs);
      const room = (p) => Math.max(0, p.pledge - p.held);
      const total = peers.reduce((s, p) => s + room(p), 0);
      const movable = this.db.all('SELECT owner_id, SUM(size) AS b FROM net_held WHERE pod_id = ? GROUP BY owner_id', podId)
        .reduce((s, o) => s + Math.min(o.b, peers.filter((p) => p.member_id !== o.owner_id).reduce((t, p) => t + room(p), 0)), 0);
      const elsewhere = Math.min(total, movable);
      if (held - pledge > elsewhere) {
        const lowest = Math.max(10 * MB, held - elsewhere);
        throw bad(`You hold ${fmtBytes(held)} for other members, and the others only have ${fmtBytes(elsewhere)} of room to take it. You can lower your pledge to ${fmtBytes(lowest)} now.`);
      }
    }
    this.db.run('UPDATE pod_members SET allocation = ? WHERE pod_id = ? AND user_id = ?', pledge, podId, user.id);
    logEvent(this.db, podId, user.id, 'allocation', `changed their pledge from ${fmtBytes(cur)} to ${fmtBytes(pledge)}${pledge < held ? '. Pieces over the new amount are moving to other members' : ''}.`);
    this.kick(podId);
  }

  setLocation(podId, user, location) {
    const { np } = this.#requireNet(podId, user.id);
    if (!['server', 'storage'].includes(location)) throw bad('location must be "server" or "storage".');
    if (location === np.location) return;
    this.db.run('UPDATE net_pods SET location = ? WHERE pod_id = ?', location, podId);
    logEvent(this.db, podId, user.id, 'settings', location === 'storage' ? 'moved their pledge to their storage server.' : 'moved their pledge back onto their server.');
    if (location === 'storage') this.hub?.notifyNet(user.id, podId);
    this.kick(podId);
  }

  // Leaving: a roster without this member, signed by itself, sent to everyone it can reach.
  async leave(podId, user) {
    const np = this.net(podId);
    if (!np || np.user_id !== user.id) return;
    const roster = this.roster(podId);
    if (np.state !== 'removed' && byId(roster, this.ident(np).id) && roster.members.length > 1) {
      const next = this.#signRoster(np, { ...roster, members: roster.members.filter((m) => m.id !== this.ident(np).id) });
      await Promise.all(this.#others(np).map((m) => this.#toMember(np, m.id, 'POST', `/api/net/hello?v=${next.v}`, { json: { v: next.v, rosters: [next] }, timeout: 10e3 }).catch(() => {})));
    }
  }

  markKeyShown(podId, user) {
    this.#requireNet(podId, user.id, { active: false });
    this.db.run('UPDATE net_pods SET key_shown = 1 WHERE pod_id = ?', podId);
  }

  // ---- what the pod page shows ---------------------------------------------------------------------

  capacity(podId) { return podCapacity(this.db, podId); }

  status(podId, userId) {
    const { db } = this;
    const np = this.net(podId);
    if (!np || np.user_id !== userId) return null;
    const roster = this.roster(podId);
    const meId = this.ident(np).id;
    const amAdmin = !!byId(roster, meId)?.admin;
    const counted = new Set(this.#counted(np).map((p) => p.member_id));
    const target = this.target(np);
    const pod = db.get('SELECT used_bytes, name FROM pods WHERE id = ?', podId);
    // After being removed, this server is no longer on the roster, but the page still shows it.
    const listed = byId(roster, meId) ? roster.members : [{ id: meId, name: db.get('SELECT name FROM users WHERE id = ?', np.user_id)?.name || 'You', admin: false }, ...roster.members];
    const members = listed.map((m) => {
      if (m.id === meId) return { id: m.id, name: m.name, admin: m.admin, me: true, address: this.address(), pledge: this.pledge(podId), held: this.heldBytes(podId), stored: pod.used_bytes, location: np.location, online: true };
      const p = db.get('SELECT * FROM net_peers WHERE pod_id = ? AND member_id = ?', podId, m.id) || {};
      const copies = db.get('SELECT COUNT(*) AS n, COALESCE(SUM(k.stored_size), 0) AS b FROM net_copies c JOIN chunks k ON k.pod_id = c.pod_id AND k.hash = c.hash WHERE c.pod_id = ? AND c.member_id = ?', podId, m.id);
      return {
        id: m.id, name: m.name, admin: m.admin, me: false, address: amAdmin ? this.peerAddress(np, m.id) : undefined,
        pledge: p.pledge || 0, held: p.held || 0, stored: p.stored || 0, location: p.location || 'server',
        lastSeen: p.last_ok || null, online: this.#isLive(p), counted: counted.has(m.id),
        error: p.error || null, holdsForMe: copies.b,
      };
    });
    const ids = [...counted];
    const inList = ids.length ? ids.map(() => '?').join(',') : "''";
    const pieces = db.get(`SELECT COUNT(*) AS n,
        SUM(CASE WHEN (SELECT COUNT(*) FROM net_copies c WHERE c.pod_id = k.pod_id AND c.hash = k.hash AND c.member_id IN (${inList})) >= ? THEN 1 ELSE 0 END) AS full,
        SUM(CASE WHEN on_host = 0 THEN 1 ELSE 0 END) AS away
      FROM chunks k WHERE k.pod_id = ? AND k.refs > 0`, ...ids, target, podId);
    const requests = this.#requestsOut(podId).map((r) => {
      const who = byId(roster, r.request.member);
      if (!who) return null;
      const need = nonAdmins(roster).filter((m) => m.id !== who.id && !r.approvals[m.id]).map((m) => m.name);
      return {
        id: r.request.id, member: who.id, name: who.name, mine: who.id === meId, at: r.request.at, decideAt: r.request.at + this.t.requestMs,
        approvals: Object.keys(r.approvals).map((id) => byId(roster, id)?.name).filter(Boolean),
        refusals: Object.keys(r.refusals).filter((id) => byId(roster, id)?.admin).map((id) => byId(roster, id).name),
        waitingFor: need, answered: !!(r.approvals[meId] || r.refusals[meId]),
      };
    }).filter(Boolean);
    return {
      netId: np.net_id, memberId: meId, admin: amAdmin, state: np.state, location: np.location, address: this.address(),
      settings: roster.settings, rosterVersion: roster.v, members, target,
      copies: { pieces: pieces.n || 0, full: pieces.full || 0, away: pieces.away || 0 },
      capacity: this.capacity(podId), recoveryKeyShown: !!np.key_shown,
      invites: amAdmin ? db.all('SELECT id, created_at AS createdAt, expires_at AS expiresAt, used_name AS usedName, used_at AS usedAt FROM net_invites WHERE pod_id = ? AND (used_at IS NOT NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 50', podId, now()) : undefined,
      requests,
    };
  }

  // The recovery key, for the person whose membership it is (shown again on request).
  recoveryKey(podId, user) {
    const { np } = this.#requireNet(podId, user.id, { active: false });
    return np.secret;
  }

  // Delete local network state for a pod being deleted.
  removePod(podId) {
    rmSync(join(this.dir, String(podId)), { recursive: true, force: true });
    this.idents.delete(podId);
  }
}
