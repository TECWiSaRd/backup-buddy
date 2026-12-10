// Coordinates the founders' storage apps for pods kept on the founders' own computers.
//
// A storage app connects out to this server, so it works behind a home router with no
// port forwarding, and long-polls for work:
//   fetch  send back pieces this server no longer has (for a restore, or for the other
//          founder's computer to repair its copy)
//   sync   a pod changed: bring your copy up to date
// Uploads arrive here first. Once both founders' computers confirm a piece, the server's
// copy is removed (see ChunkStore.evict), so the server only ever holds what's in transit.

import { HttpError, now } from './util.js';

const ONLINE_MS = 90e3;        // a storage app polls every ~25s; this long without one = offline
const POLL_MS = 25e3;
const RESEND_MS = 60e3;        // a task taken but not answered (app restarted?) is offered again
const OFFLINE_GIVE_UP_MS = 45e3;
const MAX_FETCH_MS = 30 * 60e3;
const BATCH = 200;

const offline = () => new HttpError(503, 'The founders’ computers that hold this backup are offline. Try again when one of them is on.', { offline: true });
const gone = () => new HttpError(404, 'That piece isn’t on either founder’s computer.');

export class StorageHub {
  constructor(db, store, { onlineMs = ONLINE_MS, offlineGiveUpMs = OFFLINE_GIVE_UP_MS } = {}) {
    this.db = db;
    this.store = store;
    this.onlineMs = onlineMs;
    this.offlineGiveUpMs = offlineGiveUpMs;
    store.hub = this;
    this.queues = new Map();   // userId → { fetch: Map(key → task), inflight: Map(key → { task, at }), sync: Set(podId), net: Set(podId) }
    this.waiters = new Map();  // userId → wake function of the open long poll
    this.pending = new Map();  // key → { podId, hash, promise, resolve, reject, asked, tried, started }
    this.timer = setInterval(() => this.#sweep(), Math.min(5000, offlineGiveUpMs / 2));
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    for (const p of this.pending.values()) p.reject(new HttpError(503, 'The server is shutting down.'));
    this.pending.clear();
    for (const wake of this.waiters.values()) wake();
    this.waiters.clear();
  }

  #queue(userId) {
    let q = this.queues.get(userId);
    if (!q) this.queues.set(userId, (q = { fetch: new Map(), inflight: new Map(), sync: new Set(), net: new Set() }));
    return q;
  }

