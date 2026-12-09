// End-to-end encryption. Universal module (browser + Node 24) built on WebCrypto only.
//
// Key hierarchy
//   master key (32 random bytes): never leaves the device unwrapped
//     ├─ wrapped by KEK = PBKDF2-SHA256(passphrase, salt, 600k): stored on the server
//     ├─ shown once as a recovery key (base32), so a forgotten passphrase isn't fatal
//     └─ HKDF-SHA256 per pod:
//          id   → HMAC key: chunk ID = HMAC(plaintext chunk)  (dedup without revealing content)
//          path → HMAC key: path ID  = HMAC(file path)        (incremental backups, history, compare)
//          enc  → AES-256-GCM key for chunk contents           (AAD = chunk ID: no swapping)
//          meta → AES-256-GCM key for file names               (AAD = path ID)
//
// Encrypted chunk on the server: nonce(12) ‖ AES-GCM(codec(1) ‖ data) ‖ tag(16)
// codec 0 = stored, 1 = deflate-raw.

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const KDF_ITERATIONS = 600_000;
const VERSION = 1;
const HKDF_SALT = te.encode('backup-buddy/v1');

// ---- encoding helpers ------------------------------------------------------------------

export const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
export const fromHex = (hex) => Uint8Array.from(hex.match(/../g) || [], (h) => parseInt(h, 16));
export function toB64(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const B32 = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789'; // no I, L, O, U
function toB32(bytes) {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function fromB32(str) {
  const clean = str.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('That recovery key contains invalid characters.');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

// Recovery key: 32-byte master + 2-byte checksum, base32, grouped like XXXXX-XXXXX-…
async function checksum(master) {
  return new Uint8Array(await subtle.digest('SHA-256', master)).subarray(0, 2);
}
export async function encodeRecoveryKey(master) {
  const all = new Uint8Array(34);
  all.set(master);
  all.set(await checksum(master), 32);
  return toB32(all).match(/.{1,5}/g).join('-');
}
export async function decodeRecoveryKey(text) {
  const all = fromB32(text);
  if (all.length < 34) throw new Error('That recovery key is too short.');
  const master = all.slice(0, 32);
  const sum = await checksum(master);
  if (sum[0] !== all[32] || sum[1] !== all[33]) throw new Error('That recovery key has a typo: its checksum doesn’t match.');
  return master;
}

// ---- vault (wrapped master key) --------------------------------------------------------

async function kek(passphrase, salt, iterations) {
  const base = await subtle.importKey('raw', te.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// A short public fingerprint of the master key, so the server can refuse to replace a
// vault with one holding a different key (which would orphan existing backups).
export async function keyId(master) {
  const k = await subtle.importKey('raw', master, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await subtle.sign('HMAC', k, te.encode('backup-buddy/key-id'))).slice(0, 16);
}

export async function wrapMaster(master, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await kek(passphrase, salt, KDF_ITERATIONS);
  const wrapped = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: te.encode('backup-buddy/vault') }, key, master);
  return { v: VERSION, kdf: 'PBKDF2-SHA256', iterations: KDF_ITERATIONS, salt: toB64(salt), nonce: toB64(nonce), wrapped: toB64(wrapped), keyId: await keyId(master) };
}

export async function unwrapMaster(vault, passphrase) {
  if (!vault || vault.v !== VERSION || vault.kdf !== 'PBKDF2-SHA256') throw new Error('Unsupported vault format.');
  const key = await kek(passphrase, fromB64(vault.salt), vault.iterations);
  try {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(vault.nonce), additionalData: te.encode('backup-buddy/vault') }, key, fromB64(vault.wrapped)));
  } catch {
    throw new Error('Wrong passphrase.');
  }
}

export async function createVault(passphrase) {
  const master = crypto.getRandomValues(new Uint8Array(32));
  return { master, vault: await wrapMaster(master, passphrase), recoveryKey: await encodeRecoveryKey(master) };
}

// ---- unlocked keyring ------------------------------------------------------------------

export class Keyring {
  #master;
  #hkdf;
  #pods = new Map();

