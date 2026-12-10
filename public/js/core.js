// Shared helpers: API calls, safe HTML templating, formatting, icons, modals, toasts.

export class ApiError extends Error {
  constructor(status, message, data) { super(message); this.status = status; this.data = data; }
}

export let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };

// A pod's encryption keys are tied to its original id. A pod recovered onto a new server
// (server-network pods) has a new id there, so the server tells us which id the keys use.
export const keyScopes = new Map();
function noteScopes(data) {
  const note = (p) => { if (p && p.id != null && p.keyScope != null) keyScopes.set(Number(p.id), Number(p.keyScope)); };
  note(data?.pod);
  if (Array.isArray(data?.pods)) data.pods.forEach(note);
}

export async function api(method, path, body, { signal } = {}) {
  const opts = { method, headers: { 'X-Requested-With': 'BackupBuddy' }, signal };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    if (signal?.aborted) throw new ApiError(0, 'cancelled');
    throw new ApiError(0, 'Can’t reach the Backup Buddy server. Check your connection.');
  }
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/auth/login') onUnauthorized();
    throw new ApiError(res.status, data.error || `Request failed (${res.status}).`, data);
  }
  noteScopes(data);
  return data;
}

// Transport for the shared encrypted engine (see ebackup.js). Retries network blips.
// onWait(message | null) reports when the server asks us to hold on (its relay space for
// the founders' computers is full) and when we carry on.
export function makeTransport(signal, onWait = () => {}) {
  const retry = async (fn) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fn();
        onWait(null);
        return r;
      } catch (e) {
        if (signal?.aborted) throw new ApiError(0, 'cancelled');
        if (e.status === 503 && e.data?.waiting) {
          onWait(e.message);
          await waitFor((e.data.retryAfter || 15) * 1000, signal);
          attempt = -1;
          continue;
        }
        if (e.status !== 0 || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  };
  const raw = async (method, path, body, headers = {}) => {
    let res;
    try {
      res = await fetch(path, { method, body, signal, headers: { 'X-Requested-With': 'BackupBuddy', ...headers } });
    } catch {
      throw new ApiError(0, signal?.aborted ? 'cancelled' : 'Network error. Retrying…');
    }
    if (!res.ok) {
      let data = {};
      try { data = await res.json(); } catch { /* empty */ }
      throw new ApiError(res.status, data.error || `Request failed (${res.status}).`, data);
    }
    return res;
  };
  return {
    json: (method, path, body) => retry(() => api(method, path, body, { signal })),
    putBytes: (path, bytes, headers) => retry(async () => (await raw('PUT', path, bytes, { 'Content-Type': 'application/octet-stream', ...headers })).json()),
    getBytes: (path) => retry(async () => new Uint8Array(await (await raw('GET', path)).arrayBuffer())),
  };
}

export function waitFor(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new ApiError(0, 'cancelled')); }, { once: true });
  });
}

// ---- safe templating -------------------------------------------------------------------
// html`<p>${userText}</p>` escapes interpolations; raw(str) and nested html`` are trusted.

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(String(s));
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const part = (v) => {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(part).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
};
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += part(vals[i]) + strings[i + 1];
  return new Raw(out);
}

// Inline style attributes are blocked by our CSP, so widths/colours are set after render.
export function hydrate(root) {
  // Every password field gets a show/hide toggle.
  root.querySelectorAll('input[type="password"]:not([data-pw])').forEach((input) => {
    input.dataset.pw = '1';
    const wrap = document.createElement('div');
    wrap.className = 'pw-wrap';
    input.replaceWith(wrap);
    wrap.appendChild(input);
    wrap.insertAdjacentHTML('beforeend', String(html`<button type="button" class="btn ghost icon sm reveal" data-action="reveal" aria-label="Show password" title="Show">${icon('eye')}</button>`));
  });
  root.querySelectorAll('[data-pct]').forEach((el) => { el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.pct)))}%`; });
  root.querySelectorAll('[data-bg]').forEach((el) => { el.style.background = el.dataset.bg; });
  root.querySelectorAll('[data-dash]').forEach((el) => {
    const [len, off] = el.dataset.dash.split(',');
    el.style.strokeDasharray = len;
    el.style.strokeDashoffset = off;
  });
}

// ---- formatting ------------------------------------------------------------------------

export function bytes(n, digits) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(digits ?? (n < 10 ? 1 : 0))} ${u[i]}`;
}
export const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);
// Never round a sliver of usage down to "0%", or an almost-full pod up to "100%".
export const pctLabel = (a, b) => {
  const p = pct(a, b);
  if (p > 0 && p < 1) return '<1%';
  if (p > 99 && p < 100) return '99%';
  return `${Math.round(p)}%`;
};
export const plural = (n, word, many = `${word}s`) => `${Number(n).toLocaleString()} ${n === 1 ? word : many}`;

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function ago(ms) {
  if (!ms) return 'never';
  const s = (ms - Date.now()) / 1000;
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, sec] of units) if (Math.abs(s) >= sec) return rtf.format(Math.round(s / sec), u);
  return 'just now';
}
export const dateTime = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
export const dateOnly = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');
export function duration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '…';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
}

