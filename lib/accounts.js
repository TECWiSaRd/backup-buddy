// Accounts: kept in this server's own database, or shared with other servers through the
// accounts service (ACCOUNTS_URL + ACCOUNTS_KEY, see accounts/server.js).
//
// In shared mode the service holds names, emails, passwords and encryption vaults. This
// server keeps a row per person for its pods (users.account_id links the two) and its own
// sessions and API tokens. If the service can't be reached, people who are already signed
// in carry on; only signing in, registering and account changes wait for it.

import { HttpError, bad, str, now, validEmail } from './util.js';
import { hashPassword, verifyPassword } from './auth.js';

const NO_PASSWORD = '!';               // the password lives in the accounts service
const REFRESH_MS = 5 * 60e3;           // how often a signed-in person's account is re-checked

const encryptedCount = (db, userId) => db.get('SELECT COUNT(*) AS n FROM snapshots WHERE user_id = ? AND encrypted = 1', userId).n;
const KEY_CONFLICT = 'You already have encrypted backups made with a different key. Unlock with your passphrase or recovery key instead of creating a new key.';

function readEmail(v) {
  const email = str(v, 'Email', { min: 3, max: 200 }).trim().toLowerCase();
  if (!validEmail(email)) throw bad('Please enter a valid email address.');
  return email;
}
function readPassword(v, field = 'Password') {
  const p = typeof v === 'string' ? v : '';
  if (p.length < 8) throw bad(`${field} must be at least 8 characters.`);
  return p;
}

export function makeAccounts(db, { url, key, refreshMs = REFRESH_MS } = {}) {
  return url ? sharedAccounts(db, url, key, refreshMs) : localAccounts(db);
}

// ---- accounts in this server's database -------------------------------------------------

function localAccounts(db) {
  const user = (id) => db.get('SELECT id, name, email FROM users WHERE id = ?', id);
  return {
    shared: null,
    async register(b) {
      const name = str(b.name, 'Name', { min: 1, max: 60 });
      const email = readEmail(b.email);
      const password = readPassword(b.password);
      if (db.get('SELECT 1 FROM users WHERE email = ?', email)) throw bad('An account with this email already exists.');
      const r = db.run('INSERT INTO users (email, name, pw_hash, created_at) VALUES (?, ?, ?, ?)', email, name, await hashPassword(password), now());
      return user(Number(r.lastInsertRowid));
    },
    async login(b) {
      const u = db.get('SELECT * FROM users WHERE email = ?', String(b.email || '').trim().toLowerCase());
      if (!u || !(await verifyPassword(String(b.password || ''), u.pw_hash))) throw new HttpError(401, 'Email or password is incorrect.');
      return user(u.id);
    },
    refresh: async (who) => who,
    async rename(u, name) {
      db.run('UPDATE users SET name = ? WHERE id = ?', name, u.id);
    },
    async changePassword(u, current, next) {
      const row = db.get('SELECT pw_hash FROM users WHERE id = ?', u.id);
      if (!(await verifyPassword(String(current || ''), row.pw_hash))) throw bad('Your current password is incorrect.');
      db.run('UPDATE users SET pw_hash = ? WHERE id = ?', await hashPassword(readPassword(next, 'New password')), u.id);
    },
    async getVault(u) {
      const row = db.get('SELECT vault FROM users WHERE id = ?', u.id);
      return row.vault ? JSON.parse(row.vault) : null;
    },
    async putVault(u, vault) {
      const row = db.get('SELECT key_id FROM users WHERE id = ?', u.id);
      if (row.key_id && row.key_id !== vault.keyId && encryptedCount(db, u.id) > 0) throw new HttpError(409, KEY_CONFLICT);
      db.run('UPDATE users SET vault = ?, key_id = ? WHERE id = ?', JSON.stringify(vault), vault.keyId, u.id);
    },
    async deleteVault(u) {
      db.run('UPDATE users SET vault = NULL, key_id = NULL WHERE id = ?', u.id);
    },
  };
}