  static async open(master) {
    const k = new Keyring();
    k.#master = new Uint8Array(master);
    k.#hkdf = await subtle.importKey('raw', k.#master, 'HKDF', false, ['deriveKey']);
    k.keyId = await keyId(k.#master);
    return k;
  }

  rewrap(passphrase) { return wrapMaster(this.#master, passphrase); }
  recoveryKey() { return encodeRecoveryKey(this.#master); }

  async #derive(info, alg, usages) {
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: te.encode(info) }, this.#hkdf, alg, false, usages);
  }

  async pod(podId) {
    let p = this.#pods.get(podId);
    if (!p) {
      const hmac = { name: 'HMAC', hash: 'SHA-256', length: 256 };
      const aes = { name: 'AES-GCM', length: 256 };
      p = Promise.all([
        this.#derive(`id:${podId}`, hmac, ['sign']),
        this.#derive(`path:${podId}`, hmac, ['sign']),
        this.#derive(`enc:${podId}`, aes, ['encrypt', 'decrypt']),
        this.#derive(`meta:${podId}`, aes, ['encrypt', 'decrypt']),
      ]).then(([id, path, enc, meta]) => new PodKeys(id, path, enc, meta));
      this.#pods.set(podId, p);
    }
    return p;
  }
}

// Extensions that are already compressed: don't waste time trying.
const INCOMPRESSIBLE = /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|m4v|mov|mkv|webm|avi|mp3|m4a|aac|ogg|opus|flac|zip|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|apk|jar|docx|xlsx|pptx|odt|epub|pdf)$/i;
export const shouldCompress = (path) => !INCOMPRESSIBLE.test(path);

async function streamAll(stream) {
  const parts = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const deflate = (data) => streamAll(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw')));
const inflate = (data) => streamAll(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')));

export class PodKeys {
  constructor(id, path, enc, meta) { Object.assign(this, { idKey: id, pathKey: path, encKey: enc, metaKey: meta }); }

  async chunkId(plain) {
    return `e${toHex(await subtle.sign('HMAC', this.idKey, plain))}`;
  }

  async pathId(path) {
    return toHex(await subtle.sign('HMAC', this.pathKey, te.encode(path)));
  }

  // Returns { id, blob, plainSize }.
  async sealChunk(plain, compress = true) {
    const id = await this.chunkId(plain);
    let codec = 0;
    let body = plain;
    if (compress && plain.length >= 512) {
      const z = await deflate(plain);
      if (z.length < plain.length * 0.95) { codec = 1; body = z; }
    }
    const inner = new Uint8Array(body.length + 1);
    inner[0] = codec;
    inner.set(body, 1);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: te.encode(id) }, this.encKey, inner));
    const blob = new Uint8Array(12 + ct.length);
    blob.set(nonce);
    blob.set(ct, 12);
    return { id, blob, plainSize: plain.length };
  }

  // Decrypts and authenticates a chunk, then re-derives its ID to prove it is the right one.
  async openChunk(id, blob) {
    blob = new Uint8Array(blob);
    let inner;
    try {
      inner = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: blob.subarray(0, 12), additionalData: te.encode(id) }, this.encKey, blob.subarray(12)));
    } catch {
      throw new Error('A piece of this file failed authentication: it is damaged or was tampered with.');
    }
    const body = inner.subarray(1);
    const plain = inner[0] === 1 ? await inflate(body) : body;
    if ((await this.chunkId(plain)) !== id) throw new Error('A piece of this file doesn’t match its fingerprint.');
    return plain;
  }

  async sealName(pathId, path) {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: te.encode(pathId) }, this.metaKey, te.encode(path)));
    const out = new Uint8Array(12 + ct.length);
    out.set(nonce);
    out.set(ct, 12);
    return toB64(out);
  }

  async openName(pathId, b64) {
    const b = fromB64(b64);
    try {
      return td.decode(await subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: te.encode(pathId) }, this.metaKey, b.subarray(12)));
    } catch {
      throw new Error('Could not decrypt a file name. Was this backup made with a different key?');
    }
  }
}