  #wake(userId) {
    const wake = this.waiters.get(userId);
    if (wake) { this.waiters.delete(userId); wake(); }
  }

  online(userId) {
    if (this.waiters.has(userId)) return true;
    const d = this.db.get('SELECT last_seen FROM storage_devices WHERE user_id = ?', userId);
    return !!d && now() - d.last_seen < this.onlineMs;
  }

  #holders(podId, hash) {
    return this.db.all(`SELECT h.user_id FROM holders h JOIN pod_members m ON m.pod_id = h.pod_id AND m.user_id = h.user_id AND m.role = 'founder'
      WHERE h.pod_id = ? AND h.hash = ?`, podId, hash).map((r) => r.user_id);
  }

  // Bytes of a piece from a founder's computer. Shared by everyone waiting for the same piece.
  fetch(podId, hash, { exclude } = {}) {
    const key = `${podId}:${hash}`;
    let p = this.pending.get(key);
    if (!p) {
      let resolve, reject;
      const promise = new Promise((a, b) => { resolve = a; reject = b; });
      promise.catch(() => {}); // prefetches don't wait; real readers get the error themselves
      p = { key, podId, hash, promise, resolve, reject, asked: new Set(), tried: new Set(), started: now() };
      this.pending.set(key, p);
    }
    if (exclude !== undefined) p.tried.add(exclude);
    this.#ask(p);
    return p.promise;
  }

  // Server-network pods: a piece this person's storage server keeps for another member.
  fetchNet(userId, podId, owner, hash) {
    const key = `n:${podId}:${owner}:${hash}`;
    let p = this.pending.get(key);
    if (!p) {
      if (!this.online(userId)) return Promise.reject(offline());
      let resolve, reject;
      const promise = new Promise((a, b) => { resolve = a; reject = b; });
      promise.catch(() => {});
      p = { key, net: true, user: userId, podId, owner, hash, promise, resolve, reject, asked: new Set([userId]), tried: new Set(), started: now() };
      this.pending.set(key, p);
      this.#queue(userId).fetch.set(key, { net: podId, owner, hash });
      this.#wake(userId);
    }
    return p.promise;
  }

  deliverNet(userId, podId, owner, hash, data) {
    const key = `n:${podId}:${owner}:${hash}`;
    this.#queue(userId).inflight.delete(key);
    const p = this.pending.get(key);
    if (p) this.#finish(p, data ? null : gone(), data);
    return { ok: true };
  }

  notifyNet(userId, podId) {
    this.#queue(userId).net.add(podId);
    this.#wake(userId);
  }

  #finish(p, err, data) {
    this.pending.delete(p.key);
    for (const u of p.asked) {
      const q = this.queues.get(u);
      q?.fetch.delete(p.key);
      q?.inflight.delete(p.key);
    }
    if (err) p.reject(err); else p.resolve(data);
  }

  // Ask one online holder (or every holder, if none is online: whoever comes back first).
  #ask(p) {
    if (!this.pending.has(p.key)) return;
    if (p.net) {
      if (p.tried.has(p.user)) this.#finish(p, offline());
      return;
    }
    const candidates = this.#holders(p.podId, p.hash).filter((u) => !p.tried.has(u));
    const waiting = [...p.asked].filter((u) => !p.tried.has(u));
    if (!candidates.length) {
      if (!waiting.length) this.#finish(p, gone());
      return;
    }
    if (waiting.some((u) => this.online(u))) return;
    const up = candidates.filter((u) => this.online(u));
    const choose = up.length ? [up[Math.floor(Math.random() * up.length)]] : candidates;
    for (const u of choose) {
      if (p.asked.has(u) && this.#queue(u).fetch.has(p.key)) continue;
      p.asked.add(u);
      this.#queue(u).fetch.set(p.key, { pod: p.podId, hash: p.hash });
      this.#wake(u);
    }
  }

  #sweep() {
    const t = now();
    for (const q of this.queues.values()) {
      for (const [key, f] of q.inflight) {
        if (t - f.at > RESEND_MS) { q.inflight.delete(key); if (this.pending.has(key)) q.fetch.set(key, f.task); }
      }
    }
    for (const p of [...this.pending.values()]) {
      if (t - p.started > MAX_FETCH_MS) { this.#finish(p, offline()); continue; }
      if (p.net) {
        if (!this.online(p.user) && t - p.started > this.offlineGiveUpMs) this.#finish(p, offline());
        continue;
      }
      const waiting = [...p.asked].filter((u) => !p.tried.has(u));
      if (waiting.some((u) => this.online(u))) continue;
      this.#ask(p); // someone else may have come online
      const still = [...p.asked].filter((u) => !p.tried.has(u));
      if (!still.some((u) => this.online(u)) && t - p.started > this.offlineGiveUpMs) this.#finish(p, offline());
    }
  }

  // ---- called by the storage app (see routes.js) ------------------------------------------

  // signal: aborted when the app's connection drops, so it shows as offline soon after.
  async poll(userId, { deviceId, name, freeBytes, wait = POLL_MS, signal }) {
    const { db } = this;
    const dev = db.get('SELECT device_id, name, last_seen FROM storage_devices WHERE user_id = ?', userId);
    if (dev && dev.device_id !== deviceId) {
      if (now() - dev.last_seen < this.onlineMs) {
        throw new HttpError(409, `Your storage app is already running on “${dev.name}”. Each person keeps their pods on one computer. Stop that one first, or wait a couple of minutes if it was just turned off.`);
      }
      // A different folder starts empty: forget what the old one held, so nothing relies on it.
      db.run('DELETE FROM holders WHERE user_id = ?', userId);
    }
    const began = now();
    db.run(`INSERT INTO storage_devices (user_id, device_id, name, last_seen, free_bytes) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET device_id = excluded.device_id, name = excluded.name, last_seen = excluded.last_seen, free_bytes = excluded.free_bytes`,
    userId, deviceId, name, began, freeBytes ?? null);

    const q = this.#queue(userId);
    if (!q.fetch.size && !q.sync.size && !q.net.size && wait > 0) {
      this.#wake(userId); // an older poll from this app (reconnected): let it return empty
      let done;
      await new Promise((resolve) => {
        const t = setTimeout(() => done(), wait);
        done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
        signal?.addEventListener('abort', done);
        this.waiters.set(userId, done);
      });
      if (this.waiters.get(userId) === done) this.waiters.delete(userId);
      if (signal?.aborted) {
        // Gone mid-wait. If it was only a dropped connection, its next poll arrives within seconds.
        this.offline(userId, deviceId, Math.min(10e3, this.onlineMs / 3));
        return { fetch: [], sync: [], net: [] };
      }
      // Unless it said it was stopping while this poll waited.
      db.run('UPDATE storage_devices SET last_seen = ? WHERE user_id = ? AND device_id = ? AND last_seen >= ?', now(), userId, deviceId, began);
    }
    const fetch = [];
    for (const [key, task] of q.fetch) {
      if (fetch.length >= BATCH) break;
      q.fetch.delete(key);
      q.inflight.set(key, { task, at: now() });
      fetch.push(task);
    }
    const sync = [...q.sync];
    q.sync.clear();
    const net = [...q.net];
    q.net.clear();
    return { fetch, sync, net };
  }

  // Count a storage app as offline (after graceMs), e.g. when it says it's stopping.
  offline(userId, deviceId, graceMs = 0) {
    this.db.run('UPDATE storage_devices SET last_seen = MIN(last_seen, ?) WHERE user_id = ? AND device_id = ?', now() - this.onlineMs + graceMs, userId, deviceId);
    if (!graceMs) this.#wake(userId);
    // Pieces it was asked for go to the other founder instead.
    const q = this.queues.get(userId);
    if (q && !graceMs) for (const [key] of [...q.fetch, ...q.inflight]) { const p = this.pending.get(key); if (p) { p.tried.add(userId); this.#ask(p); } }
  }

  // A storage app sent a piece back.
  deliver(userId, podId, hash, data) {
    const key = `${podId}:${hash}`;
    this.#queue(userId).inflight.delete(key);
    const p = this.pending.get(key);
    if (!this.db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND hash = ?', podId, hash)) {
      if (p) this.#finish(p, gone());
      return { ok: true }; // deleted meanwhile: nothing to do
    }
    if (!this.store.restore(podId, hash, data)) {
      // Damaged on that computer. It deletes it and fetches a good copy at its next sync.
      this.missing(userId, podId, hash);
      return { ok: false };
    }
    if (p) this.#finish(p, null, data);
    return { ok: true };
  }

  // A storage app doesn't have a piece it was supposed to hold.
  missing(userId, podId, hash) {
    const key = `${podId}:${hash}`;
    this.db.run('DELETE FROM holders WHERE pod_id = ? AND hash = ? AND user_id = ?', podId, hash, userId);
    const q = this.#queue(userId);
    q.inflight.delete(key);
    q.fetch.delete(key);
    const p = this.pending.get(key);
    if (p) { p.tried.add(userId); this.#ask(p); }
  }

  // Tell the founders' storage apps that a pod has something new.
  notifySync(podId) {
    if (this.db.get('SELECT storage FROM pods WHERE id = ?', podId)?.storage === 'network') return; // see notifyNet
    for (const { user_id: u } of this.db.all("SELECT user_id FROM pod_members WHERE pod_id = ? AND role = 'founder'", podId)) {
      this.#queue(u).sync.add(podId);
      this.#wake(u);
    }
  }

  // Where a pod's pieces are, for the pod page.
  status(podId) {
    const { db } = this;
    const founders = db.all(`SELECT u.id AS userId, u.name, m.allocation, d.name AS device, d.last_seen AS lastSeen, d.free_bytes AS freeBytes, r.synced_at AS syncedAt,
        (SELECT COALESCE(SUM(c.stored_size), 0) FROM holders h JOIN chunks c ON c.pod_id = h.pod_id AND c.hash = h.hash WHERE h.pod_id = m.pod_id AND h.user_id = m.user_id) AS heldBytes,
        (SELECT COALESCE(SUM(c.stored_size), 0) FROM chunks c WHERE c.pod_id = m.pod_id AND c.refs > 0
           AND NOT EXISTS (SELECT 1 FROM holders h WHERE h.pod_id = c.pod_id AND h.hash = c.hash AND h.user_id = m.user_id)) AS behindBytes
      FROM pod_members m JOIN users u ON u.id = m.user_id
      LEFT JOIN storage_devices d ON d.user_id = m.user_id
      LEFT JOIN mirrors r ON r.pod_id = m.pod_id AND r.user_id = m.user_id
      WHERE m.pod_id = ? AND m.role = 'founder' ORDER BY m.joined_at`, podId);
    for (const f of founders) f.online = this.online(f.userId);
    return { founders, relayBytes: this.store.relayBytes(podId), relayLimit: this.store.relay.perPod };
  }
}
