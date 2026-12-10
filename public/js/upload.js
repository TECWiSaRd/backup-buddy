// Backup jobs: collect files (drag & drop or pickers), skip excluded and unchanged files,
// upload the rest in parallel with progress, and survive navigation within the app.

import { api, ApiError, makeTransport, waitFor } from './core.js';
import { SealedUploader } from './ebackup.js';
import { getKeyring, setBusyCheck } from './keystore.js';

import { DEFAULT_EXCLUDES } from './exclude.js';

export { DEFAULT_EXCLUDES, makeExcluder } from './exclude.js';
const EXCLUDE_KEY = 'bb-excludes';
const CONCURRENCY = 3;
const REUSE_BATCH = 2000;

export function getExcludes() {
  try {
    const v = JSON.parse(localStorage.getItem(EXCLUDE_KEY));
    if (Array.isArray(v)) return v;
  } catch { /* ignore */ }
  return [...DEFAULT_EXCLUDES];
}
export function setExcludes(list) {
  localStorage.setItem(EXCLUDE_KEY, JSON.stringify(list.map((s) => s.trim()).filter(Boolean)));
}

// ---- collecting files ------------------------------------------------------------------

export function fromFileList(list) {
  return [...list].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
}

export async function fromDrop(dataTransfer) {
  const entries = [...dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return fromFileList(dataTransfer.files);
  const out = [];
  const readAll = (reader) => new Promise((res, rej) => reader.readEntries(res, rej));
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: prefix + entry.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await readAll(reader);
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      }
    }
  }
  for (const e of entries) await walk(e, '');
  return out;
}

export function suggestName(items) {
  const tops = new Set(items.map((i) => (i.path.includes('/') ? i.path.split('/')[0] : '')));
  if (tops.size === 1 && !tops.has('')) return [...tops][0];
  return 'My files';
}

// ---- the active job --------------------------------------------------------------------

let job = null;
const listeners = new Set();
export const currentJob = () => job;
export const onJobChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
let pending = 0;
// Batch progress updates. A timer rather than animation frames, which stop in hidden tabs:
// the tab title keeps showing progress while the user is looking at something else.
const emit = () => {
  pending ||= setTimeout(() => { pending = 0; listeners.forEach((fn) => fn(job)); }, 100);
};
export const clearJob = () => { if (job && ['done', 'error', 'cancelled'].includes(job.phase)) { job = null; emit(); } };
export const jobRunning = () => !!job && !['done', 'error', 'cancelled'].includes(job.phase);
setBusyCheck(jobRunning); // don't auto-lock the key in the middle of an encrypted backup

// Read a browser File as a stream of byte arrays without loading it all into memory.
async function* readFile(file) {
  const step = 4 * 1024 * 1024;
  for (let o = 0; o < file.size; o += step) yield new Uint8Array(await file.slice(o, o + step).arrayBuffer());
}

window.addEventListener('beforeunload', (e) => {
  if (job && !['done', 'error', 'cancelled'].includes(job.phase)) { e.preventDefault(); e.returnValue = ''; }
});

export function jobProgress(j) {
  const loaded = j.doneBytes + [...j.inflight.values()].reduce((a, b) => a + b, 0);
  const elapsed = (performance.now() - j.uploadStarted) / 1000;
  const speed = elapsed > 0.5 ? loaded / elapsed : 0;
  return {
    loaded,
    total: j.uploadBytes,
    pct: j.uploadBytes ? (loaded / j.uploadBytes) * 100 : j.phase === 'done' ? 100 : 0,
    speed,
    eta: speed > 0 ? (j.uploadBytes - loaded) / speed : Infinity,
  };
}

