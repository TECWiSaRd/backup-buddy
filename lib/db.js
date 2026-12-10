import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  vault TEXT,                                       -- E2E: master key wrapped by the user's passphrase (JSON)
  key_id TEXT,                                      -- public fingerprint of that master key
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS pods (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',          -- pending (1 founder) | active (2 founders)
  buddy_code TEXT UNIQUE,                           -- single use, for the second founder
  invite_code TEXT UNIQUE,                          -- for members, once active
  require_approval INTEGER NOT NULL DEFAULT 0,
  require_encryption INTEGER NOT NULL DEFAULT 0,    -- only end-to-end encrypted backups allowed
  member_quota INTEGER,                             -- per-member byte limit, NULL = none
  used_bytes INTEGER NOT NULL DEFAULT 0,            -- physical bytes on disk
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pod_members (
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                               -- founder | member | requested
  allocation INTEGER NOT NULL DEFAULT 0,            -- bytes pledged (founders)
  used_bytes INTEGER NOT NULL DEFAULT 0,            -- physical bytes charged to this member
  keep_last INTEGER,                                -- retention: keep N newest per backup name
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (pod_id, user_id)
);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY,
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'uploading',         -- uploading | complete
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'web',               -- web | cli
  encrypted INTEGER NOT NULL DEFAULT 0,             -- end-to-end encrypted on the client
  file_count INTEGER NOT NULL DEFAULT 0,
  logical_bytes INTEGER NOT NULL DEFAULT 0,         -- original size of all files
  new_bytes INTEGER NOT NULL DEFAULT 0,             -- physical bytes this backup added
  reused_files INTEGER NOT NULL DEFAULT 0,          -- unchanged files linked from earlier backups
  verified_at INTEGER,
  verify_ok INTEGER,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS snapshots_pod_user ON snapshots(pod_id, user_id, status);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  crc32 INTEGER NOT NULL,                           -- plaintext CRC (plain) or chunk-list fingerprint (encrypted)
  name_enc TEXT,                                    -- encrypted files: path sealed with the owner's key; path holds 'e:'+HMAC
  UNIQUE (snapshot_id, path)
);
CREATE INDEX IF NOT EXISTS files_path ON files(path);

CREATE TABLE IF NOT EXISTS file_chunks (
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (file_id, seq)
);
CREATE INDEX IF NOT EXISTS file_chunks_hash ON file_chunks(hash);

CREATE TABLE IF NOT EXISTS chunks (
  pod_id INTEGER NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,                            -- original bytes
  stored_size INTEGER NOT NULL,                     -- bytes on disk after compression
  codec TEXT NOT NULL,                              -- zstd | raw | enc (sealed by the client)
  refs INTEGER NOT NULL,                            -- number of file_chunks rows using it
  owner_id INTEGER NOT NULL,                        -- member charged for it
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pod_id, hash)
);

-- Founders who keep a second copy of the pod on their own computer, as last reported.
CREATE TABLE IF NOT EXISTS mirrors (
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  synced_at INTEGER NOT NULL,
  snapshots INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (pod_id, user_id)
);

-- Founders' computers that hold a pod's pieces ("stored on founders' computers" pods).
CREATE TABLE IF NOT EXISTS holders (
  pod_id INTEGER NOT NULL,
  hash TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (pod_id, hash, user_id)
);
CREATE INDEX IF NOT EXISTS holders_user ON holders(pod_id, user_id);

-- Each person's storage app (one computer per person).
CREATE TABLE IF NOT EXISTS storage_devices (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  last_seen INTEGER NOT NULL,
  free_bytes INTEGER
);