// ---- accounts shared through the accounts service ----------------------------------------

function sharedAccounts(db, url, key, refreshMs) {
  const base = url.replace(/\/+$/, '');
  if (!key) throw new Error('ACCOUNTS_URL is set but ACCOUNTS_KEY is not. Create a key with: node accounts/admin.js add <server name>');

  async function call(method, path, body) {
    let res;
    try {
      res = await fetch(base + path, {
        method,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10e3),
      });
    } catch {
      throw new HttpError(503, 'Can’t reach the account service right now. Try again in a minute.');
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (data.code === 'server-key') {
      console.error(`The accounts service at ${base} rejected this server's ACCOUNTS_KEY.`);
      throw new HttpError(503, 'This server can’t use the account service. Its owner needs to check ACCOUNTS_KEY.');
    }
    throw new HttpError(res.status >= 500 ? 503 : res.status, data.error || `Account service error (${res.status}).`);
  }

  // Copy what this server shows about a person from the service's account. The local copy of
  // the vault (still locked by the passphrase) lets people unlock while the service is down.
  const apply = (userId, a) => db.run('UPDATE users SET name = ?, email = ?, vault = CASE WHEN key_id IS ? THEN vault ELSE NULL END, key_id = ? WHERE id = ?', a.name, a.email, a.keyId, a.keyId, userId);
  const cacheVault = (userId, vault) => db.run('UPDATE users SET vault = ? WHERE id = ? AND key_id IS ?', vault ? JSON.stringify(vault) : null, userId, vault?.keyId ?? null);
  const local = (id) => db.get('SELECT id, name, email FROM users WHERE id = ?', id);
  const keyInUse = (userId) => encryptedCount(db, userId) > 0;

  // Accounts this server had before it joined move to the service with their passwords and
  // keys, before anyone can sign in. Otherwise someone could claim their email elsewhere first.
  let imported = null;
  function importExisting() {
    imported ||= (async () => {
      for (const u of db.all("SELECT * FROM users WHERE account_id IS NULL AND pw_hash != ?", NO_PASSWORD)) {
        const vault = u.vault ? JSON.parse(u.vault) : null;
        const { account } = await call('POST', '/v1/import', { email: u.email, name: u.name, pwHash: u.pw_hash, vault, keyInUse: keyInUse(u.id) });
        if (account) db.run('UPDATE users SET account_id = ?, pw_hash = ?, pw_seen = ? WHERE id = ?', account.id, NO_PASSWORD, account.pwChangedAt, u.id);
      }
    })().catch((e) => { imported = null; throw e; });
    return imported;
  }

  // The person proved who they are to the service. Find or create their row here.
  async function adopt(a, b) {
    let u = db.get('SELECT * FROM users WHERE account_id = ?', a.id);
    if (!u) {
      const older = db.get('SELECT * FROM users WHERE email = ? AND account_id IS NULL', a.email);
      if (older) {
        // The same email registered here before, under a different password. Only link the
        // two if this person also knows that password: anyone can claim an email elsewhere.
        const proof = String(b.oldPassword ?? b.password ?? '');
        if (older.pw_hash === NO_PASSWORD || !(await verifyPassword(proof, older.pw_hash))) {
          throw new HttpError(409, 'This server already has an account with this email, with a different password. Enter that older password too, to join the two.', { code: 'old-password' });
        }
        if (older.key_id && a.keyId && older.key_id !== a.keyId && keyInUse(older.id)) {
          throw new HttpError(409, 'Your encrypted backups on this server use a different encryption key from your shared account, so the two can’t be joined automatically. Ask the person who runs this server.');
        }
        if (older.vault && !a.keyId) a = (await call('PUT', `/v1/accounts/${a.id}/vault`, { vault: JSON.parse(older.vault), keyInUse: keyInUse(older.id) })).account;
        db.run('UPDATE users SET account_id = ?, pw_hash = ?, pw_seen = ? WHERE id = ?', a.id, NO_PASSWORD, a.pwChangedAt, older.id);
        u = older;
      } else {
        if (db.get('SELECT 1 FROM users WHERE email = ?', a.email)) throw new HttpError(409, 'Another account on this server uses this email. Ask the person who runs this server.');
        const r = db.run('INSERT INTO users (email, name, pw_hash, account_id, pw_seen, created_at) VALUES (?, ?, ?, ?, ?, ?)', a.email, a.name, NO_PASSWORD, a.id, a.pwChangedAt, now());
        u = { id: Number(r.lastInsertRowid) };
      }
    }
    apply(u.id, a);
    return local(u.id);
  }

  const accountId = (u) => {
    const row = db.get('SELECT account_id FROM users WHERE id = ?', u.id);
    if (!row?.account_id) throw new HttpError(401, 'Please sign in again.');
    return row.account_id;
  };

  const checked = new Map(); // user id → last time the account was re-checked

  return {
    shared: new URL(base).host,
    importExisting,
    async register(b) {
      await importExisting();
      return adopt((await call('POST', '/v1/register', { name: b.name, email: b.email, password: b.password })).account, b);
    },
    async login(b) {
      await importExisting();
      return adopt((await call('POST', '/v1/login', { email: b.email, password: b.password })).account, b);
    },

    // Called for each request from a signed-in person. Picks up changes made on other
    // servers, and signs this server's sessions out after a password change elsewhere.
    async refresh(who) {
      const row = db.get('SELECT account_id, key_id, pw_seen FROM users WHERE id = ?', who.user.id);
      if (!row.account_id) {
        // Signed in before this server shared its accounts: sign in again to link.
        if (who.via === 'cookie') return null;
        return who;
      }
      const last = checked.get(who.user.id) || 0;
      if (Date.now() - last < refreshMs) return who;
      checked.set(who.user.id, Date.now());
      let a;
      try {
        ({ account: a } = await call('POST', `/v1/accounts/${row.account_id}/sync`, { keyId: row.key_id, keyInUse: keyInUse(who.user.id) }));
      } catch (e) {
        if (e.status === 404) { db.run('DELETE FROM sessions WHERE user_id = ?', who.user.id); return null; }
        return who; // service unreachable: carry on with what we know
      }
      apply(who.user.id, a);
      if (a.pwChangedAt !== row.pw_seen) {
        db.run('UPDATE users SET pw_seen = ? WHERE id = ?', a.pwChangedAt, who.user.id);
        if (row.pw_seen != null) {
          db.run('DELETE FROM sessions WHERE user_id = ?', who.user.id);
          if (who.via === 'cookie') return null;
        }
      }
      return { ...who, user: local(who.user.id) };
    },

    async rename(u, name) {
      apply(u.id, (await call('PATCH', `/v1/accounts/${accountId(u)}`, { name })).account);
    },
    async changePassword(u, current, next) {
      const { account } = await call('POST', `/v1/accounts/${accountId(u)}/password`, { current, next: readPassword(next, 'New password') });
      db.run('UPDATE users SET pw_seen = ? WHERE id = ?', account.pwChangedAt, u.id);
    },
    async getVault(u) {
      try {
        const { vault } = await call('GET', `/v1/accounts/${accountId(u)}/vault`);
        cacheVault(u.id, vault);
        return vault;
      } catch (e) {
        const row = db.get('SELECT vault FROM users WHERE id = ?', u.id);
        if (e.status === 503 && row.vault) return JSON.parse(row.vault);
        throw e;
      }
    },
    async putVault(u, vault) {
      apply(u.id, (await call('PUT', `/v1/accounts/${accountId(u)}/vault`, { vault, keyInUse: keyInUse(u.id) })).account);
      cacheVault(u.id, vault);
    },
    async deleteVault(u) {
      apply(u.id, (await call('DELETE', `/v1/accounts/${accountId(u)}/vault`)).account);
    },
  };
}

