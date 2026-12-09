import { randomBytes } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const bad = (msg) => new HttpError(400, msg);
export const forbidden = (msg = 'You do not have access to this.') => new HttpError(403, msg);
export const notFound = (msg = 'Not found.') => new HttpError(404, msg);

export function sendJson(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}

export async function readJson(req, limit = 8 * 1024 * 1024) {
  const parts = [];
  let len = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    len += c.length;
    if (len > limit) throw new HttpError(413, 'Request body too large.');
    parts.push(c);
  }
  if (!len) return {};
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (v === null || typeof v !== 'object') throw new Error();
    return v;
  } catch {
    throw bad('Invalid JSON body.');
  }
}

export async function readBody(req, limit) {
  const parts = [];
  let len = 0;
  const iter = req.iterator({ destroyOnReturn: false });
  for await (const c of iter) {
    len += c.length;
    if (len > limit) throw new HttpError(413, 'Request body too large.');
    parts.push(c);
  }
  return Buffer.concat(parts, len);
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// Human-friendly codes without look-alike characters (no 0/O, 1/I/L).
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function makeCode(prefix) {
  const b = randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return `${prefix}-${s.slice(0, 4)}-${s.slice(4)}`;
}
// Accepts "buddy abcd efgh", "BUDDY-ABCD-EFGH", etc. Returns the canonical form or null.
export function normalizeCode(c) {
  const m = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').match(/^(BUDDY|JOIN)([A-Z0-9]{4})([A-Z0-9]{4})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function str(v, field, { min = 0, max = 200, optional = false } = {}) {
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw bad(`${field} is required.`);
  }
  if (typeof v !== 'string') throw bad(`${field} must be text.`);
  const t = v.trim();
  if (t.length < min) throw bad(min <= 1 ? `${field} is required.` : `${field} must be at least ${min} characters.`);
  if (t.length > max) throw bad(`${field} must be at most ${max} characters.`);
  return t;
}

export function int(v, field, { min = 0, max = Number.MAX_SAFE_INTEGER, optional = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (optional) return null;
    throw bad(`${field} is required.`);
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number between ${min} and ${max}.`);
  return n;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

// Normalize an uploaded relative path; rejects traversal and absolute paths.
export function cleanPath(p) {
  if (typeof p !== 'string') throw bad('File path is required.');
  const parts = p.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  if (!parts.length) throw bad('File path is empty.');
  if (parts.some((s) => s === '..' || s.includes('\0'))) throw bad('File path is not allowed.');
  const out = parts.join('/');
  if (out.length > 1024) throw bad('File path is too long.');
  return out;
}

export const now = () => Date.now();

// An encryption vault as the web app and CLI create it (see public/js/vault.js): the master
// key wrapped by the user's passphrase. Checked by both the server and the accounts service.
export function validVault(v) {
  const b64 = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max && /^[A-Za-z0-9+/]+=*$/.test(x);
  return !!v && typeof v === 'object' && v.v === 1 && v.kdf === 'PBKDF2-SHA256'
    && Number.isSafeInteger(v.iterations) && v.iterations >= 100000 && v.iterations <= 10000000
    && b64(v.salt, 64) && b64(v.nonce, 32) && b64(v.wrapped, 128) && typeof v.keyId === 'string' && /^[0-9a-f]{16}$/.test(v.keyId);
}

export const validEmail = (email) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
