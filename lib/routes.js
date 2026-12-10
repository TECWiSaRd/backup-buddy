import { statfsSync, mkdirSync, rmSync, statSync, createReadStream } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { exportPod } from './mirror.js';
import {
  HttpError, bad, forbidden, notFound, makeCode, normalizeCode, str, int, now, fmtBytes, readBody, validVault,
} from './util.js';
import { SEALED_ID, MAX_SEALED } from './store.js';
import {
  createSession, sessionCookie, destroySession, createApiToken, rateLimit,
} from './auth.js';
import { requirePod, membership, logEvent, podSummary, podCapacity } from './pods.js';

const MB = 1024 * 1024;
const MIN_ALLOCATION = 10 * MB;

export function buildRoutes({ db, store, backups, dataDir, version, accounts, hub, network }) {
  const routes = [];
  const add = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth: opts.auth !== false });
  };

  const diskFree = () => {
    try {
      const s = statfsSync(dataDir);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
      return { free: Number.MAX_SAFE_INTEGER, total: 0 };
    }
  };

  const id = (v) => int(v, 'id', { min: 1 });
  const uniqueCode = (prefix, column) => {
    for (;;) {
      const c = makeCode(prefix);
      if (!db.get(`SELECT 1 FROM pods WHERE ${column} = ?`, c)) return c;
    }
  };
  // Pledges on this server must fit its disk. On the founders' computers, each founder's
  // storage app reports their own free space instead (see the pod page).
  const checkAllocationIncrease = (increase, storage = 'host') => {
    if (increase <= 0 || storage === 'founders') return;
    const { free } = diskFree();
    if (increase > free) throw bad(`This server only has ${fmtBytes(free)} of free disk space.`);
  };

  // ---- accounts --------------------------------------------------------------------------

  add('POST', '/api/auth/register', async (c) => {
    rateLimit(`reg:${c.ip}`, 20);
    const user = await accounts.register(await c.json());
    c.res.setHeader('Set-Cookie', sessionCookie(c.req, createSession(db, user.id)));
    return { user: userInfo(user) };
  }, { auth: false });

  add('POST', '/api/auth/login', async (c) => {
    const b = await c.json();
    rateLimit(`login:${c.ip}`, 20);
    rateLimit(`login:${String(b.email || '').trim().toLowerCase()}`, 10);
    const user = await accounts.login(b);
    c.res.setHeader('Set-Cookie', sessionCookie(c.req, createSession(db, user.id)));
    return { user: userInfo(user) };
  }, { auth: false });

  add('POST', '/api/auth/logout', (c) => {
    destroySession(db, c.req);
    c.res.setHeader('Set-Cookie', sessionCookie(c.req, '', 0));
    return { ok: true };
  }, { auth: false });

  const userInfo = (u) => {
    const row = db.get('SELECT key_id FROM users WHERE id = ?', u.id);
    return { ...u, encryption: row.key_id ? { keyId: row.key_id } : null };
  };

  // Signed-out visitors get { user: null } rather than a 401, so the app can check quietly.
  // A signed-out browser gets a plain null (not an error), but a bad API token is rejected.
  add('GET', '/api/me', (c) => {
    if (!c.user && c.req.headers.authorization) throw new HttpError(401, 'That API token is not valid.');
    return { user: c.user ? userInfo(c.user) : null };
  }, { auth: false });

  // ---- end-to-end encryption vault -------------------------------------------------------
  // The server only ever holds the master key wrapped by the user's passphrase.

  const encryptedCount = (userId) => db.get('SELECT COUNT(*) AS n FROM snapshots WHERE user_id = ? AND encrypted = 1', userId).n;

  add('GET', '/api/vault', async (c) => ({ vault: await accounts.getVault(c.user), encryptedBackups: encryptedCount(c.user.id) }));

  add('PUT', '/api/vault', async (c) => {
    const b = await c.json();
    if (!validVault(b.vault)) throw bad('Invalid encryption vault.');
    // Re-wrapping the same key (new passphrase) is always fine. A different key would make
    // existing encrypted backups unreadable, so only allow it when there are none.
    await accounts.putVault(c.user, b.vault);
    return { user: userInfo(c.user) };
  });

  add('DELETE', '/api/vault', async (c) => {
    if (encryptedCount(c.user.id) > 0) throw bad('Delete your encrypted backups first. Without the key they could never be restored.');
    await accounts.deleteVault(c.user);
    return { user: userInfo(c.user) };
  });

  add('PATCH', '/api/me', async (c) => {
    const b = await c.json();
    const name = str(b.name, 'Name', { min: 1, max: 60 });
    await accounts.rename(c.user, name);
    return { user: userInfo({ ...c.user, name }) };
  });

  add('POST', '/api/me/password', async (c) => {
    const b = await c.json();
    rateLimit(`pw:${c.user.id}`, 10);
    await accounts.changePassword(c.user, b.current, b.next);
    db.run('DELETE FROM sessions WHERE user_id = ?', c.user.id); // sign out everywhere else
    c.res.setHeader('Set-Cookie', sessionCookie(c.req, createSession(db, c.user.id)));
    return { ok: true };
  });

  add('GET', '/api/tokens', (c) => ({
    tokens: db.all('SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC', c.user.id),
  }));

  add('POST', '/api/tokens', async (c) => {
    if (c.via === 'token') throw forbidden('Create API tokens from the web app.');
    const b = await c.json();
    const name = str(b.name, 'Token name', { min: 1, max: 60 });
    if (db.get('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?', c.user.id).n >= 20) throw bad('You can have at most 20 tokens.');
    return createApiToken(db, c.user.id, name);
  });

  add('DELETE', '/api/tokens/:id', (c) => {
    const r = db.run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', id(c.params.id), c.user.id);
    if (!r.changes) throw notFound('Token not found.');
    return { ok: true };
  });

  add('GET', '/api/system', () => ({ version, disk: diskFree(), sharedAccounts: accounts.shared }));

  // ---- pods ------------------------------------------------------------------------------

  add('GET', '/api/pods', (c) => {
    const rows = db.all("SELECT p.*, m.role AS my_role FROM pods p JOIN pod_members m ON m.pod_id = p.id WHERE m.user_id = ? ORDER BY p.created_at", c.user.id);
    const pods = [];
    const requested = [];
    for (const p of rows) {
      if (p.my_role === 'requested') { requested.push({ id: p.id, name: p.name }); continue; }
      pods.push(podSummary(db, p, membership(db, p.id, c.user.id)));
    }
    return { pods, requested };
  });

  add('POST', '/api/pods', async (c) => {
    const b = await c.json();
    const name = str(b.name, 'Pod name', { min: 1, max: 60 });
    const description = str(b.description ?? '', 'Description', { max: 300 });
    const storage = b.storage ?? 'host';
    if (storage === 'network') {
      const { podId, recoveryKey } = network.create(c.user, { ...b, pledge: b.allocation });
      return { ...podDetail(podId, c.user.id), recoveryKey };
    }
    const allocation = int(b.allocation, 'Allocation', { min: MIN_ALLOCATION });
    if (!['host', 'founders'].includes(storage)) throw bad('storage must be "host", "founders" or "network".');
    checkAllocationIncrease(allocation, storage);
    const podId = db.tx(() => {
      const r = db.run('INSERT INTO pods (name, description, buddy_code, storage, require_encryption, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        name, description, uniqueCode('BUDDY', 'buddy_code'), storage, b.requireEncryption ? 1 : 0, c.user.id, now());
      const pid = Number(r.lastInsertRowid);
      db.run("INSERT INTO pod_members (pod_id, user_id, role, allocation, joined_at) VALUES (?, ?, 'founder', ?, ?)", pid, c.user.id, allocation, now());
      logEvent(db, pid, c.user.id, 'created', `created the pod and pledged ${fmtBytes(allocation)}${storage === 'founders' ? ' of their own computer' : ''}.`);
      return pid;
    });
    return podDetail(podId, c.user.id);
  });

  const podDetail = (podId, userId) => {
    const { pod, me } = requirePod(db, podId, userId);
    const founder = me.role === 'founder';
    const members = db.all(`SELECT u.id, u.name, ${founder ? 'u.email,' : ''} m.role, m.allocation, m.used_bytes, m.joined_at,
        (SELECT COUNT(*) FROM snapshots s WHERE s.pod_id = m.pod_id AND s.user_id = m.user_id AND s.status = 'complete') AS backups,
        (SELECT MAX(finished_at) FROM snapshots s WHERE s.pod_id = m.pod_id AND s.user_id = m.user_id AND s.status = 'complete') AS last_backup
      FROM pod_members m JOIN users u ON u.id = m.user_id WHERE m.pod_id = ? ORDER BY m.role = 'founder' DESC, m.joined_at`, podId)
      .filter((m) => founder || m.role !== 'requested')
      .map((m) => (founder || m.id === userId || m.role === 'founder' ? m : { ...m, used_bytes: undefined, backups: undefined, last_backup: undefined }));
    return {
      pod: {
        ...podSummary(db, pod, me),
        createdAt: pod.created_at,
        requireApproval: !!pod.require_approval,
        requireEncryption: !!pod.require_encryption,
        storage: pod.storage,
        buddyCode: founder ? pod.buddy_code : undefined,
        inviteCode: founder || !pod.require_approval ? pod.invite_code : undefined,
      },
      me: { userId, role: me.role, allocation: me.allocation, usedBytes: me.used_bytes, keepLast: me.keep_last },
      members,
      // Everyone can see who else holds a copy of the pod's data.
      mirrors: db.all('SELECT m.user_id AS userId, u.name, m.synced_at AS syncedAt, m.snapshots, m.bytes FROM mirrors m JOIN users u ON u.id = m.user_id WHERE m.pod_id = ? ORDER BY m.synced_at DESC', podId),
      diskFree: founder ? diskFree().free : undefined, // pledges are promises; this is what's really left
      // Pods on the founders' computers: whose computer holds what. Everyone may see it.
      storage: pod.storage === 'founders' ? hub.status(podId) : undefined,
      // Server-network pods: the members' servers, copies, invites and admin requests.
      network: pod.storage === 'network' ? network.status(podId, userId) : undefined,
    };
  };
  const isNetwork = (podId) => db.get('SELECT storage FROM pods WHERE id = ?', podId)?.storage === 'network';
  const notNetwork = (podId) => {
    if (isNetwork(podId)) throw bad('Server-network pods are managed from the Servers card on the pod page.');
  };

  add('GET', '/api/pods/:id', (c) => podDetail(id(c.params.id), c.user.id));

  add('PATCH', '/api/pods/:id', async (c) => {
    const podId = id(c.params.id);
    const { pod } = requirePod(db, podId, c.user.id, { founder: true });
    const b = await c.json();
    if (pod.storage === 'network') {
      // Settings live in the roster every member's server shares.
      network.settings(podId, c.user, { name: b.name, keepDays: b.keepDays, memberLimit: b.memberLimit });
      return podDetail(podId, c.user.id);
    }
    const changes = [];
    if (b.name !== undefined) {
      const name = str(b.name, 'Pod name', { min: 1, max: 60 });
      if (name !== pod.name) { db.run('UPDATE pods SET name = ? WHERE id = ?', name, podId); changes.push(`renamed the pod to “${name}”`); }
    }
    if (b.description !== undefined) {
      db.run('UPDATE pods SET description = ? WHERE id = ?', str(b.description, 'Description', { max: 300 }), podId);
    }
    // The settings form sends every field, so only log what actually changed.
    if (b.memberQuota !== undefined) {
      const q = int(b.memberQuota, 'Member limit', { min: MB, optional: true }) ?? null;
      if (q !== (pod.member_quota ?? null)) {
        db.run('UPDATE pods SET member_quota = ? WHERE id = ?', q, podId);
        changes.push(q ? `set the per-member limit to ${fmtBytes(q)}` : 'removed the per-member limit');
      }
    }
    if (b.requireEncryption !== undefined && !!b.requireEncryption !== !!pod.require_encryption) {
      db.run('UPDATE pods SET require_encryption = ? WHERE id = ?', b.requireEncryption ? 1 : 0, podId);
      changes.push(b.requireEncryption ? 'made end-to-end encryption required for new backups' : 'made end-to-end encryption optional');
    }
    if (b.requireApproval !== undefined && !!b.requireApproval !== !!pod.require_approval) {
      db.run('UPDATE pods SET require_approval = ? WHERE id = ?', b.requireApproval ? 1 : 0, podId);
      changes.push(b.requireApproval ? 'turned on approval for new members' : 'turned off approval for new members');
    }
    // One way: moving a pod back onto this server would mean pulling everything back in.
    if (b.storage !== undefined && b.storage !== pod.storage) {
      if (b.storage !== 'founders') throw bad('A pod kept on the founders’ computers can’t move back onto the server.');
      db.tx(() => {
        db.run("UPDATE pods SET storage = 'founders' WHERE id = ?", podId);
        if (podCapacity(db, podId) < pod.used_bytes) throw bad(`The pod already stores ${fmtBytes(pod.used_bytes)}. On the founders’ computers each pledge must hold all of it, so both pledges need to be at least that big.`);
      });
      changes.push('moved the pod onto the founders’ own computers');
      hub.notifySync(podId);
    }
    if (changes.length) logEvent(db, podId, c.user.id, 'settings', `${changes.join(', ')}.`);
    return podDetail(podId, c.user.id);
  });

  add('PUT', '/api/pods/:id/allocation', async (c) => {
    const podId = id(c.params.id);
    const { pod, me } = requirePod(db, podId, c.user.id, { founder: true });
    const b = await c.json();
    if (pod.storage === 'network') {
      network.setPledge(podId, c.user, b.allocation);
      return podDetail(podId, c.user.id);
    }
    const allocation = int(b.allocation, 'Allocation', { min: MIN_ALLOCATION });
    const capAfter = db.tx(() => {
      db.run('UPDATE pod_members SET allocation = ? WHERE pod_id = ? AND user_id = ?', allocation, podId, c.user.id);
      const cap = podCapacity(db, podId);
      db.run('UPDATE pod_members SET allocation = ? WHERE pod_id = ? AND user_id = ?', me.allocation, podId, c.user.id);
      return cap;
    });
    if (capAfter < pod.used_bytes) throw bad(`The pod already stores ${fmtBytes(pod.used_bytes)}, so its capacity can't go below that.`);
    checkAllocationIncrease(allocation - me.allocation, pod.storage);
    db.run('UPDATE pod_members SET allocation = ? WHERE pod_id = ? AND user_id = ?', allocation, podId, c.user.id);
    logEvent(db, podId, c.user.id, 'allocation', `changed their pledge from ${fmtBytes(me.allocation)} to ${fmtBytes(allocation)}.`);
    return podDetail(podId, c.user.id);
  });

  add('POST', '/api/pods/:id/invite', (c) => {
    const podId = id(c.params.id);
    notNetwork(podId);
    const { pod } = requirePod(db, podId, c.user.id, { founder: true, active: true });
    db.run('UPDATE pods SET invite_code = ? WHERE id = ?', uniqueCode('JOIN', 'invite_code'), pod.id);
    logEvent(db, podId, c.user.id, 'settings', 'generated a new invite code. The old one no longer works.');
    return podDetail(podId, c.user.id);
  });

  add('POST', '/api/pods/:id/buddy-code', (c) => {
    const podId = id(c.params.id);
    notNetwork(podId);
    const { pod } = requirePod(db, podId, c.user.id, { founder: true });
    if (pod.status !== 'pending') throw bad('This pod already has both founders.');
    db.run('UPDATE pods SET buddy_code = ? WHERE id = ?', uniqueCode('BUDDY', 'buddy_code'), podId);
    return podDetail(podId, c.user.id);
  });

  add('DELETE', '/api/pods/:id', async (c) => {
    const podId = id(c.params.id);
    const { pod } = requirePod(db, podId, c.user.id, { founder: true });
    const b = await c.json();
    if (b.confirm !== pod.name) throw bad('Type the pod name exactly to confirm.');
    // A server-network pod: this server leaves it, and the others delete what they kept for it.
    if (pod.storage === 'network') await network.leave(podId, c.user);
    db.tx(() => {
      db.run('DELETE FROM chunks WHERE pod_id = ?', podId);
      db.run('DELETE FROM pods WHERE id = ?', podId);
    });
    store.removePod(podId);
    network.removePod(podId);
    return { ok: true };
  });

  add('POST', '/api/join', async (c) => {
    const b = await c.json();
    rateLimit(`join:${c.user.id}`, 30);
    const code = normalizeCode(b.code);
    if (!code) throw bad('That doesn’t look like a code. Codes look like BUDDY-XXXX-XXXX or JOIN-XXXX-XXXX.');
    if (code.startsWith('BUDDY')) {
      const pod = db.get('SELECT * FROM pods WHERE buddy_code = ?', code);
      if (!pod) throw notFound('No pod is waiting for that buddy code. Check it with your buddy.');
      if (membership(db, pod.id, c.user.id)) throw bad('You are already in this pod — you need a different person as your buddy.');
      const allocation = int(b.allocation, 'Allocation', { min: MIN_ALLOCATION });
      checkAllocationIncrease(allocation, pod.storage);
      db.tx(() => {
        db.run("INSERT INTO pod_members (pod_id, user_id, role, allocation, joined_at) VALUES (?, ?, 'founder', ?, ?)", pod.id, c.user.id, allocation, now());
        db.run("UPDATE pods SET status = 'active', buddy_code = NULL, invite_code = ? WHERE id = ?", uniqueCode('JOIN', 'invite_code'), pod.id);
        logEvent(db, pod.id, c.user.id, 'buddy', `joined as the second founder and pledged ${fmtBytes(allocation)}${pod.storage === 'founders' ? ' of their own computer' : ''}. The pod is live!`);
      });
      hub.notifySync(pod.id);
      return { podId: pod.id, role: 'founder', storage: pod.storage };
    }
    const pod = db.get('SELECT * FROM pods WHERE invite_code = ?', code);
    if (!pod) throw notFound('That invite code isn’t valid. It may have been replaced — ask a founder for the current one.');
    const existing = membership(db, pod.id, c.user.id);
    if (existing) {
      if (existing.role === 'requested') return { podId: pod.id, role: 'requested' };
      throw bad('You are already a member of this pod.');
    }
    const role = pod.require_approval ? 'requested' : 'member';
    db.run('INSERT INTO pod_members (pod_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)', pod.id, c.user.id, role, now());
    logEvent(db, pod.id, c.user.id, role === 'member' ? 'joined' : 'request', role === 'member' ? 'joined the pod.' : 'asked to join the pod.');
    return { podId: pod.id, role };
  });

  add('POST', '/api/pods/:id/members/:uid/approve', (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id, { founder: true });
    const uid = id(c.params.uid);
    const r = db.run("UPDATE pod_members SET role = 'member', joined_at = ? WHERE pod_id = ? AND user_id = ? AND role = 'requested'", now(), podId, uid);
    if (!r.changes) throw notFound('No pending request from this person.');
    const u = db.get('SELECT name FROM users WHERE id = ?', uid);
    logEvent(db, podId, c.user.id, 'approved', `approved ${u.name}'s request to join.`);
    return podDetail(podId, c.user.id);
  });

  add('DELETE', '/api/pods/:id/members/:uid', (c) => {
    const podId = id(c.params.id);
    const uid = id(c.params.uid);
    const pod = db.get('SELECT * FROM pods WHERE id = ?', podId);
    if (!pod) throw notFound('Pod not found.');
    const me = membership(db, podId, c.user.id);
    const target = membership(db, podId, uid);
    if (!me || !target) throw notFound('Member not found.');
    const self = uid === c.user.id;
    if (!self && me.role !== 'founder') throw forbidden('Only founders can remove members.');
    if (target.role === 'founder') throw forbidden(self ? 'Founders can’t leave their own pod. You can delete the pod instead.' : 'Founders can’t remove each other.');
    const u = db.get('SELECT name FROM users WHERE id = ?', uid);
    backups.removeMemberData(podId, uid);
    db.run('DELETE FROM pod_members WHERE pod_id = ? AND user_id = ?', podId, uid);
    const msg = target.role === 'requested' ? `declined ${u.name}'s request to join.` : self ? 'left the pod.' : `removed ${u.name} from the pod.`;
    logEvent(db, podId, c.user.id, self ? 'left' : 'removed', msg);
    return { ok: true };
  });

  add('PATCH', '/api/pods/:id/me', async (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    const b = await c.json();
    const keep = int(b.keepLast, 'Backups to keep', { min: 1, max: 1000, optional: true });
    db.run('UPDATE pod_members SET keep_last = ? WHERE pod_id = ? AND user_id = ?', keep, podId, c.user.id);
    return podDetail(podId, c.user.id);
  });

  add('GET', '/api/pods/:id/events', (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    const before = c.query.get('before') ? id(c.query.get('before')) : Number.MAX_SAFE_INTEGER;
    return {
      events: db.all('SELECT e.id, e.type, e.detail, e.created_at, u.name AS user_name FROM events e LEFT JOIN users u ON u.id = e.user_id WHERE e.pod_id = ? AND e.id < ? ORDER BY e.id DESC LIMIT 50', podId, before),
    };
  });

  add('GET', '/api/pods/:id/messages', (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    const rows = db.all('SELECT m.id, m.body, m.created_at, m.user_id, u.name AS user_name FROM messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.pod_id = ? ORDER BY m.id DESC LIMIT 100', podId);
    return { messages: rows.reverse() };
  });

  add('POST', '/api/pods/:id/messages', async (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    rateLimit(`msg:${c.user.id}`, 60, 60e3);
    const b = await c.json();
    const body = str(b.body, 'Message', { min: 1, max: 1000 });
    const r = db.run('INSERT INTO messages (pod_id, user_id, body, created_at) VALUES (?, ?, ?, ?)', podId, c.user.id, body, now());
    return { id: Number(r.lastInsertRowid) };
  });

  add('DELETE', '/api/messages/:id', (c) => {
    const m = db.get('SELECT * FROM messages WHERE id = ?', id(c.params.id));
    if (!m) throw notFound('Message not found.');
    const { me } = requirePod(db, m.pod_id, c.user.id);
    if (m.user_id !== c.user.id && me.role !== 'founder') throw forbidden('You can only delete your own messages.');
    db.run('DELETE FROM messages WHERE id = ?', m.id);
    return { ok: true };
  });

  // ---- backups ---------------------------------------------------------------------------

  add('GET', '/api/pods/:id/snapshots', (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    return {
      snapshots: db.all("SELECT * FROM snapshots WHERE pod_id = ? AND user_id = ? AND status = 'complete' ORDER BY finished_at DESC", podId, c.user.id),
      names: db.all("SELECT DISTINCT name FROM snapshots WHERE pod_id = ? AND user_id = ? AND status = 'complete' ORDER BY name", podId, c.user.id).map((r) => r.name),
    };
  });

  add('POST', '/api/pods/:id/snapshots', async (c) => {
    const podId = id(c.params.id);
    const { pod } = requirePod(db, podId, c.user.id, { active: true });
    const b = await c.json();
    const name = str(b.name, 'Backup name', { min: 1, max: 100 });
    const note = str(b.note ?? '', 'Note', { max: 500 });
    const encrypted = !!b.encrypted;
    if (pod.require_encryption && !encrypted) throw bad('This pod only accepts end-to-end encrypted backups. Turn on encryption for this backup.');
    if (encrypted && !db.get('SELECT key_id FROM users WHERE id = ?', c.user.id).key_id) throw bad('Set up encryption in Settings before making an encrypted backup.');
    return { snapshot: backups.create(podId, c.user.id, name, note, c.via === 'token' ? 'cli' : 'web', encrypted) };
  });

  // ---- encrypted uploads: sealed chunks + file commits ------------------------------------

  add('POST', '/api/snapshots/:id/chunks/has', async (c) => {
    const snap = backups.getUploading(id(c.params.id), c.user.id, { encrypted: true });
    const b = await c.json();
    if (!Array.isArray(b.ids) || b.ids.length > 5000 || b.ids.some((x) => typeof x !== 'string' || !SEALED_ID.test(x))) throw bad('ids must be a list of sealed chunk ids.');
    return { missing: store.missing(snap.pod_id, b.ids) };
  });

  add('PUT', '/api/snapshots/:id/chunks/:cid', async (c) => {
    const snap = backups.getUploading(id(c.params.id), c.user.id, { encrypted: true });
    const cid = c.params.cid;
    if (!SEALED_ID.test(cid)) throw bad('Invalid chunk id.');
    store.admit(snap.pod_id);
    const blob = await readBody(c.req, MAX_SEALED);
    if (blob.length < 29) throw bad('Sealed chunk is too small.');
    const stored = store.putSealed(snap.pod_id, c.user.id, cid, blob, c.req.headers['x-plain-size']);
    if (stored) db.run('UPDATE snapshots SET new_bytes = new_bytes + ? WHERE id = ?', stored, snap.id);
    return { stored };
  });

  add('POST', '/api/snapshots/:id/efiles', async (c) => {
    const snap = backups.getUploading(id(c.params.id), c.user.id, { encrypted: true });
    const b = await c.json();
    const r = backups.commitSealed(snap, b.files);
    if (r.missing) throw new HttpError(409, 'Some pieces were not uploaded yet.', { missing: r.missing });
    return r;
  });

  add('GET', '/api/files/:id/chunks', (c) => {
    const { file, snap } = backups.getFile(id(c.params.id), c.user.id);
    if (!snap.encrypted) throw bad('This file is not encrypted; download it directly.');
    const chunks = backups.sealedChunks(file.id);
    store.prefetch(snap.pod_id, chunks); // the device asks for them next
    return { chunks };
  });

  add('GET', '/api/snapshots/:id/chunks/:cid', async (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    const cid = c.params.cid;
    if (!SEALED_ID.test(cid)) throw bad('Invalid chunk id.');
    if (!db.get('SELECT 1 FROM file_chunks fc JOIN files f ON f.id = fc.file_id WHERE f.snapshot_id = ? AND fc.hash = ? LIMIT 1', snap.id, cid)) throw notFound('That piece is not part of this backup.');
    const data = await store.readRaw(snap.pod_id, cid);
    c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=31536000, immutable' });
    c.res.end(data);
  });

  add('POST', '/api/snapshots/:id/verify-report', async (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    if (!snap.encrypted) throw bad('Only encrypted backups are verified on your device.');
    const b = await c.json();
    backups.recordVerification(snap, !!b.ok, int(b.errorCount ?? 0, 'errorCount', { max: 1e9 }));
    return { snapshot: db.get('SELECT * FROM snapshots WHERE id = ?', snap.id) };
  });

  add('POST', '/api/snapshots/:id/reuse', async (c) => {
    const snap = backups.getUploading(id(c.params.id), c.user.id);  // works for both kinds
    const b = await c.json();
    return { reused: backups.reuse(snap, b.files) };
  });

  add('PUT', '/api/snapshots/:id/files', async (c) => {
    const snap = backups.getUploading(id(c.params.id), c.user.id, { encrypted: false });
    store.admit(snap.pod_id);
    const mtime = int(c.query.get('mtime') ?? now(), 'mtime', { min: 0 });
    return { file: await backups.uploadFile(snap, c.query.get('path'), mtime, c.req) };
  }, { rawBody: true });

  add('POST', '/api/snapshots/:id/finish', (c) => {
    const snap = backups.getUploading(id(c.params.id), c.user.id);
    const r = backups.finish(snap);
    hub.notifySync(snap.pod_id); // the founders' storage apps copy it now
    network.changed(snap.pod_id); // other members' servers copy it now
    return r;
  });

  add('GET', '/api/snapshots/:id', (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    return { snapshot: snap, files: backups.files(snap.id) };
  });

  add('PATCH', '/api/snapshots/:id', async (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    const b = await c.json();
    if (b.name !== undefined) db.run('UPDATE snapshots SET name = ? WHERE id = ?', str(b.name, 'Backup name', { min: 1, max: 100 }), snap.id);
    if (b.note !== undefined) db.run('UPDATE snapshots SET note = ? WHERE id = ?', str(b.note, 'Note', { max: 500 }), snap.id);
    if (b.pinned !== undefined) db.run('UPDATE snapshots SET pinned = ? WHERE id = ?', b.pinned ? 1 : 0, snap.id);
    network.changed(snap.pod_id);
    return { snapshot: db.get('SELECT * FROM snapshots WHERE id = ?', snap.id) };
  });

  add('DELETE', '/api/snapshots/:id', (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    if (snap.pinned) throw bad('This backup is pinned. Unpin it before deleting.');
    const before = db.get('SELECT used_bytes FROM pods WHERE id = ?', snap.pod_id).used_bytes;
    backups.delete(snap.id);
    const freed = before - db.get('SELECT used_bytes FROM pods WHERE id = ?', snap.pod_id).used_bytes;
    if (snap.status === 'complete') logEvent(db, snap.pod_id, c.user.id, 'deleted', `deleted the backup “${snap.name}” and freed ${fmtBytes(freed)}.`);
    network.changed(snap.pod_id);
    return { ok: true, freed };
  });

  add('POST', '/api/snapshots/:id/verify', async (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    if (snap.status !== 'complete') throw bad('Only finished backups can be checked.');
    return backups.verify(snap);
  });

  add('GET', '/api/snapshots/:a/compare/:b', (c) => {
    const a = backups.getOwned(id(c.params.a), c.user.id);
    const b = backups.getOwned(id(c.params.b), c.user.id);
    return backups.compare(a, b);
  });

  add('GET', '/api/pods/:id/history', (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    return { versions: backups.history(podId, c.user.id, c.query.get('path')) };
  });

  add('GET', '/api/files/:id/download', async (c) => {
    const { file, snap } = backups.getFile(id(c.params.id), c.user.id);
    if (snap.encrypted) throw bad('This file is end-to-end encrypted. It can only be decrypted on your device: use the web app or the CLI.');
    await backups.ensureLocal(snap.pod_id, file.id);
    const name = file.path.split('/').pop();
    c.res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': file.size,
      'Content-Disposition': disposition(name),
      'Last-Modified': new Date(file.mtime).toUTCString(),
    });
    const write = writer(c.res);
    for await (const chunk of backups.readFile(snap.pod_id, file.id)) await write(chunk);
    c.res.end();
  });

  add('GET', '/api/snapshots/:id/zip', async (c) => {
    const snap = backups.getOwned(id(c.params.id), c.user.id);
    if (snap.status !== 'complete') throw bad('This backup is not finished.');
    if (snap.encrypted) throw bad('This backup is end-to-end encrypted. It can only be decrypted on your device: use the web app or the CLI.');
    const prefix = (c.query.get('prefix') || '').replace(/^\/+|\/+$/g, '');
    let files = db.all('SELECT * FROM files WHERE snapshot_id = ? ORDER BY path', snap.id);
    if (prefix) files = files.filter((f) => f.path === prefix || f.path.startsWith(prefix + '/'));
    if (!files.length) throw notFound('No files in that folder.');
    const base = (prefix ? prefix.split('/').pop() : snap.name).replace(/[\\/:*?"<>|]+/g, '-');
    const strip = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : '';
    await backups.ensureLocal(snap.pod_id, files[0].id); // fails now, cleanly, if the founders are offline
    c.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': disposition(`${base}.zip`) });
    const { ZipWriter } = await import('./zip.js');
    const zip = new ZipWriter(writer(c.res));
    for (const f of files) {
      await zip.addFile(f.path.slice(strip.length), f.size, f.crc32, f.mtime, backups.readFile(snap.pod_id, f.id));
    }
    await zip.finish();
    c.res.end();
  });

  // ---- server-network pods (see network.js) ------------------------------------------------

  const netPod = (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id);
    if (!isNetwork(podId)) throw bad('This isn’t a server-network pod.');
    return podId;
  };

  add('GET', '/api/network', () => ({ address: network.address(), invites: !!network.directory }));

  // This server's address, as other members' servers reach it.
  add('PUT', '/api/network/address', async (c) => {
    const address = network.setAddress((await c.json()).address);
    network.tickAll(); // tell the other members
    return { address };
  });

  add('POST', '/api/network/join', async (c) => {
    rateLimit(`netjoin:${c.user.id}`, 20);
    const r = await network.join(c.user, await c.json());
    return { ...podDetail(r.podId, c.user.id), recoveryKey: r.recoveryKey };
  });

  add('POST', '/api/network/recover', async (c) => {
    rateLimit(`netrecover:${c.user.id}`, 20);
    const r = await network.recover(c.user, await c.json());
    return { ...podDetail(r.podId, c.user.id), recovered: r.backups };
  });

  add('POST', '/api/pods/:id/network/invites', async (c) => network.invite(netPod(c), c.user));
  add('DELETE', '/api/pods/:id/network/invites/:iid', async (c) => network.cancelInvite(netPod(c), c.user, c.params.iid));

  add('DELETE', '/api/pods/:id/network/members/:mid', (c) => {
    const podId = netPod(c);
    network.removeMember(podId, c.user, c.params.mid);
    return podDetail(podId, c.user.id);
  });

  add('PUT', '/api/pods/:id/network/members/:mid/admin', async (c) => {
    const podId = netPod(c);
    network.makeAdmin(podId, c.user, c.params.mid, (await c.json()).admin !== false);
    return podDetail(podId, c.user.id);
  });

  add('POST', '/api/pods/:id/network/admin-requests', (c) => {
    const podId = netPod(c);
    network.requestAdmin(podId, c.user);
    return podDetail(podId, c.user.id);
  });

  add('POST', '/api/pods/:id/network/admin-requests/:rid', async (c) => {
    const podId = netPod(c);
    network.answerRequest(podId, c.user, c.params.rid, !!(await c.json()).approve);
    return podDetail(podId, c.user.id);
  });

  add('PUT', '/api/pods/:id/network/location', async (c) => {
    const podId = netPod(c);
    network.setLocation(podId, c.user, (await c.json()).location);
    return podDetail(podId, c.user.id);
  });

  add('GET', '/api/pods/:id/network/recovery-key', (c) => {
    if (c.via === 'token') throw forbidden('Show the recovery key from the web app.');
    return { recoveryKey: network.recoveryKey(netPod(c), c.user) };
  });

  add('POST', '/api/pods/:id/network/recovery-key/saved', (c) => {
    const podId = netPod(c);
    network.markKeyShown(podId, c.user);
    return podDetail(podId, c.user.id);
  });

  // The storage app, for pledges kept on a storage server.
  const netStorage = (c) => {
    const podId = id(c.params.id);
    const np = network.net(podId);
    if (!np || np.user_id !== c.user.id) throw notFound('Pod not found.');
    return podId;
  };
  const netItems = (b) => {
    if (!Array.isArray(b.items) || b.items.length > 5000 || b.items.some((x) => !x || !/^[0-9a-f]{32}$/.test(x.owner) || !SEALED_ID.test(x.hash))) throw bad('items must be at most 5000 { owner, hash } pairs.');
    return b.items;
  };
  add('GET', '/api/storage/net', (c) => ({
    pods: db.all("SELECT n.pod_id AS id, p.name, n.net_id AS netId, n.location FROM net_pods n JOIN pods p ON p.id = n.pod_id WHERE n.user_id = ? AND n.state = 'active'", c.user.id),
  }));
  add('GET', '/api/storage/net/:id/pending', (c) => ({ pieces: network.storagePending(netStorage(c), c.query.get('after') || '') }));
  add('GET', '/api/storage/net/:id/pieces/:owner/:hash', async (c) => {
    const data = await network.storagePiece(netStorage(c), c.params.owner, c.params.hash);
    c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    c.res.end(data);
  });
  add('PUT', '/api/storage/net/:id/pieces/:owner/:hash', async (c) => {
    const podId = netStorage(c);
    const data = await readBody(c.req, MAX_SEALED);
    return hub.deliverNet(c.user.id, podId, c.params.owner, c.params.hash, data.length ? data : null);
  }, { rawBody: true });
  add('POST', '/api/storage/net/:id/have', async (c) => ({ confirmed: network.storageHave(netStorage(c), netItems(await c.json())) }));
  add('POST', '/api/storage/net/:id/keep', async (c) => ({ keep: network.storageKeep(netStorage(c), netItems(await c.json())) }));

  // ---- second copy on a founder's computer (see "mirror" in cli.js) -------------------------

  const exportDir = join(dataDir, 'export-tmp');
  rmSync(exportDir, { recursive: true, force: true }); // left over if the server was killed

  const founderOf = (c) => {
    const podId = id(c.params.id);
    requirePod(db, podId, c.user.id, { founder: true, active: true });
    return podId;
  };

  add('GET', '/api/pods/:id/mirror/database', async (c) => {
    const podId = founderOf(c);
    mkdirSync(exportDir, { recursive: true });
    const file = join(exportDir, `${randomUUID()}.db`);
    try {
      exportPod(db, podId, file);
      c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': statSync(file).size, 'Cache-Control': 'no-store' });
      await pipeline(createReadStream(file), c.res);
    } finally {
      rmSync(file, { force: true });
    }
  });

  // A piece exactly as stored (compressed or sealed).
  // Not on this server any more? Then it comes from the other founder's computer.
  add('GET', '/api/pods/:id/mirror/pieces/:hash', async (c) => {
    const podId = founderOf(c);
    const row = db.get('SELECT hash FROM chunks WHERE pod_id = ? AND hash = ?', podId, c.params.hash);
    if (!row) throw notFound('No such piece.');
    const data = await store.readRaw(podId, row.hash, { exclude: c.user.id });
    c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    c.res.end(data);
  });

  add('PUT', '/api/pods/:id/mirror', async (c) => {
    const podId = founderOf(c);
    const b = await c.json();
    const snapshots = int(b.snapshots, 'snapshots');
    const bytes = int(b.bytes, 'bytes');
    if (!db.get('SELECT 1 FROM mirrors WHERE pod_id = ? AND user_id = ?', podId, c.user.id)) {
      logEvent(db, podId, c.user.id, 'mirror', 'started keeping a second copy of the pod on their own computer.');
    }
    db.run('INSERT OR REPLACE INTO mirrors (pod_id, user_id, synced_at, snapshots, bytes) VALUES (?, ?, ?, ?, ?)', podId, c.user.id, now(), snapshots, bytes);
    return { ok: true };
  });

  // ---- storage apps on the founders' computers (see storage.js and "storage" in cli.js) ----

  add('GET', '/api/storage/poll', async (c) => {
    const deviceId = str(c.query.get('device') ?? '', 'device', { min: 8, max: 64 });
    const name = str(c.query.get('name') || 'a computer', 'name', { max: 60 });
    const free = c.query.get('free');
    const wait = Math.min(30e3, int(c.query.get('wait') ?? 25e3, 'wait', { min: 0 }));
    const gone = new AbortController();
    c.res.once('close', () => { if (!c.res.writableFinished) gone.abort(); });
    return hub.poll(c.user.id, { deviceId, name, freeBytes: free == null ? null : int(free, 'free'), wait, signal: gone.signal });
  });

  // The storage app is stopping: send restores to the other founder straight away.
  add('POST', '/api/storage/offline', async (c) => {
    const b = await c.json();
    hub.offline(c.user.id, str(b.device ?? '', 'device', { min: 8, max: 64 }));
    return { ok: true };
  });

  // A piece sent back for a restore, or for the other founder's computer.
  add('PUT', '/api/storage/pods/:id/pieces/:hash', async (c) => {
    const podId = founderOf(c);
    if (!/^e?[0-9a-f]{64}$/.test(c.params.hash)) throw bad('Invalid piece name.');
    const data = await readBody(c.req, MAX_SEALED);
    return hub.deliver(c.user.id, podId, c.params.hash, data);
  }, { rawBody: true });

  const hashList = (b) => {
    if (!Array.isArray(b.hashes) || b.hashes.length > 5000 || b.hashes.some((h) => typeof h !== 'string' || !/^e?[0-9a-f]{64}$/.test(h))) {
      throw bad('hashes must be a list of at most 5000 piece names.');
    }
    return b.hashes;
  };

  add('POST', '/api/storage/pods/:id/missing', async (c) => {
    const podId = founderOf(c);
    for (const h of hashList(await c.json())) hub.missing(c.user.id, podId, h);
    return { ok: true };
  });

  // Pieces in use that the caller's computer hasn't confirmed yet, in name order.
  add('GET', '/api/pods/:id/storage/unconfirmed', (c) => {
    const podId = founderOf(c);
    const after = c.query.get('after') || '';
    const limit = Math.min(5000, int(c.query.get('limit') ?? 5000, 'limit', { min: 1 }));
    return {
      pieces: db.all(`SELECT c.hash, c.stored_size FROM chunks c WHERE c.pod_id = ? AND c.refs > 0 AND c.hash > ?
        AND NOT EXISTS (SELECT 1 FROM holders h WHERE h.pod_id = c.pod_id AND h.hash = c.hash AND h.user_id = ?) ORDER BY c.hash LIMIT ?`, podId, after, c.user.id, limit),
    };
  });

  // "My computer holds these." Pieces both founders hold leave this server.
  add('POST', '/api/pods/:id/storage/have', async (c) => {
    const podId = founderOf(c);
    const hashes = hashList(await c.json());
    let confirmed = 0;
    db.tx(() => {
      for (const h of hashes) {
        if (!db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND hash = ?', podId, h)) continue;
        confirmed += db.run('INSERT OR IGNORE INTO holders (pod_id, hash, user_id) VALUES (?, ?, ?)', podId, h, c.user.id).changes;
      }
    });
    return { confirmed, removedFromServer: store.evict(podId) };
  });

  // Before a storage app deletes pieces: which of these does the pod still use? Those stay.
  add('POST', '/api/pods/:id/storage/keep', async (c) => {
    const podId = founderOf(c);
    return { keep: hashList(await c.json()).filter((h) => db.get('SELECT 1 FROM chunks WHERE pod_id = ? AND hash = ?', podId, h)) };
  });

  // Stop listing your copy (it doesn't delete anything from your computer).
  add('DELETE', '/api/pods/:id/mirror', (c) => {
    const podId = founderOf(c);
    if (db.run('DELETE FROM mirrors WHERE pod_id = ? AND user_id = ?', podId, c.user.id).changes) {
      logEvent(db, podId, c.user.id, 'mirror', 'stopped keeping a second copy of the pod.');
    }
    return { ok: true };
  });

  return routes;
}

function disposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// Returns write(buf) → Promise that honours backpressure and rejects if the client goes away.
function writer(res) {
  return async (buf) => {
    if (res.destroyed) throw new Error('client disconnected');
    if (!res.write(buf)) {
      await Promise.race([once(res, 'drain'), once(res, 'close').then(() => { throw new Error('client disconnected'); })]);
    }
  };
}
