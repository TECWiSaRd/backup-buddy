// Restoring end-to-end encrypted backups happens on this device: pieces are downloaded,
// authenticated and decrypted here, then saved as a file or a zip.

import { html, bytes, duration, modal, modalHead, makeTransport, toast, api } from './core.js';
import { readSealedFile, deepVerify } from './ebackup.js';
import { ZipWriter } from './zip.js';
import { getKeyring } from './keystore.js';

// Where to write: straight to disk where the browser allows it (no memory limit), otherwise
// into a Blob that is downloaded at the end.
async function openTarget(suggestedName, mime) {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName });
      const w = await handle.createWritable();
      return { write: (b) => w.write(b), close: () => w.close(), abort: () => w.abort().catch(() => {}), streamed: true };
    } catch (e) {
      if (e.name === 'AbortError') return null; // user closed the picker
      // SecurityError etc. (e.g. lost user activation): fall back to a Blob download.
    }
  }
  const parts = [];
  return {
    write: (b) => { parts.push(b); },
    close: () => {
      const url = URL.createObjectURL(new Blob(parts, { type: mime }));
      const a = Object.assign(document.createElement('a'), { href: url, download: suggestedName });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    abort: () => { parts.length = 0; },
    streamed: false,
  };
}

function progressModal(title, total) {
  const abort = new AbortController();
  const start = performance.now();
  let done = 0;
  let raf = 0;
  const m = modal(String(html`${modalHead(title)}<div class="modal-body">
    <div class="row"><span class="spinner"></span><span id="rp-label">Downloading and decrypting on this device…</span></div>
    <div class="bar"><span id="rp-bar" data-pct="0"></span></div>
    <div class="upload-stats" id="rp-stats"></div>
    <div class="modal-foot"><button class="btn danger" data-action="close-modal">Cancel</button></div></div>`), {
    onClose: () => abort.abort(),
  });
  const paint = () => {
    raf = 0;
    const el = m.el.querySelector('#rp-bar');
    if (!el) return;
    const p = total ? (done / total) * 100 : 0;
    el.style.width = `${Math.min(100, p)}%`;
    const secs = (performance.now() - start) / 1000;
    const speed = secs > 0.5 ? done / secs : 0;
    m.el.querySelector('#rp-stats').textContent = `${bytes(done)} of ${bytes(total)}${speed ? ` · ${bytes(speed)}/s · ${duration((total - done) / speed)} left` : ''}`;
  };
  return {
    signal: abort.signal,
    add(n) { done += n; if (!raf) raf = requestAnimationFrame(paint); },
    finish() { m.close(); },
    m,
  };
}

const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '-').slice(0, 120) || 'backup';

async function run(title, total, suggestedName, mime, produce) {
  if (!getKeyring()) throw new Error('Unlock your encryption key first.');
  const target = await openTarget(suggestedName, mime);
  if (!target) return false;
  const ui = progressModal(title, total);
  const transport = makeTransport(ui.signal);
  try {
    await produce({ transport, write: async (b) => { if (ui.signal.aborted) throw new Error('cancelled'); await target.write(b); }, progress: (n) => ui.add(n) });
    await target.close();
    ui.finish();
    toast(target.streamed ? `Saved ${suggestedName}` : `${suggestedName} is downloading`);
    return true;
  } catch (e) {
    const cancelled = ui.signal.aborted || e.message === 'cancelled';
    await target.abort();
    ui.finish();
    if (cancelled) { toast('Restore cancelled'); return false; }
    throw e;
  }
}

export async function downloadSealedFile({ podId, snapshotId, file }) {
  const keys = await getKeyring().pod(podId);
  const name = file.realPath.split('/').pop();
  return run(`Restoring ${name}`, file.size, name, 'application/octet-stream', async ({ transport, write, progress }) => {
    for await (const c of readSealedFile({ transport, keys, snapshotId, fileId: file.id })) {
      await write(c);
      progress(c.length);
    }
  });
}

export async function downloadSealedZip({ podId, snapshotId, files, zipName, stripPrefix = '' }) {
  const keys = await getKeyring().pod(podId);
  const total = files.reduce((a, f) => a + f.size, 0);
  if (total > 2 * 1024 ** 3 && typeof window.showSaveFilePicker !== 'function') {
    toast('Large restore: this browser keeps it in memory until done. For very big backups the CLI is faster.', 'info');
  }
  return run(`Restoring ${plural(files.length)}`, total, `${safeName(zipName)}.zip`, 'application/zip', async ({ transport, write, progress }) => {
    const zip = new ZipWriter(write);
    for (const f of files) {
      const data = (async function* () {
        for await (const c of readSealedFile({ transport, keys, snapshotId, fileId: f.id })) { progress(c.length); yield c; }
      })();
      await zip.addFile(f.realPath.slice(stripPrefix.length), f.size, null, f.mtime, data);
    }
    await zip.finish();
  });
}

const plural = (n) => `${n.toLocaleString()} file${n === 1 ? '' : 's'}`;

// Full cryptographic check of an encrypted backup, on this device.
export async function deepVerifySnapshot({ podId, snapshot, files }) {
  const keys = await getKeyring().pod(podId);
  const total = files.reduce((a, f) => a + f.size, 0);
  const ui = progressModal('Verifying on this device', total);
  ui.m.el.querySelector('#rp-label').textContent = 'Downloading every piece, checking its authentication tag and fingerprint…';
  try {
    const r = await deepVerify({ transport: makeTransport(ui.signal), keys, snapshotId: snapshot.id, files, onProgress: (n) => ui.add(n), isCancelled: () => ui.signal.aborted });
    ui.finish();
    await api('POST', `/api/snapshots/${snapshot.id}/verify-report`, { ok: r.ok, errorCount: r.errorCount });
    return r;
  } catch (e) {
    const cancelled = e.cancelled || ui.signal.aborted;
    ui.finish();
    if (cancelled) return null;
    throw e;
  }
}