const COLORS = ['#0e8a7e', '#5b5bd6', '#d97706', '#db2777', '#16a34a', '#7c3aed', '#dc2626', '#0891b2', '#65a30d', '#c2410c'];
export const colorFor = (id) => COLORS[(Number(id) || 0) % COLORS.length];
export const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
export const avatar = (u, cls = '') => html`<span class="avatar ${cls}" data-bg="${colorFor(u.id)}" title="${u.name}">${initials(u.name)}</span>`;

// ---- icons (Lucide-style strokes) -------------------------------------------------------

const P = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><path d="M14 2v6h6"/>',
  trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  compare: '<path d="M16 3h5v5M8 21H3v-5M21 3l-7 7M3 21l7-7"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65M22 12.65l-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  terminal: '<path d="m4 17 6-6-6-6M12 19h8"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  hdd: '<path d="M22 12H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11zM6 16h.01M10 16h.01"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>',
  door: '<path d="M18 20V6a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v14M2 20h20M14 12v.01"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  'eye-off': '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/>',
  share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98M15.41 6.51l-6.82 3.98"/>',
  sparkle: '<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
};
export const icon = (name, cls = '') => raw(`<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ''}</svg>`);

export function ring(used, cap, size = 64) {
  const p = Math.min(100, pct(used, cap));
  const r = 26;
  const c = 2 * Math.PI * r;
  const cls = p >= 95 ? 'danger' : p >= 80 ? 'warn' : '';
  const label = pctLabel(Math.min(used, cap), cap);
  // Draw slivers as a short flat-ended segment: round caps look like a stray dot, 1px like a glitch.
  return html`<svg class="ring ${cls}" viewBox="0 0 64 64" width="${size}" height="${size}" role="img" aria-label="${label} used">
    <circle class="track" cx="32" cy="32" r="${r}"/>
    ${p > 0 ? html`<circle class="fill ${p < 3 ? 'flat' : ''}" cx="32" cy="32" r="${r}" data-dash="${c},${c * (1 - Math.max(p, 2.5) / 100)}"/>` : ''}
    <text x="32" y="32">${label}</text></svg>`;
}

export const usageClass = (used, cap) => { const p = pct(used, cap); return p >= 95 ? 'danger' : p >= 80 ? 'warn' : ''; };

// ---- size input ------------------------------------------------------------------------

