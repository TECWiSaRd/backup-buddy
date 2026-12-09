import { forbidden, notFound, now } from './util.js';

export function membership(db, podId, userId) {
  return db.get('SELECT * FROM pod_members WHERE pod_id = ? AND user_id = ?', podId, userId);
}

// Loads a pod and checks the caller's access. Returns { pod, me }.
export function requirePod(db, podId, userId, { founder = false, active = false } = {}) {
  const pod = db.get('SELECT * FROM pods WHERE id = ?', podId);
  if (!pod) throw notFound('Pod not found.');
  const me = membership(db, podId, userId);
  if (!me || me.role === 'requested') throw forbidden('You are not a member of this pod.');
  if (founder && me.role !== 'founder') throw forbidden('Only the two founders can do this.');
  if (active && pod.status !== 'active') throw forbidden('This pod is waiting for its second founder. Backups start once your buddy joins.');
  return { pod, me };
}

export function logEvent(db, podId, userId, type, detail = '') {
  db.run('INSERT INTO events (pod_id, user_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)', podId, userId, type, String(detail).slice(0, 500), now());
}

export function podStats(db, podId) {
  const capacity = db.get("SELECT COALESCE(SUM(allocation), 0) AS c FROM pod_members WHERE pod_id = ? AND role = 'founder'", podId).c;
  const used = db.get('SELECT used_bytes FROM pods WHERE id = ?', podId).used_bytes;
  const ch = db.get('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS raw, COALESCE(SUM(stored_size), 0) AS stored FROM chunks WHERE pod_id = ?', podId);
  const sn = db.get("SELECT COUNT(*) AS n, COALESCE(SUM(logical_bytes), 0) AS logical, COALESCE(SUM(file_count), 0) AS files FROM snapshots WHERE pod_id = ? AND status = 'complete'", podId);
  const members = db.get("SELECT COUNT(*) AS n FROM pod_members WHERE pod_id = ? AND role != 'requested'", podId).n;
  const logical = Math.max(sn.logical, ch.raw);
  return {
    capacity,
    used,
    free: Math.max(0, capacity - used),
    members,
    snapshots: sn.n,
    files: sn.files,
    chunks: ch.n,
    logicalBytes: logical,     // what the backups would take as plain copies
    uniqueBytes: ch.raw,       // after deduplication
    storedBytes: ch.stored,    // after deduplication + compression
    dedupSaved: Math.max(0, logical - ch.raw),
    compressionSaved: Math.max(0, ch.raw - ch.stored),
  };
}

export function podSummary(db, pod, me) {
  const stats = podStats(db, pod.id);
  const founders = db.all("SELECT u.id, u.name FROM pod_members m JOIN users u ON u.id = m.user_id WHERE m.pod_id = ? AND m.role = 'founder' ORDER BY m.joined_at", pod.id);
  const last = db.get("SELECT MAX(finished_at) AS t FROM snapshots WHERE pod_id = ? AND user_id = ? AND status = 'complete'", pod.id, me.user_id).t;
  return {
    id: pod.id,
    name: pod.name,
    description: pod.description,
    status: pod.status,
    role: me.role,
    founders,
    myUsed: me.used_bytes,
    myLastBackup: last,
    memberQuota: pod.member_quota,
    stats,
  };
}

// Recompute every member's charged bytes from the chunks they own.
export function recountUsage(db, podId) {
  db.run('UPDATE pod_members SET used_bytes = (SELECT COALESCE(SUM(stored_size), 0) FROM chunks WHERE chunks.pod_id = pod_members.pod_id AND chunks.owner_id = pod_members.user_id) WHERE pod_id = ?', podId);
  db.run('UPDATE pods SET used_bytes = (SELECT COALESCE(SUM(stored_size), 0) FROM chunks WHERE pod_id = pods.id) WHERE id = ?', podId);
}
