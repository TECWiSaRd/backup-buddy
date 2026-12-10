// Small crypto helpers for server-network pods, shared by Backup Buddy servers and the
// accounts service (which also hands out invites). Node's own crypto only.

import {
  createHash, createHmac, createPrivateKey, createPublicKey, createCipheriv, createDecipheriv,
  generateKeyPairSync, hkdfSync, randomBytes, randomInt, sign, verify, timingSafeEqual,
} from 'node:crypto';

export const sha256 = (data) => createHash('sha256').update(data).digest();
export const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
export const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

// Codes people type: no 0/O or 1/I look-alikes. 32 letters, so each is exactly 5 bits.
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function randomCode(len, group) {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[randomInt(32)];
  return s.match(new RegExp(`.{1,${group}}`, 'g')).join('-');
}
const squash = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// One-time invite to a network pod: XXXX-XXXX-XXXX-XXXX (80 bits).
export const makeInviteCode = () => randomCode(16, 4);
export function normalizeInviteCode(c) {
  const s = squash(c);
  return s.length === 16 && [...s].every((ch) => ALPHABET.includes(ch)) ? s.match(/.{4}/g).join('-') : null;
}

// Recovery key of one pod membership: XXXXX-XXXXX-XXXXX-XXXXX-XXXXX (125 bits).
export const makeRecoveryKey = () => randomCode(25, 5);
export function normalizeRecoveryKey(c) {
  const s = squash(c);
  return s.length === 25 && [...s].every((ch) => ALPHABET.includes(ch)) ? s.match(/.{5}/g).join('-') : null;
}

export const derive = (secret, purpose, len = 32) => Buffer.from(hkdfSync('sha256', Buffer.from(squash(secret)), 'backup-buddy-network', purpose, len));

// ---- Ed25519 identities ------------------------------------------------------------------

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

function identityFromPrivate(privateKey) {
  const pub = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(SPKI_ED25519.length);
  const publicKey = pub.toString('base64url');
  return { privateKey, publicKey, id: memberId(publicKey) };
}

// The same seed always gives the same key, so a recovery key brings an identity back.
export function identityFromSeed(seed) {
  return identityFromPrivate(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' }));
}
export function newIdentity() {
  return identityFromPrivate(generateKeyPairSync('ed25519').privateKey);
}
export function identityFromPem(pem) {
  return identityFromPrivate(createPrivateKey(pem));
}
export const identityToPem = (ident) => ident.privateKey.export({ format: 'pem', type: 'pkcs8' });

export const memberId = (publicKey) => sha256hex(Buffer.from(publicKey, 'base64url')).slice(0, 32);

export const signText = (ident, text) => sign(null, Buffer.from(text), ident.privateKey).toString('base64url');
export function verifyText(publicKey, text, sig) {
  try {
    const raw = Buffer.from(String(publicKey), 'base64url');
    if (raw.length !== 32) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(text), key, Buffer.from(String(sig), 'base64url'));
  } catch {
    return false;
  }
}

// Signed JSON objects (rosters, admin requests): the signature covers a canonical form.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const signObject = (ident, obj) => ({ ...obj, sig: signText(ident, canonical({ ...obj, sig: undefined })) });
export const verifyObject = (publicKey, obj) => !!obj && typeof obj === 'object' && verifyText(publicKey, canonical({ ...obj, sig: undefined }), obj.sig);

// ---- request signatures --------------------------------------------------------------------

export const requestText = (method, path, time, body) => `${method}\n${path}\n${time}\n${sha256hex(body || '')}`;

// ---- symmetric sealing -----------------------------------------------------------------------

export function seal(key, data) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
export function open(key, blob) {
  const b = Buffer.from(blob);
  if (b.length < 28) throw new Error('Sealed data is too short.');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

export function sameSecret(a, b) {
  const x = sha256(String(a));
  const y = sha256(String(b));
  return timingSafeEqual(x, y);
}

// ---- proof of work ----------------------------------------------------------------------------
// A small puzzle per request to the accounts service, so flooding it costs real CPU time.

const leadingZeroBits = (buf) => {
  let n = 0;
  for (const byte of buf) {
    if (byte === 0) { n += 8; continue; }
    return n + Math.clz32(byte) - 24;
  }
  return n;
};
export const checkWork = (text, nonce, bits) => leadingZeroBits(sha256(`${text}:${nonce}`)) >= bits;

export async function solveWork(text, bits) {
  for (let nonce = 0; ; nonce++) {
    if (checkWork(text, nonce, bits)) return String(nonce);
    if (nonce % 20000 === 19999) await new Promise((r) => setImmediate(r)); // stay responsive
  }
}
