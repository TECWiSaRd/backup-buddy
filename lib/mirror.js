// Export of one pod's records, for a founder who keeps a second copy on their own computer.
// The result is an ordinary Backup Buddy database, so the copy can be served as it is.
// Left out on purpose: password hashes, sessions and API tokens.

import { openDb } from './db.js';

const NO_PASSWORD = '!'; // never matches; "recover" issues temporary passwords

// Unfinished uploads are not part of the copy.
const SNAPSHOTS = "SELECT id FROM main.snapshots WHERE pod_id = $pod AND status = 'complete'";
const FILES = `SELECT id FROM main.files WHERE snapshot_id IN (${SNAPSHOTS})`;

const TABLES = [
  ['users', `id IN (SELECT user_id FROM main.pod_members WHERE pod_id = $pod
      UNION SELECT created_by FROM main.pods WHERE id = $pod
      UNION SELECT user_id FROM main.events WHERE pod_id = $pod
      UNION SELECT user_id FROM main.messages WHERE pod_id = $pod)`],
  ['pods', 'id = $pod'],
  ['pod_members', 'pod_id = $pod'],
  ['snapshots', `id IN (${SNAPSHOTS})`],
  ['files', `id IN (${FILES})`],
  ['file_chunks', `file_id IN (${FILES})`],
  ['chunks', `pod_id = $pod AND hash IN (SELECT hash FROM main.file_chunks WHERE file_id IN (${FILES}))`],
  ['events', 'pod_id = $pod'],
  ['messages', 'pod_id = $pod'],
];

export function exportPod(db, podId, file) {
  const empty = openDb(file);
  empty.exec('PRAGMA journal_mode = DELETE'); // one self-contained file
  empty.close();

  db.prepare('ATTACH DATABASE ? AS export').run(file);
  try {
    db.tx(() => {
      for (const [table, where] of TABLES) {
        // Name the columns: upgraded databases don't have them in the same order as new ones.
        const cols = db.prepare(`PRAGMA main.table_info(${table})`).all().map((c) => c.name);
        const select = cols.map((c) => (table === 'users' && c === 'pw_hash' ? `'${NO_PASSWORD}'` : c));
        db.prepare(`INSERT INTO export.${table} (${cols}) SELECT ${select} FROM main.${table} WHERE ${where}`).run({ pod: podId });
      }
      // Counts must describe the copy, not the original with its unfinished uploads.
      db.exec(`
        UPDATE export.chunks SET refs = (SELECT COUNT(*) FROM export.file_chunks f WHERE f.hash = export.chunks.hash);
        UPDATE export.pods SET used_bytes = (SELECT COALESCE(SUM(stored_size), 0) FROM export.chunks);
        UPDATE export.pod_members SET used_bytes = (SELECT COALESCE(SUM(stored_size), 0) FROM export.chunks c WHERE c.owner_id = export.pod_members.user_id);
      `);
    });
  } finally {
    db.exec('DETACH DATABASE export');
  }
}
