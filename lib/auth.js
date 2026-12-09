import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, parseCookies, now } from './util.js';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 30;
export const COOKIE = 'bb_session';

export async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw, stored) {
  const [alg, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scryptAsync(pw, Buffer.from(saltB64, 'base64'), expected.length, SCRYPT);
  return timingSafeEqual(key, expected);
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

export function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url');
  db.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', sha(token), userId, now() + SESSION_DAYS * 864e5);
  return token;
}

export function sessionCookie(req, token, maxAgeSec = SESSION_DAYS * 86400) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted || process.env.COOKIE_SECURE === '1';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

export function destroySession(db, req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.run('DELETE FROM sessions WHERE token_hash = ?', sha(token));
}

export function createApiToken(db, userId, name) {
  const token = `bb_${randomBytes(24).toString('base64url')}`;
  const r = db.run('INSERT INTO api_tokens (user_id, name, token_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)', userId, name, sha(token), token.slice(0, 7), now());
  return { id: Number(r.lastInsertRowid), token };
}

// Resolves the caller from a session cookie or an "Authorization: Bearer bb_..." API token.
// Returns { user, via } or null.
export function authenticate(db, req) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    const row = db.get('SELECT t.id AS tid, u.id, u.email, u.name FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?', sha(auth.slice(7).trim()));
    if (!row) return null;
    db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), row.tid);
    return { user: { id: row.id, email: row.email, name: row.name }, via: 'token' };
  }
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = db.get('SELECT u.id, u.email, u.name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', sha(token));
  if (!row || row.expires_at < now()) return null;
  return { user: { id: row.id, email: row.email, name: row.name }, via: 'cookie' };
}

export function pruneSessions(db) {
  db.run('DELETE FROM sessions WHERE expires_at < ?', now());
}

// Simple in-memory limiter for login/register attempts.
const attempts = new Map();
export function rateLimit(key, max = 10, windowMs = 15 * 60e3) {
  const t = now();
  let a = attempts.get(key);
  if (!a || a.reset < t) { a = { n: 0, reset: t + windowMs }; attempts.set(key, a); }
  a.n++;
  if (a.n > max) throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.');
  if (attempts.size > 10000) for (const [k, v] of attempts) if (v.reset < t) attempts.delete(k);
}