const UNITS = { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
export function sizeInput(name, value, { min = 0 } = {}) {
  let unit = 'GB';
  if (value && value < UNITS.GB) unit = 'MB';
  else if (value && value >= UNITS.TB && value % UNITS.TB === 0) unit = 'TB';
  const num = value ? +(value / UNITS[unit]).toFixed(2) : '';
  return html`<div class="size-input">
    <input type="number" name="${name}" min="${min}" step="any" value="${num}" required>
    <select name="${name}__unit">${Object.keys(UNITS).map((u) => html`<option ${u === unit ? 'selected' : ''}>${u}</option>`)}</select>
  </div>`;
}
export const readSize = (data, name) => {
  const v = parseFloat(data[name]);
  return Number.isFinite(v) ? Math.round(v * UNITS[data[`${name}__unit`] || 'GB']) : null;
};

// ---- toasts ----------------------------------------------------------------------------

export function toast(message, type = 'info') {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = String(html`${icon(type === 'error' ? 'alert' : 'check')}<span>${message}</span>`);
  box.appendChild(el);
  setTimeout(() => { el.remove(); }, type === 'error' ? 6000 : 3500);
}
export const toastError = (e) => toast(e?.message || String(e), 'error');

export async function copyText(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} to clipboard`);
  } catch {
    window.prompt('Copy this:', text);
  }
}

// ---- event delegation, views and modals ------------------------------------------------

const handlerStack = []; // [{ root, actions, forms }], modals on top of the page view
export function pushHandlers(h) { handlerStack.push(h); }
export function setPageHandlers(h) {
  const modalsOpen = handlerStack.filter((x) => x.modal);
  handlerStack.length = 0;
  handlerStack.push(h, ...modalsOpen);
}
export function findHandler(kind, name) {
  for (let i = handlerStack.length - 1; i >= 0; i--) {
    const h = handlerStack[i];
    if (h[kind] && h[kind][name]) return h[kind][name];
    if (h.modal) break; // modals don't fall through to the page
  }
  return globalHandlers[kind]?.[name];
}
export const globalHandlers = { actions: {}, forms: {} };

export function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else out[el.name] = el.value;
  }
  return out;
}

async function runBusy(btn, fn) {
  if (btn) { btn.disabled = true; btn.dataset.label = btn.innerHTML; btn.innerHTML = '<span class="spinner"></span>'; }
  try { return await fn(); } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = btn.dataset.label; }
  }
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  // A real link, menu or form control inside a clickable row keeps its own behaviour.
  const inner = e.target.closest('a[href], .menu-wrap, input, select, textarea');
  if (inner && inner !== el && el.contains(inner)) return;
  const fn = findHandler('actions', el.dataset.action);
  if (!fn) return;
  e.preventDefault();
  try { await fn(el, e); } catch (err) { toastError(err); }
});

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const fn = findHandler('forms', form.dataset.form);
  if (!fn) return;
  const err = form.querySelector('.form-error');
  if (err) err.remove();
  const btn = form.querySelector('button[type="submit"]');
  try {
    await runBusy(btn, () => fn(formData(form), form));
  } catch (ex) {
    const box = document.createElement('div');
    box.className = 'form-error';
    box.textContent = ex.message;
    (form.querySelector('.modal-foot') || btn || form.lastElementChild)?.before(box);
  }
});

// Live inputs (search boxes, toggles): data-input="name" → handlers.inputs[name](el, e)
for (const type of ['input', 'change']) {
  document.addEventListener(type, (e) => {
    const el = e.target.closest(`[data-${type}]`);
    if (!el) return;
    const fn = findHandler(type === 'input' ? 'inputs' : 'changes', el.dataset[type]);
    if (fn) Promise.resolve(fn(el, e)).catch(toastError);
  });
}

// Clickable rows are focusable; Enter or Space activates them like a button.
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.matches?.('[data-action][tabindex]')) return;
  e.preventDefault();
  e.target.click();
});

// Close menus when clicking elsewhere.
document.addEventListener('click', (e) => {
  document.querySelectorAll('.menu').forEach((m) => { if (!m.parentElement.contains(e.target)) m.classList.add('hidden'); });
});

export function modal(content, { actions = {}, forms = {}, inputs = {}, changes = {}, wide = false, onClose, onMount } = {}) {
  const back = document.createElement('div');
  back.className = 'modal-backdrop';
  back.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${content}</div>`;
  document.body.appendChild(back);
  hydrate(back);
  const h = { modal: true, root: back, actions: { ...actions, 'close-modal': () => close() }, forms, inputs, changes };
  pushHandlers(h);
  const close = () => {
    const i = handlerStack.indexOf(h);
    if (i >= 0) handlerStack.splice(i, 1);
    back.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = (e) => { if (e.key === 'Escape' && handlerStack.at(-1) === h) close(); };
  document.addEventListener('keydown', onKey);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  const first = back.querySelector('input:not([type=hidden]), select, textarea');
  if (first) setTimeout(() => first.focus(), 30);
  // `handlers` lets multi-step dialogs register actions/forms for later steps.
  const m = { el: back, close, handlers: h, set(htmlStr) { back.firstElementChild.innerHTML = String(htmlStr); hydrate(back); } };
  onMount?.(m);
  return m;
}

export const modalHead = (title) => html`<div class="modal-head"><h2>${title}</h2><button class="btn ghost icon" data-action="close-modal" aria-label="Close">${icon('x')}</button></div>`;

export function confirmDialog({ title, body, confirm = 'Confirm', danger = false, typeToConfirm }) {
  return new Promise((resolve) => {
    let done = false;
    const m = modal(String(html`${modalHead(title)}
      <form class="modal-body" data-form="confirm">
        <div class="muted">${body}</div>
        ${typeToConfirm ? html`<label class="field">Type <code>${typeToConfirm}</code> to confirm<input type="text" name="typed" autocomplete="off" required></label>` : ''}
        <div class="modal-foot">
          <button type="button" class="btn" data-action="close-modal">Cancel</button>
          <button type="submit" class="btn ${danger ? 'danger solid' : 'primary'}">${confirm}</button>
        </div>
      </form>`), {
      forms: {
        confirm: (d) => {
          if (typeToConfirm && d.typed !== typeToConfirm) throw new Error('That doesn’t match.');
          done = true;
          m.close();
          resolve(typeToConfirm ? d.typed : true);
        },
      },
      onClose: () => { if (!done) resolve(false); },
    });
  });
}

export function toggleMenu(btn) {
  const menu = btn.parentElement.querySelector('.menu');
  const open = menu.classList.contains('hidden');
  document.querySelectorAll('.menu').forEach((m) => m.classList.add('hidden'));
  if (open) menu.classList.remove('hidden');
}
globalHandlers.actions['toggle-menu'] = (el) => toggleMenu(el);
globalHandlers.actions.reveal = (el) => {
  const input = el.parentElement.querySelector('input');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  el.innerHTML = String(icon(show ? 'eye-off' : 'eye'));
  el.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  input.focus();
};
