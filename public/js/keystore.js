// Holds the unlocked encryption key for this browser tab. The key lives only in memory:
// reloading the page or locking forgets it, and it auto-locks after a period of inactivity.

import { api, keyScopes } from './core.js';
import { Keyring, unwrapMaster, decodeRecoveryKey, createVault } from './vault.js';

const IDLE_LOCK_MS = 30 * 60 * 1000;

let keyring = null;
let lastActivity = Date.now();
let busy = () => false;
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn());

export const onKeyChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const isUnlocked = () => !!keyring;
// Browsers only offer WebCrypto on https:// pages (and on localhost).
export const canEncrypt = () => !!globalThis.crypto?.subtle;
// Per-pod keys use the pod's key scope (its original id; see keyScopes in core.js).
export const getKeyring = () => keyring && new Proxy(keyring, {
  get(target, k) {
    if (k === 'pod') return (podId) => target.pod(keyScopes.get(Number(podId)) ?? podId);
    const v = target[k];
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
export const setBusyCheck = (fn) => { busy = fn; };

export async function getVault() {
  return api('GET', '/api/vault');
}

async function adopt(master, expectedKeyId) {
  const kr = await Keyring.open(master);
  master.fill(0);
  if (expectedKeyId && kr.keyId !== expectedKeyId) throw new Error('That key belongs to a different vault.');
  keyring = kr;
  lastActivity = Date.now();
  emit();
  return kr;
}

export async function unlock(passphrase) {
  const { vault } = await getVault();
  if (!vault) throw new Error('Encryption isn’t set up yet.');
  return adopt(await unwrapMaster(vault, passphrase), vault.keyId);
}

export async function unlockWithRecovery(code) {
  const { vault } = await getVault();
  const master = await decodeRecoveryKey(code);
  try {
    return await adopt(master, vault?.keyId);
  } catch (e) {
    if (/different vault/.test(e.message)) throw new Error('That recovery key is valid, but it belongs to a different encryption key than this account uses.');
    throw e;
  }
}

// Creates a new key, stores it wrapped on the server, and returns the recovery key.
export async function setup(passphrase) {
  const { master, vault, recoveryKey } = await createVault(passphrase);
  const r = await api('PUT', '/api/vault', { vault });
  await adopt(master);
  return { recoveryKey, user: r.user };
}

export async function changePassphrase(passphrase) {
  if (!keyring) throw new Error('Unlock first.');
  await api('PUT', '/api/vault', { vault: await keyring.rewrap(passphrase) });
}

export function recoveryKey() {
  if (!keyring) throw new Error('Unlock first.');
  return keyring.recoveryKey();
}

export function lock() {
  if (!keyring) return;
  keyring = null;
  emit();
}

for (const ev of ['pointerdown', 'keydown', 'scroll']) {
  addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true });
}
setInterval(() => {
  if (keyring && !busy() && Date.now() - lastActivity > IDLE_LOCK_MS) lock();
}, 30 * 1000);

// Rough passphrase strength: length and character variety, not a guarantee.
export function strength(p) {
  if (!p) return { score: 0, label: '' };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(p)) pool += 20;
  const words = p.trim().split(/\s+/).length;
  const bits = Math.max(p.length * Math.log2(pool || 1), words >= 4 ? words * 11 : 0);
  const score = bits < 40 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4;
  return { score, label: ['', 'Weak', 'Fair', 'Good', 'Strong'][score] };
}
