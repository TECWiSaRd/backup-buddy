// Talking to the accounts service (accounts/server.js): with a srv_ key from its admin, or
// without one by signing each request with this server's own key pair and solving the
// service's small proof-of-work puzzle.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from './util.js';
import { newIdentity, identityFromPem, identityToPem, signText, requestText, solveWork, sha256hex } from './netcrypto.js';

// The Backup Buddy accounts service, used for invites to server-network pods unless
// DIRECTORY_URL says otherwise.
export const DEFAULT_DIRECTORY = 'https://accounts-production-59ea9b51.up.railway.app';

// This server's own signing key, made on first use and kept in the data folder.
export function serverIdentity(dataDir) {
  const file = join(dataDir, 'server-key.pem');
  if (existsSync(file)) return identityFromPem(readFileSync(file, 'utf8'));
  const ident = newIdentity();
  writeFileSync(file, identityToPem(ident), { mode: 0o600 });
  return ident;
}

export function directoryClient(url, { key, identity, timeoutMs = 15e3 } = {}) {
  const base = url.replace(/\/+$/, '');
  let workBits = null;

  async function headers(method, path, body) {
    if (key) return { Authorization: `Bearer ${key}` };
    if (workBits == null) {
      const r = await fetch(`${base}/v1/work`, { signal: AbortSignal.timeout(timeoutMs) }).then((x) => x.json()).catch(() => null);
      workBits = Number(r?.workBits) || 16;
    }
    const time = Date.now();
    return {
      'X-BB-Key': identity.publicKey,
      'X-BB-Time': String(time),
      'X-BB-Sig': signText(identity, requestText(method, path, time, body)),
      'X-BB-Work': await solveWork(`${identity.publicKey}:${time}:${sha256hex(body)}`, workBits),
    };
  }

  // Returns the parsed reply, or throws an HttpError with the service's message and code.
  async function call(method, path, payload, retried = false) {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    let res;
    try {
      res = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(await headers(method, path, body)) },
        body: body || undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new HttpError(503, 'Can’t reach the Backup Buddy service right now. Try again in a minute.', { unreachable: true });
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (data.code === 'work' && !retried) { workBits = Number(data.workBits) || workBits; return call(method, path, payload, true); }
    throw new HttpError(res.status, data.error || `Service error (${res.status}).`, { code: data.code });
  }
  return { base, call };
}
