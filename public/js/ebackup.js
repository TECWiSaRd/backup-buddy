// End-to-end encrypted backup and restore engine. Universal (browser + CLI): it talks to
// the server only through a small `transport`, so the same code runs in both places.
//
// transport = {
//   json(method, path, body)       → parsed JSON; throws Error with .status/.data on HTTP errors
//   putBytes(path, bytes, headers) → parsed JSON
//   getBytes(path)                 → Uint8Array
// }

import { chunkStream } from './cdc.js';
import { shouldCompress } from './vault.js';

const HAS_BATCH = 4;         // chunks sealed before asking the server which ones are new
const COMMIT_FILES = 200;    // files per commit request
const COMMIT_CHUNKS = 20000; // chunk references per commit request

export class Cancelled extends Error {
  constructor() { super('cancelled'); this.cancelled = true; }
}

export class SealedUploader {
  constructor({ transport, keys, snapshotId, onProgress, isCancelled }) {
    Object.assign(this, { transport, keys, snapshotId, onProgress, isCancelled: isCancelled || (() => false) });
    this.queue = [];
    this.queuedChunks = 0;
    this.chain = Promise.resolve();
    this.stats = { files: 0, chunks: 0, uploadedChunks: 0, uploadedBytes: 0 };
  }

  #check() {
    if (this.isCancelled()) throw new Cancelled();
  }

  // Path IDs let the server spot unchanged files without learning their names.
  async pathIds(paths) {
    const out = new Map();
    for (let i = 0; i < paths.length; i += 500) {
      const slice = paths.slice(i, i + 500);
      const ids = await Promise.all(slice.map((p) => this.keys.pathId(p)));
      slice.forEach((p, k) => out.set(p, ids[k]));
    }
    return out;
  }

  // file = { path, size, mtime, open: () => AsyncIterable<Uint8Array> }
  async add(file) {
    const entry = await this.#seal(file, true);
    this.stats.files++;
    this.queue.push({ file, entry });
    this.queuedChunks += entry.chunks.length;
    if (this.queue.length >= COMMIT_FILES || this.queuedChunks >= COMMIT_CHUNKS) await this.flush();
  }

  async #seal(file, report) {
    const { keys, transport, snapshotId } = this;
    const pathId = await keys.pathId(file.path);
    const name = await keys.sealName(pathId, file.path);
    const compress = shouldCompress(file.path);
    const ids = [];
    let batch = [];
    const send = async () => {
      if (!batch.length) return;
      const unique = [...new Map(batch.map((c) => [c.id, c])).values()];
      const { missing } = await transport.json('POST', `/api/snapshots/${snapshotId}/chunks/has`, { ids: unique.map((c) => c.id) });
      const need = new Set(missing);
      for (const c of unique) {
        if (!need.has(c.id)) continue;
        this.#check();
        await transport.putBytes(`/api/snapshots/${snapshotId}/chunks/${c.id}`, c.blob, { 'X-Plain-Size': String(c.plainSize) });
        this.stats.uploadedChunks++;
        this.stats.uploadedBytes += c.blob.length;
      }
      if (report && this.onProgress) for (const c of batch) this.onProgress(c.plainSize);
      batch = [];
    };
    for await (const chunk of chunkStream(file.open())) {
      this.#check();
      const sealed = await keys.sealChunk(chunk, compress);
      ids.push(sealed.id);
      this.stats.chunks++;
      batch.push(sealed);
      if (batch.length >= HAS_BATCH) await send();
    }
    await send();
    return { path: pathId, name, size: file.size, mtime: Math.round(file.mtime), chunks: ids };
  }

  // Commit queued files. Commits run one at a time, in order.
  flush() {
    const run = async () => {
      while (this.queue.length) {
        const batch = [];
        let chunks = 0;
        while (this.queue.length && batch.length < COMMIT_FILES && chunks < COMMIT_CHUNKS) {
          const b = this.queue.shift();
          chunks += b.entry.chunks.length;
          batch.push(b);
        }
        this.queuedChunks -= chunks;
        await this.#commit(batch, 0);
      }
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  async #commit(batch, attempt) {
    try {
      await this.transport.json('POST', `/api/snapshots/${this.snapshotId}/efiles`, { files: batch.map((b) => b.entry) });
    } catch (e) {
      // A piece we were told exists may have been freed in the meantime (e.g. an old backup
      // was deleted). Re-seal the affected files, which re-uploads what's missing, and retry.
      if (e.status === 409 && Array.isArray(e.data?.missing) && attempt < 2) {
        const missing = new Set(e.data.missing);
        for (const b of batch) {
          if (b.entry.chunks.some((id) => missing.has(id))) b.entry = await this.#seal(b.file, false);
        }
        return this.#commit(batch, attempt + 1);
      }
      throw e;
    }
  }
}

// Decrypt the sealed names of an encrypted backup's files. Adds `realPath` to each file.
export async function openNames(keys, files) {
  for (let i = 0; i < files.length; i += 500) {
    await Promise.all(files.slice(i, i + 500).map(async (f) => {
      f.realPath = f.path.startsWith('e:') && f.name_enc ? await keys.openName(f.path.slice(2), f.name_enc) : f.path;
    }));
  }
  return files;
}

// Async generator of a file's decrypted bytes. Fetches a few pieces ahead to hide latency.
export async function* readSealedFile({ transport, keys, snapshotId, fileId, prefetch = 4 }) {
  const { chunks } = await transport.json('GET', `/api/files/${fileId}/chunks`);
  const fetchOne = (id) => {
    const p = transport.getBytes(`/api/snapshots/${snapshotId}/chunks/${id}`).then((blob) => keys.openChunk(id, blob));
    p.catch(() => {}); // surfaced when awaited below; avoids unhandled-rejection noise
    return p;
  };
  const inflight = [];
  let next = 0;
  while (next < chunks.length && inflight.length < prefetch) inflight.push(fetchOne(chunks[next++]));
  while (inflight.length) {
    const data = await inflight.shift();
    if (next < chunks.length) inflight.push(fetchOne(chunks[next++]));
    yield data;
  }
}

// Download, authenticate and re-fingerprint every piece of every file.
export async function deepVerify({ transport, keys, snapshotId, files, onProgress, isCancelled = () => false }) {
  const errors = [];
  let bytes = 0;
  for (const f of files) {
    let size = 0;
    try {
      for await (const c of readSealedFile({ transport, keys, snapshotId, fileId: f.id })) {
        if (isCancelled()) throw new Cancelled();
        size += c.length;
        onProgress?.(c.length);
      }
      if (size !== f.size) throw new Error(`size is ${size}, expected ${f.size}`);
    } catch (e) {
      if (e.cancelled) throw e;
      errors.push({ path: f.realPath || f.path, error: e.message });
    }
    bytes += size;
  }
  return { ok: errors.length === 0, mode: 'deep', files: files.length, bytes, errors: errors.slice(0, 100), errorCount: errors.length };
}