export async function startBackup({ podId, podName, name, note, items, encrypted = false }) {
  if (jobRunning()) throw new Error('A backup is already running. Wait for it to finish or cancel it.');
  if (encrypted && !getKeyring()) throw new Error('Unlock your encryption key first.');
  const abort = new AbortController();
  job = {
    podId, podName, name, phase: 'starting', items, encrypted, abort,
    totalFiles: items.length, totalBytes: items.reduce((a, i) => a + i.file.size, 0),
    reused: 0, reusedBytes: 0, uploadFiles: 0, uploadBytes: 0, filesDone: 0, doneBytes: 0,
    inflight: new Map(), xhrs: new Set(), current: [], uploadStarted: performance.now(),
    snapshotId: null, result: null, error: null, cancelled: false, waiting: null,
  };
  const j = job;
  emit();
  try {
    const { snapshot } = await api('POST', `/api/pods/${podId}/snapshots`, { name, note, encrypted });
    j.snapshotId = snapshot.id;

    // 1. Ask the server which files are unchanged since an earlier backup. For encrypted
    //    backups it only ever sees keyed path IDs, never the paths themselves.
    j.phase = 'checking';
    emit();
    let sealer = null;
    let keyOf = (it) => it.path;
    if (encrypted) {
      const keys = await getKeyring().pod(podId);
      sealer = new SealedUploader({
        transport: makeTransport(abort.signal, (msg) => { if (j.waiting !== msg) { j.waiting = msg; emit(); } }), keys, snapshotId: snapshot.id,
        onProgress: (n) => { j.doneBytes += n; emit(); },
        isCancelled: () => j.cancelled,
      });
      const ids = await sealer.pathIds(items.map((it) => it.path));
      keyOf = (it) => ids.get(it.path);
    }
    const reused = new Set();
    for (let i = 0; i < items.length; i += REUSE_BATCH) {
      if (j.cancelled) throw new ApiError(0, 'cancelled');
      const batch = items.slice(i, i + REUSE_BATCH).map((it) => ({ path: keyOf(it), size: it.file.size, mtime: Math.round(it.file.lastModified) }));
      const r = await api('POST', `/api/snapshots/${snapshot.id}/reuse`, { files: batch });
      r.reused.forEach((p) => reused.add(p));
    }
    const todo = items.filter((it) => !reused.has(keyOf(it)));
    j.reused = reused.size;
    j.reusedBytes = j.totalBytes - todo.reduce((a, i) => a + i.file.size, 0);
    j.uploadFiles = todo.length;
    j.uploadBytes = todo.reduce((a, i) => a + i.file.size, 0);

    // 2. Upload changed and new files, a few at a time.
    j.phase = 'uploading';
    j.uploadStarted = performance.now();
    emit();
    let next = 0;
    const worker = async () => {
      while (next < todo.length && !j.cancelled && !j.error) {
        const it = todo[next++];
        if (sealer) await sealOne(j, sealer, it);
        else await uploadWithRetry(j, it);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (sealer && !j.error && !j.cancelled) await sealer.flush();
    if (j.error) throw j.error;
    if (j.cancelled) throw new ApiError(0, 'cancelled');

    // 3. Seal the backup.
    j.phase = 'finishing';
    emit();
    j.result = await api('POST', `/api/snapshots/${snapshot.id}/finish`);
    j.phase = 'done';
  } catch (e) {
    for (const x of j.xhrs) x.abort();
    j.phase = j.cancelled ? 'cancelled' : 'error';
    j.error = j.cancelled ? null : e;
    // Remove the partial backup so it doesn't hold space.
    if (j.snapshotId) api('DELETE', `/api/snapshots/${j.snapshotId}`).catch(() => {});
  }
  emit();
  return j;
}

export function cancelJob() {
  if (!job) return;
  job.cancelled = true;
  job.abort?.abort();
  for (const x of job.xhrs) x.abort();
  emit();
}

// Encrypted: chunk, compress and seal on this device, upload only pieces the server lacks.
async function sealOne(j, sealer, it) {
  const key = it.path;
  j.current = [...j.current.filter((p) => p !== key), key].slice(-CONCURRENCY);
  emit();
  try {
    await sealer.add({ path: it.path, size: it.file.size, mtime: it.file.lastModified, open: () => readFile(it.file) });
    j.filesDone++;
  } catch (e) {
    if (!j.cancelled && !j.error) j.error = e.cancelled ? null : e;
    if (e.name === 'NotReadableError' || e.name === 'NotFoundError') j.error = new Error(`Couldn’t read ${it.path}. It may have been moved or deleted.`);
  } finally {
    j.current = j.current.filter((p) => p !== key);
    emit();
  }
}

async function uploadWithRetry(j, it) {
  for (let attempt = 0; ; attempt++) {
    try {
      await uploadOne(j, it);
      if (j.waiting) { j.waiting = null; emit(); }
      return;
    } catch (e) {
      // The founders' computers are catching up: hold this file and send it again.
      if (e.status === 503 && e.data?.waiting && !j.cancelled) {
        j.waiting = e.message;
        emit();
        try { await waitFor((e.data.retryAfter || 15) * 1000, j.abort.signal); } catch { return; }
        attempt = -1;
        continue;
      }
      const retryable = e.status === 0 && !j.cancelled;
      if (!retryable || attempt >= 2) {
        if (!j.cancelled && !j.error) j.error = e;
        return;
      }
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}

function uploadOne(j, it) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const key = it.path;
    j.xhrs.add(xhr);
    j.current = [...j.current.filter((p) => p !== key), key].slice(-CONCURRENCY);
    xhr.open('PUT', `/api/snapshots/${j.snapshotId}/files?path=${encodeURIComponent(it.path)}&mtime=${Math.round(it.file.lastModified)}`);
    xhr.setRequestHeader('X-Requested-With', 'BackupBuddy');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { j.inflight.set(key, e.loaded); emit(); };
    const done = () => { j.xhrs.delete(xhr); j.inflight.delete(key); j.current = j.current.filter((p) => p !== key); };
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) {
        j.filesDone++;
        j.doneBytes += it.file.size;
        emit();
        resolve();
      } else {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* keep default */ }
        reject(new ApiError(xhr.status, data.error || `Upload failed (${xhr.status}).`, data));
      }
      emit();
    };
    xhr.onerror = () => { done(); reject(new ApiError(0, `Network error while uploading ${it.path}.`)); };
    xhr.onabort = () => { done(); reject(new ApiError(0, 'cancelled')); };
    xhr.send(it.file);
  });
}