-- Settings of this server itself (its address for other servers, ...).
CREATE TABLE IF NOT EXISTS server_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Server-network pods (see lib/network.js): this server's membership in each.
CREATE TABLE IF NOT EXISTS net_pods (
  pod_id INTEGER PRIMARY KEY REFERENCES pods(id) ON DELETE CASCADE,
  net_id TEXT NOT NULL UNIQUE,                      -- the pod's id on every member's server
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, -- the person who is this member
  secret TEXT NOT NULL,                             -- recovery key: derives this member's keys
  location TEXT NOT NULL DEFAULT 'server',          -- pieces held for others: server | storage (storage server)
  state TEXT NOT NULL DEFAULT 'active',             -- active | removed
  index_version INTEGER NOT NULL DEFAULT 1,         -- bumped when the records change
  key_shown INTEGER NOT NULL DEFAULT 0,             -- the person confirmed they saved the recovery key
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS net_rosters (            -- signed versions of each pod's roster
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  v INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (pod_id, v)
);
CREATE TABLE IF NOT EXISTS net_peers (              -- the other members, as last heard
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  address TEXT,                                     -- sealed with this membership's key
  pledge INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,                  -- bytes they keep for others
  stored INTEGER NOT NULL DEFAULT 0,                -- bytes of their own backups
  location TEXT,
  last_ok INTEGER,
  last_try INTEGER,
  error TEXT,
  index_sent INTEGER NOT NULL DEFAULT 0,            -- version of our records they have
  PRIMARY KEY (pod_id, member_id)
);
CREATE TABLE IF NOT EXISTS net_copies (             -- copies of this server's pieces on other members' servers
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  member_id TEXT NOT NULL,
  checked_at INTEGER,
  PRIMARY KEY (pod_id, hash, member_id)
);
CREATE INDEX IF NOT EXISTS net_copies_member ON net_copies(pod_id, member_id, checked_at);
CREATE TABLE IF NOT EXISTS net_held (               -- pieces this server keeps for other members
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  on_storage INTEGER NOT NULL DEFAULT 0,            -- moved to this person's storage server
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pod_id, owner_id, hash)
);
CREATE TABLE IF NOT EXISTS net_gone (               -- deleted here; members holding copies still to be told
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  PRIMARY KEY (pod_id, hash)
);
CREATE TABLE IF NOT EXISTS net_invites (
  id TEXT PRIMARY KEY,                              -- the invite's id at the accounts service
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  proof_hash TEXT NOT NULL,                         -- the joining server proves it has the code
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_name TEXT,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS net_requests (           -- admin requests with their signed answers
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (pod_id, id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_pod ON events(pod_id, id);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  pod_id INTEGER NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_pod ON messages(pod_id, id);
`;

// Columns added after the first release. CREATE TABLE IF NOT EXISTS doesn't add columns to
// tables that already exist, so add any that are missing.
const ADDED_COLUMNS = [
  ['users', 'vault', 'TEXT'],
  ['users', 'key_id', 'TEXT'],
  ['pods', 'require_encryption', 'INTEGER NOT NULL DEFAULT 0'],
  ['snapshots', 'encrypted', 'INTEGER NOT NULL DEFAULT 0'],
  ['files', 'name_enc', 'TEXT'],
  ['chunks', 'created_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'account_id', 'INTEGER'],   // shared accounts: the person's id in the accounts service
  ['users', 'pw_seen', 'INTEGER'],      // shared accounts: last password change this server knows of
  ['pods', 'storage', "TEXT NOT NULL DEFAULT 'host'"], // host: on this server | founders: on the founders' computers | network: members' own servers
  ['chunks', 'on_host', 'INTEGER NOT NULL DEFAULT 1'], // 0 once both founders' computers hold it
  ['chunks', 'fetched_at', 'INTEGER'],  // brought back from a founder's computer for a restore
  ['users', 'last_active', 'INTEGER'],
  ['pods', 'key_scope', 'INTEGER'],     // id the pod's encryption keys use, if not its own (recovered pods)  // last request from this person (shared logins are kept alive)
];
function migrate(db) {
  for (const [table, col, type] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS chunks_orphans ON chunks(refs, created_at)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_account ON users(account_id)');
  db.exec('CREATE INDEX IF NOT EXISTS chunks_on_host ON chunks(pod_id, on_host)');
}

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);

  const cache = new Map();
  db.q = (sql) => {
    let s = cache.get(sql);
    if (!s) { s = db.prepare(sql); cache.set(sql, s); }
    return s;
  };
  db.get = (sql, ...p) => db.q(sql).get(...p);
  db.all = (sql, ...p) => db.q(sql).all(...p);
  db.run = (sql, ...p) => db.q(sql).run(...p);

  let depth = 0;
  db.tx = (fn) => {
    if (depth > 0) return fn();
    depth++;
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      depth--;
    }
  };
  return db;
}
