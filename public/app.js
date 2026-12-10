import {
  api, html, raw, hydrate, bytes, pct, pctLabel, plural, ago, dateTime, dateOnly, duration, colorFor, avatar, icon, ring,
  usageClass, sizeInput, readSize, toast, toastError, copyText, setPageHandlers, modal, modalHead, confirmDialog,
  setUnauthorizedHandler, globalHandlers,
} from './js/core.js';
import * as up from './js/upload.js';
import * as ks from './js/keystore.js';
import { keyPill, openUnlock, openSetup, encryptionCard, encryptionActions } from './js/encryption-ui.js';
import { downloadSealedFile, downloadSealedZip, deepVerifySnapshot } from './js/restore.js';
import { openNames } from './js/ebackup.js';

const app = document.getElementById('app');
let me = null;
let renderSeq = 0;
const GB = 1024 ** 3;
const STALE_MS = 7 * 86400e3;
const isStale = (ms) => !!ms && Date.now() - ms > STALE_MS;

// The system share sheet (phones, Safari, Edge) when the browser has one.
const shareButton = (url, text) => (navigator.share
  ? html`<button type="button" class="btn sm" data-action="share" data-url="${url}" data-text="${text}">${icon('share')} Share…</button>` : '');
globalHandlers.actions.share = async (el) => {
  try {
    await navigator.share({ title: 'Backup Buddy invite', text: el.dataset.text, url: el.dataset.url });
  } catch (e) {
    if (e.name !== 'AbortError') await copyText(el.dataset.url, 'Link copied');
  }
};

setUnauthorizedHandler(() => {
  me = null;
  if (!/^#\/(login|register)/.test(location.hash)) go('#/login');
});

const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };

// ---- theme -----------------------------------------------------------------------------

const getTheme = () => localStorage.getItem('bb-theme') || 'auto';
function applyTheme() {
  const t = getTheme();
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
globalHandlers.actions['toggle-theme'] = () => {
  const dark = document.documentElement.dataset.theme === 'dark';
  localStorage.setItem('bb-theme', dark ? 'light' : 'dark');
  applyTheme();
  render();
};

// ---- shell -----------------------------------------------------------------------------

function uploadPill() {
  const j = up.currentJob();
  if (!j) return '';
  const p = up.jobProgress(j);
  const label = { starting: 'Starting backup…', checking: 'Checking files…', uploading: `Backing up ${Math.floor(p.pct)}%`, finishing: 'Finishing…', done: 'Backup complete', error: 'Backup failed', cancelled: 'Backup cancelled' }[j.phase];
  return html`<a class="upload-pill" href="#/pods/${j.podId}" title="${label}">${j.phase === 'done' ? icon('check') : ['error', 'cancelled'].includes(j.phase) ? icon('alert') : raw('<span class="spinner"></span>')}<span class="pill-text">${label}</span></a>`;
}

// Show backup progress in the tab title, so it's visible from other tabs.
const TITLE = document.title;
function paintTitle() {
  const j = up.currentJob();
  let prefix = '';
  if (up.jobRunning()) prefix = j.phase === 'uploading' ? `${Math.floor(up.jobProgress(j).pct)}% · ` : '… ';
  else if (j && document.hidden) prefix = j.phase === 'done' ? '✓ Done · ' : '⚠ ';
  document.title = prefix + TITLE;
}
document.addEventListener('visibilitychange', paintTitle);

function shell(content, active) {
  const dark = document.documentElement.dataset.theme === 'dark';
  return html`
  <header class="topbar">
    <a class="logo" href="#/" aria-label="Backup Buddy home"><img class="logo-mark" src="/icon.svg" alt=""><span class="logo-text">Backup Buddy</span></a>
    <nav>
      <a href="#/" class="${active === 'pods' ? 'on' : ''}">Pods</a>
      <a href="#/settings" class="${active === 'settings' ? 'on' : ''}">Settings</a>
    </nav>
    <div class="spacer"></div>
    <span id="key-pill">${keyPill(me)}</span>
    <span id="upload-pill">${uploadPill()}</span>
    <button class="btn ghost icon" data-action="toggle-theme" title="Switch to ${dark ? 'light' : 'dark'} mode" aria-label="Toggle dark mode">${icon(dark ? 'sun' : 'moon')}</button>
    <div class="menu-wrap">
      <button class="btn ghost icon" data-action="toggle-menu" aria-label="Account menu">${avatar(me, 'sm')}</button>
      <div class="menu hidden">
        <div class="menu-head"><div class="strong">${me.name}</div><div class="ellipsis">${me.email}</div></div>
        <hr>
        <a href="#/settings">${icon('user')} Account settings</a>
        <a href="#/settings">${icon('key')} API tokens & CLI</a>
        <hr>
        <button data-action="logout">${icon('logout')} Sign out</button>
      </div>
    </div>
  </header>
  <main>${content}</main>`;
}

function mount(seq, content, handlers = {}, active = 'pods') {
  if (seq !== renderSeq) return false;
  app.innerHTML = String(shell(content, active));
  hydrate(app);
  setPageHandlers({ actions: {}, forms: {}, inputs: {}, changes: {}, ...handlers });
  handlers.onMount?.();
  return true;
}

globalHandlers.actions.logout = async () => {
  await api('POST', '/api/auth/logout');
  me = null;
  go('#/login');
};

globalHandlers.actions['unlock-key'] = () => openUnlock();
globalHandlers.actions['lock-key'] = () => { ks.lock(); toast('Encryption key locked'); };
ks.onKeyChange(() => {
  const pill = document.getElementById('key-pill');
  if (pill) pill.innerHTML = String(keyPill(me));
  if (/\/backups\/|#\/settings/.test(location.hash)) render();
  else repaintUpload();
});

up.onJobChange((j) => {
  paintTitle();
  const pill = document.getElementById('upload-pill');
  if (pill) { pill.innerHTML = String(uploadPill()); }
  // With no job to show, leave a half-filled backup form alone.
  if (j || !selection) repaintUpload();
  if (j && j.phase === 'done' && !j.announced) {
    j.announced = true;
    toast(`Backup “${j.name}” is safe in ${j.podName}`);
    if (location.hash.startsWith(`#/pods/${j.podId}`) && !location.hash.includes('/backups/')) refreshPod();
  }
});

// ---- router ----------------------------------------------------------------------------

// A thin bar appears at the top if a page takes more than a moment to load.
const routeBar = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'route-bar' }));
let loading = 0;
let barTimer = 0;
let pageKey = '';

async function render() {
  if (!loading++) barTimer = setTimeout(() => { routeBar.className = 'route-bar on'; }, 150);
  try {
    await route(++renderSeq);
  } finally {
    if (!--loading) {
      clearTimeout(barTimer);
      if (routeBar.classList.contains('on')) routeBar.className = 'route-bar done';
    }
  }
}

async function route(seq) {
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  const parts = path.split('/').filter(Boolean);
  const query = new URLSearchParams(qs || '');

  if (parts[0] === 'join' && parts[1]) {
    sessionStorage.setItem('bb-join', decodeURIComponent(parts[1]));
    go(me ? '#/' : '#/register');
    return;
  }
  if (!me) {
    try { me = (await api('GET', '/api/me')).user; } catch { me = null; }
    if (seq !== renderSeq) return;
  }
  if (!me) return viewAuth(parts[0] === 'register' ? 'register' : 'login');
  if (parts[0] === 'login' || parts[0] === 'register') return go('#/');

  // Start at the top of a new page, but not when switching tabs or refreshing in place.
  const key = parts[2] === 'backups' ? `${path}?${query.get('dir') || ''}` : parts.slice(0, 2).join('/');
  if (key !== pageKey) window.scrollTo(0, 0);
  pageKey = key;

  try {
    if (!parts.length) return await viewDashboard(seq);
    if (parts[0] === 'settings') return await viewSettings(seq);
    if (parts[0] === 'pods' && parts[1]) {
      if (parts[2] === 'backups' && parts[3]) return await viewSnapshot(seq, +parts[1], +parts[3], query);
      return await viewPod(seq, +parts[1], parts[2] || 'backups');
    }
    mount(seq, html`<div class="empty"><h2>Page not found</h2><p><a href="#/">Go to your pods</a></p></div>`);
  } catch (e) {
    if (e.status === 401) return;
    mount(seq, html`<div class="empty"><div class="art">${icon('alert')}</div><h2>Something went wrong</h2><p>${e.message}</p><p><a href="#/">Back to your pods</a></p></div>`);
  }
}
window.addEventListener('hashchange', render);
applyTheme();
render();

// ---- auth ------------------------------------------------------------------------------

function viewAuth(mode) {
  renderSeq++;
  const reg = mode === 'register';
  const pendingJoin = sessionStorage.getItem('bb-join');
  app.innerHTML = String(html`
  <div class="auth">
    <section class="auth-hero">
      <a class="logo" href="#/login"><img class="logo-mark" src="/icon.svg" alt="">Backup Buddy</a>
      <div>
        <h1>Your files, safe with people you trust.</h1>
        <p>Pair up with a buddy, pool some disk space, and invite friends and family to keep their backups there too.</p>
        <div class="auth-points">
          <div>${icon('heart')}<span><b>Two founders, one pod.</b> You and a buddy each give some space on your own computers, and every backup is kept on both.</span></div>
          <div>${icon('layers')}<span><b>Stored once, never twice.</b> Identical data across every backup and every member takes space only once.</span></div>
          <div>${icon('zap')}<span><b>Compressed automatically.</b> Documents shrink; photos and videos are left as they are, so no time is wasted.</span></div>
          <div>${icon('shield')}<span><b>Checkable.</b> Verify any backup at any time, then restore a file, a folder or everything as a zip.</span></div>
        </div>
      </div>
      <p class="small">Self-hosted · open · no cloud account needed</p>
    </section>
    <section class="auth-form">
      <form data-form="auth" autocomplete="on">
        <div>
          <h1>${reg ? 'Create your account' : 'Welcome back'}</h1>
          <p class="muted">${reg ? 'It takes less than a minute.' : 'Sign in to see your pods and backups.'}</p>
        </div>
        ${pendingJoin ? html`<div class="callout">${icon('link')}<span>You’ve been invited to a pod. ${reg ? 'Create an account' : 'Sign in'} and we’ll take you there.</span></div>` : ''}
        ${reg ? html`<label class="field">Your name<input type="text" name="name" autocomplete="name" required maxlength="60"></label>` : ''}
        <label class="field">Email<input type="email" name="email" autocomplete="email" required></label>
        <label class="field">Password${reg ? html`<span class="hint">At least 8 characters.</span>` : ''}<input type="password" name="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="${reg ? 8 : 1}"></label>
        ${reg ? html`<p class="tiny muted">Backup Buddy is free software, provided as is, without any warranty. You are responsible for your own data: keep more than one copy of anything important.</p>` : ''}
        <button type="submit" class="btn primary lg block">${reg ? 'Create account' : 'Sign in'}</button>
        <p class="muted small">${reg ? html`Already have an account? <a href="#/login">Sign in</a>` : html`New here? <a href="#/register">Create an account</a>`}</p>
      </form>
    </section>
  </div>`);
  hydrate(app);
  setPageHandlers({
    forms: {
      auth: async (d, form) => {
        let r;
        try {
          r = await api('POST', reg ? '/api/auth/register' : '/api/auth/login', d);
        } catch (e) {
          // Shared accounts: this server had its own account with this email before.
          if (e.data?.code === 'old-password' && !form.elements.oldPassword) {
            form.querySelector('button[type="submit"]').insertAdjacentHTML('beforebegin', String(html`<label class="field">Your older password on this server<span class="hint">Used to join your old account here with your shared one.</span><input type="password" name="oldPassword" autocomplete="off" required></label>`));
            hydrate(form);
            form.elements.oldPassword.focus();
          }
          throw e;
        }
        me = r.user;
        go('#/');
      },
    },
  });
  app.querySelector('input')?.focus();
}

// ---- dashboard -------------------------------------------------------------------------

const checklistKey = () => `bb-checklist-${me.id}`;

// A short, dismissible "getting started" list built from what the user has actually done.
function checklist(pods) {
  if (!pods.length || localStorage.getItem(checklistKey()) === 'hidden') return '';
  const live = pods.find((p) => p.status === 'active');
  const pending = pods.find((p) => p.status === 'pending');
  const steps = [
    { done: true, title: 'Create or join a pod' },
    { done: !!live, title: 'Get your buddy on board', hint: 'Send them the buddy code. The pod goes live when they join.', href: pending && `#/pods/${pending.id}`, cta: 'Show code' },
    { done: !!me.encryption, title: 'Turn on end-to-end encryption', hint: 'So only you can read your backups, not whoever hosts them.', action: 'setup-encryption', cta: 'Set up' },
    { done: pods.some((p) => p.myLastBackup), title: 'Make your first backup', hint: 'Drop a folder onto a live pod.', href: live && `#/pods/${live.id}`, cta: 'Back up' },
  ];
  if (steps.every((s) => s.done)) return '';
  const progress = `${steps.filter((s) => s.done).length} of ${steps.length} done`;
  if (pods.some((p) => p.role === 'founder')) {
    steps.push({ done: pods.some((p) => p.stats.members > 2), title: 'Invite friends or family (optional)', hint: 'Anyone with the invite code can keep backups in your pod.', href: live && `#/pods/${live.id}/members`, cta: 'Invite' });
  }
  return html`<div class="card checklist stack">
    <div class="row between"><div><h3>Getting started</h3><div class="tiny muted">${progress}</div></div>
      <button class="btn ghost sm" data-action="hide-checklist">Dismiss</button></div>
    <ol>${steps.map((s) => html`<li class="${s.done ? 'done' : ''}">
      <span class="tick">${s.done ? icon('check') : ''}</span>
      <div class="grow"><div class="step-title strong small">${s.title}</div>${!s.done && s.hint ? html`<div class="tiny muted">${s.hint}</div>` : ''}</div>
      ${s.done ? '' : s.action ? html`<button class="btn sm" data-action="${s.action}">${s.cta}</button>` : s.href ? html`<a class="btn sm" href="${s.href}">${s.cta}</a>` : ''}
    </li>`)}</ol>
  </div><br>`;
}

async function viewDashboard(seq) {
  const { pods, requested } = await api('GET', '/api/pods');
  const totals = pods.reduce((t, p) => ({
    protected: t.protected + p.stats.logicalBytes,
    saved: t.saved + p.stats.dedupSaved + p.stats.compressionSaved,
    mine: t.mine + p.myUsed,
  }), { protected: 0, saved: 0, mine: 0 });

  const podCard = (p) => {
    const s = p.stats;
    return html`<a class="card pod-card" href="#/pods/${p.id}">
      <div class="row">
        <div class="grow">
          <h3 class="ellipsis">${p.name}</h3>
          <div class="row wrap small">
            ${p.status === 'pending' ? html`<span class="badge warn">${icon('clock')}Waiting for buddy</span>` : html`<span class="badge ok">${icon('check')}Live</span>`}
            ${p.storage === 'network' ? html`<span class="badge brand">${icon('hdd')}Members’ servers</span>` : html`<span class="badge ${p.role === 'founder' ? 'brand' : ''}">${p.role === 'founder' ? 'Founder' : 'Member'}</span>`}
          </div>
        </div>
        ${ring(s.used, s.capacity)}
      </div>
      ${p.description ? html`<p class="muted small">${p.description}</p>` : ''}
      <div class="small muted">${bytes(s.used)} of ${bytes(s.capacity)} used · ${plural(s.members, 'member')}</div>
      <div class="row between small">
        <div class="row">${p.founders.map((f) => avatar(f, 'sm'))}<span class="muted">${p.founders.map((f) => f.name).join(' & ')}</span></div>
        <span class="${isStale(p.myLastBackup) ? 'stale' : 'faint'}">${p.myLastBackup ? `Your last backup ${ago(p.myLastBackup)}` : p.status === 'active' ? 'No backups yet' : ''}</span>
      </div>
    </a>`;
  };

  const content = html`
    <div class="page-head">
      <div class="grow">
        <h1>Hi ${me.name.split(' ')[0]} 👋</h1>
        <p>${pods.length ? 'Here are the pods you belong to.' : 'Let’s get your first pod set up.'}</p>
      </div>
      <button class="btn" data-action="join">${icon('link')} Join with a code</button>
      <button class="btn primary" data-action="create">${icon('plus')} Start a pod</button>
    </div>
    ${requested.length ? html`<div class="callout warn">${icon('clock')}<span>Waiting for a founder to approve your request to join: <b>${requested.map((r) => r.name).join(', ')}</b>.</span></div><br>` : ''}
    ${checklist(pods)}
    ${pods.length ? html`
      <div class="grid cols-4">
        <div class="card stat"><div class="label">${icon('users')}Pods</div><div class="value">${pods.length}</div><div class="sub">${pods.filter((p) => p.role === 'founder').length} as founder</div></div>
        <div class="card stat"><div class="label">${icon('shield')}Data protected</div><div class="value">${bytes(totals.protected)}</div><div class="sub">across all pods</div></div>
        <div class="card stat"><div class="label">${icon('zap')}Space saved</div><div class="value">${totals.protected ? bytes(totals.saved) : '—'}</div><div class="sub">by dedup + compression</div></div>
        <div class="card stat"><div class="label">${icon('hdd')}Your footprint</div><div class="value">${bytes(totals.mine)}</div><div class="sub">space your backups use</div></div>
      </div>
      <br>
      <div class="grid cols-3">${pods.map(podCard)}</div>` : html`
      <div class="card">
        <div class="empty">
          <svg class="art" viewBox="0 0 120 120" fill="none"><circle cx="60" cy="60" r="56" fill="var(--brand-soft)"/><path d="M38 72a14 14 0 0 1 2-27.8A19 19 0 0 1 76 46a12 12 0 0 1 0 24" stroke="var(--brand)" stroke-width="5" stroke-linecap="round"/><circle cx="48" cy="84" r="8" fill="var(--brand)"/><circle cx="70" cy="84" r="8" fill="var(--accent)"/></svg>
          <h2>Backups are better with a buddy</h2>
          <p>Start a pod and pledge some space on your own computer, then share the buddy code with someone you trust. Once they add their pledge, the pod goes live: anyone you invite can back up into it, and every backup is kept on both of your computers.</p>
          <br>
          <div class="row wrap center">
            <button class="btn primary lg" data-action="create">${icon('plus')} Start a pod</button>
            <button class="btn lg" data-action="join">${icon('link')} I have a code</button>
          </div>
        </div>
      </div>`}`;

  mount(seq, content, {
    actions: {
      create: openCreatePod,
      join: () => openJoin(),
      'setup-encryption': async () => { if (await openSetup(me, (u) => { me = u; })) render(); },
      'hide-checklist': () => { localStorage.setItem(checklistKey(), 'hidden'); render(); },
    },
    onMount: () => {
      const code = sessionStorage.getItem('bb-join');
      if (code) { sessionStorage.removeItem('bb-join'); openJoin(code); }
    },
  });
}

// This server's address as other members' servers reach it. The page's own address is a
// good guess unless it's opened on this machine only.
const guessAddress = (known) => known || (['localhost', '127.0.0.1'].includes(location.hostname) ? '' : location.origin);

async function openCreatePod() {
  const [{ disk }, netInfo] = await Promise.all([api('GET', '/api/system'), api('GET', '/api/network')]);
  const hint = (where) => (where === 'founders'
    ? 'Space on your own computer. Each backup is kept on both founders’ computers, so the pod holds as much as the smaller of your two pledges.'
    : where === 'network'
      ? 'Space for the other members’ backups, on your server or your storage server. You can back up half as much yourself: each of your backups is kept on two other members’ servers.'
      : `Space on this server, which has ${bytes(disk.free)} free. Your pledge and your buddy’s add up.`);
  const m = modal(String(html`${modalHead('Start a pod')}
    <form class="modal-body" data-form="create">
      <p class="muted">A pod is shared backup space run by two founders: you and a buddy. You’ll get a code to send them.</p>
      <label class="field">Pod name<input type="text" name="name" placeholder="e.g. Family backups" required maxlength="60"></label>
      <label class="field">Description <span class="hint">Optional. Who it’s for, house rules…</span><input type="text" name="description" maxlength="300"></label>
      <fieldset class="stack tight"><legend class="fieldset-label">Where backups are kept</legend>
        <label class="check"><input type="radio" name="storage" value="founders" checked data-input="storage-pick"><span><b>On our own computers</b> (recommended)<div class="muted small">You and your buddy each run the Backup Buddy storage app. Every backup is kept on both computers; this server only passes pieces along.</div></span></label>
        <label class="check"><input type="radio" name="storage" value="host" data-input="storage-pick"><span><b>On this server</b><div class="muted small">Everything is stored on the computer running Backup Buddy.</div></span></label>
        <label class="check"><input type="radio" name="storage" value="network" data-input="storage-pick"><span><b>On each member’s own server</b><div class="muted small">Every member runs Backup Buddy on their own server. Your backups stay on yours, and two copies of each are kept on other members’ servers. Members join with one-time invite codes.</div></span></label>
      </fieldset>
      <label class="field">Space you pledge <span class="hint" id="pledge-hint">${hint('founders')}</span>${sizeInput('allocation', 50 * GB, { min: 0 })}</label>
      <div id="network-fields" class="stack hidden">
        ${networkFields(netInfo)}
        <div class="callout">${icon('lock')}<span>Backups in these pods must be end-to-end encrypted, so other members only ever hold pieces they can’t read.</span></div>
      </div>
      <label class="check" id="encrypt-field"><input type="checkbox" name="requireEncryption" ${ks.canEncrypt() ? 'checked' : ''}><span>Only accept end-to-end encrypted backups<div class="muted small">Founders keep everyone’s backups, so this keeps them private: only each member can read their own files.</div></span></label>
      <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Create pod</button></div>
    </form>`), {
    inputs: {
      'storage-pick': (el) => {
        m.el.querySelector('#pledge-hint').textContent = hint(el.value);
        const net = el.value === 'network';
        m.el.querySelector('#network-fields').classList.toggle('hidden', !net);
        m.el.querySelector('#encrypt-field').classList.toggle('hidden', net);
        m.el.querySelector('input[name="address"]').required = net;
      },
    },
    forms: {
      create: async (d) => {
        if (d.storage === 'network' && !me.encryption) throw new Error('Set up encryption in Settings first: backups in these pods must be end-to-end encrypted.');
        const r = await api('POST', '/api/pods', { name: d.name, description: d.description, allocation: readSize(d, 'allocation'), storage: d.storage, requireEncryption: !!d.requireEncryption, address: d.address, location: d.location });
        m.close();
        if (r.recoveryKey) await showRecoveryKey(r.pod.id, r.recoveryKey, true);
        go(`#/pods/${r.pod.id}`);
      },
    },
  });
}

// Server-network pods: this server's address, and where the pledge is kept.
function networkFields(netInfo) {
  return html`<label class="field">This server’s address <span class="hint">How the other members’ servers reach this one: a Tailscale name shared with them, a Tailscale Funnel or another public https address.</span>
      <input type="url" name="address" value="${guessAddress(netInfo.address)}" placeholder="https://my-server.example.ts.net"></label>
    <fieldset class="stack tight"><legend class="fieldset-label">Where your pledge is kept</legend>
      <label class="check"><input type="radio" name="location" value="server" checked><span><b>On this server</b><div class="muted small">Other members’ pieces are stored with this server’s data.</div></span></label>
      <label class="check"><input type="radio" name="location" value="storage"><span><b>On my storage server</b><div class="muted small">Another device running the Backup Buddy storage app keeps them. This server passes them along.</div></span></label>
    </fieldset>`;
}

// Shown once after creating or joining a server-network pod, and again from Settings.
function showRecoveryKey(podId, key, first = false) {
  return new Promise((resolve) => {
    const m = modal(String(html`${modalHead('Your recovery key')}<div class="modal-body stack">
      <p>${first ? 'Save this key somewhere safe, away from this server.' : 'Keep this key somewhere safe, away from this server.'} If this server is ever lost, the key and any member’s server address bring your backups back on a new server.</p>
      <div class="code-box"><span class="code">${key}</span><button class="btn sm" data-action="copy" data-text="${key}">${icon('copy')} Copy</button></div>
      <p class="small muted">It is separate from your encryption recovery key, which you need too to read your backups.</p>
      <div class="modal-foot"><button class="btn primary" data-action="saved">I’ve saved it</button></div></div>`), {
      actions: {
        copy: (el) => copyText(el.dataset.text),
        saved: async () => { await api('POST', `/api/pods/${podId}/network/recovery-key/saved`).catch(() => {}); m.close(); },
      },
      onClose: () => resolve(),
    });
  });
}

const NETWORK_CODE = /^\s*[2-9a-z]{4}[\s-]?[2-9a-z]{4}[\s-]?[2-9a-z]{4}[\s-]?[2-9a-z]{4}\s*$/i;

async function openRecover() {
  const netInfo = await api('GET', '/api/network');
  const m = modal(String(html`${modalHead('Recover a pod on this server')}
    <form class="modal-body" data-form="recover">
      <p class="muted">Lost the server you used for a pod kept on members’ servers? Enter that pod’s recovery key and the address of any other member’s server. Your backups come back here, and their pieces are copied back from the other members.</p>
      <label class="field">Recovery key<input type="text" class="code-input" name="recoveryKey" placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" autocomplete="off" spellcheck="false" required></label>
      <label class="field">Another member’s server address<input type="url" name="memberAddress" placeholder="https://their-server.example.ts.net" required></label>
      <label class="field">This server’s address<input type="url" name="address" value="${guessAddress(netInfo.address)}" required></label>
      <label class="field">Space you pledge${sizeInput('allocation', 50 * GB)}</label>
      <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Recover</button></div>
    </form>`), {
    forms: {
      recover: async (d) => {
        const r = await api('POST', '/api/network/recover', { recoveryKey: d.recoveryKey, memberAddress: d.memberAddress, address: d.address, pledge: readSize(d, 'allocation') });
        m.close();
        toast(`Recovered ${plural(r.recovered, 'backup')}. Pieces are coming back from the other members.`);
        go(`#/pods/${r.pod.id}`);
      },
    },
  });
}

function openJoin(prefill = '') {
  const m = modal(String(html`${modalHead('Join with a code')}
    <form class="modal-body" data-form="join">
      <p class="muted">Paste the code you were sent. <b>BUDDY-</b> codes make you the second founder of a pod; <b>JOIN-</b> codes make you a member. Codes like <b>XXXX-XXXX-XXXX-XXXX</b> add this server to a pod kept on members’ own servers.</p>
      <input type="text" class="code-input" name="code" value="${prefill}" placeholder="JOIN-XXXX-XXXX" autocomplete="off" spellcheck="false" required data-input="code-typed">
      <div id="network-join" class="stack ${NETWORK_CODE.test(prefill) ? '' : 'hidden'}">
        <div class="callout">${icon('hdd')}<span>This server joins the pod. Your backups stay on it, two copies of each are kept on other members’ servers, and you pledge space for theirs. Backups must be end-to-end encrypted. The code works once.</span></div>
        <label class="field">Space you pledge <span class="hint">You can back up half as much yourself.</span>${sizeInput('pledge', 50 * GB)}</label>
        ${networkFields({ address: null })}
      </div>
      <div id="buddy-fields" class="stack ${/^\s*buddy/i.test(prefill) ? '' : 'hidden'}">
        <div class="callout">${icon('heart')}<span>You’re becoming a founder. You pledge space for the pod’s backups: on your own computer if your buddy chose that (you’ll set up the storage app next), otherwise on this server.</span></div>
        <label class="field">Space you pledge${sizeInput('allocation', 50 * GB)}</label>
      </div>
      <div class="modal-foot"><button type="button" class="btn ghost" data-action="recover">Recover a lost server…</button><span class="grow"></span><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Join pod</button></div>
    </form>`), {
    actions: { recover: () => { m.close(); openRecover(); } },
    inputs: {
      'code-typed': (el) => {
        const buddy = /^\s*buddy/i.test(el.value);
        const net = NETWORK_CODE.test(el.value);
        m.el.querySelector('#buddy-fields').classList.toggle('hidden', !buddy);
        m.el.querySelector('#network-join').classList.toggle('hidden', !net);
        m.el.querySelector('input[name="allocation"]').required = buddy;
        m.el.querySelector('input[name="pledge"]').required = net;
        m.el.querySelector('#network-join input[name="address"]').required = net;
      },
    },
    forms: {
      join: async (d) => {
        if (NETWORK_CODE.test(d.code)) {
          if (!me.encryption) throw new Error('Set up encryption in Settings first: backups in these pods must be end-to-end encrypted.');
          const r = await api('POST', '/api/network/join', { code: d.code, pledge: readSize(d, 'pledge'), address: d.address, location: d.location });
          m.close();
          await showRecoveryKey(r.pod.id, r.recoveryKey, true);
          toast('This server joined the pod.');
          go(`#/pods/${r.pod.id}`);
          return;
        }
        const buddy = /^\s*buddy/i.test(d.code);
        const r = await api('POST', '/api/join', { code: d.code, allocation: buddy ? readSize(d, 'allocation') : undefined });
        m.close();
        if (r.role === 'requested') {
          toast('Request sent. A founder needs to approve it.');
          render();
        } else {
          toast(r.role === 'founder' ? (r.storage === 'founders' ? 'The pod is live! Next, set up storage on your computer.' : 'You’re a founder now. The pod is live!') : 'Welcome to the pod!');
          go(`#/pods/${r.podId}`);
        }
      },
    },
  });
  m.el.querySelector('input[name="allocation"]').required = /^\s*buddy/i.test(prefill);
  m.el.querySelector('input[name="pledge"]').required = NETWORK_CODE.test(prefill);
  m.el.querySelector('#network-join input[name="address"]').required = NETWORK_CODE.test(prefill);
  m.el.querySelector('#network-join input[name="address"]').value = guessAddress(null);
}

// ---- pod page --------------------------------------------------------------------------

let podCache = null; // { detail, snapshots, names, events, messages }
let selection = null; // pending file selection { podId, items, excluded }
let pollTimer = null; // chat refresh, or waiting for the buddy

function refreshPod() { render(); }

async function viewPod(seq, podId, tab) {
  clearInterval(pollTimer);
  const detail = await api('GET', `/api/pods/${podId}`);
  const pod = detail.pod;
  const founder = detail.me.role === 'founder';
  const extra = {};
  if (pod.status === 'active') {
    if (tab === 'backups') Object.assign(extra, await api('GET', `/api/pods/${podId}/snapshots`));
    if (tab === 'activity') {
      const [ev, msg] = await Promise.all([api('GET', `/api/pods/${podId}/events`), api('GET', `/api/pods/${podId}/messages`)]);
      extra.events = ev.events;
      extra.messages = msg.messages;
    }
  }
  podCache = { detail, ...extra };
  const s = pod.stats;
  const requests = detail.members.filter((m) => m.role === 'requested');

  const head = html`
    <div class="crumbs"><a href="#/">Pods</a> <span>/</span> <span>${pod.name}</span></div>
    <div class="page-head">
      <div class="grow">
        <div class="row wrap"><h1>${pod.name}</h1>
          ${pod.status === 'pending' ? html`<span class="badge warn">${icon('clock')}Waiting for buddy</span>` : html`<span class="badge ok">${icon('check')}Live</span>`}
          ${pod.storage === 'network' ? '' : html`<span class="badge ${founder ? 'brand' : ''}">${founder ? 'You’re a founder' : 'Member'}</span>`}
          ${pod.requireEncryption ? html`<span class="badge accent" title="Only end-to-end encrypted backups are accepted">${icon('lock')}Encrypted only</span>` : ''}
          ${pod.storage === 'founders' ? html`<span class="badge" title="Backups are kept on both founders’ computers">${icon('hdd')}On founders’ computers</span>` : ''}
          ${pod.storage === 'network' ? html`<span class="badge" title="Every member’s backups are on their own server, with two copies on other members’ servers">${icon('hdd')}On members’ servers</span>` : ''}
          ${detail.network?.admin ? html`<span class="badge brand">Admin</span>` : ''}
        </div>
        <p>${pod.description || (detail.network ? html`${plural(detail.network.members.length, 'member')}, each with their own server · created ${dateOnly(pod.createdAt)}` : html`Run by ${pod.founders.map((f) => f.name).join(' & ')} · created ${dateOnly(pod.createdAt)}`)}</p>
      </div>
      ${pod.status === 'active' && pod.inviteCode ? html`<button class="btn" data-action="invite">${icon('users')} Invite people</button>` : ''}
      ${detail.network?.admin && detail.network.state === 'active' ? html`<button class="btn" data-action="net-invite">${icon('users')} Invite a server</button>` : ''}
    </div>`;

  if (pod.status === 'pending') {
    return mount(seq, html`${head}
      <div class="split">
        <div class="card stack lg">
          <div><h2>Waiting for your buddy</h2><p class="muted">A pod needs two founders. Send this code to the person you want to run it with.</p></div>
          <ol class="steps">
            <li class="done"><div><b>You created the pod</b><div class="muted small">and pledged ${bytes(detail.me.allocation)}.</div></div></li>
            <li><div><b>Your buddy joins with this code</b><div class="muted small">They choose “Join with a code” and add their own pledge.</div></div></li>
            <li><div><b>The pod goes live</b><div class="muted small">You both get an invite code for friends and family.</div></div></li>
          </ol>
          ${founder ? html`
            <div class="code-box"><span class="code">${pod.buddyCode}</span><button class="btn sm" data-action="copy" data-text="${pod.buddyCode}">${icon('copy')} Copy</button></div>
            <div class="row wrap">
              <button class="btn sm" data-action="copy" data-text="${location.origin}/#/join/${pod.buddyCode}" data-what="Link copied">${icon('link')} Copy invite link</button>
              ${shareButton(`${location.origin}/#/join/${pod.buddyCode}`, `Be my backup buddy! Join “${pod.name}” with the code ${pod.buddyCode}.`)}
              <button class="btn sm ghost" data-action="new-buddy-code">New code</button>
            </div>` : ''}
        </div>
        <div class="stack">
          ${pod.storage === 'founders'
            ? html`<div class="card"><h3>Your pledge</h3><p class="muted small">Space on your computer. Once your buddy joins, the pod holds as much as the smaller of your two pledges.</p><br><div class="value strong">${bytes(detail.me.allocation)}</div></div>`
            : html`<div class="card"><h3>Capacity so far</h3><p class="muted small">Grows when your buddy pledges.</p><br><div class="value strong">${bytes(s.capacity)}</div></div>`}
          ${founder ? html`<div class="card danger-zone"><h3>Changed your mind?</h3><p class="muted small">Delete this pod. Nothing has been stored yet.</p><br><button class="btn danger sm" data-action="delete-pod">${icon('trash')} Delete pod</button></div>` : ''}
        </div>
      </div>`, {
      actions: podActions(pod, detail),
      onMount: () => {
        // Flip to "Live" by itself when the buddy joins.
        pollTimer = setInterval(async () => {
          const latest = await api('GET', `/api/pods/${podId}`).catch(() => null);
          if (latest?.pod.status !== 'active') return;
          clearInterval(pollTimer);
          toast('Your buddy joined. The pod is live!');
          render();
        }, 5000);
      },
    });
  }

  const tabs = html`<div class="tabs" role="tablist">
    ${[['backups', 'Backups', 'layers'], ['members', 'Members', 'users'], ['activity', 'Activity', 'activity'], ['settings', 'Settings', 'settings']].map(([id, label, ic]) => html`
      <a href="#/pods/${podId}/${id}" class="${tab === id ? 'on' : ''}">${icon(ic)}${label}${id === 'members' && founder && requests.length ? html`<span class="count">${requests.length}</span>` : ''}</a>`)}
  </div>`;

  const usedCls = usageClass(s.used, s.capacity);
  const saved = s.dedupSaved + s.compressionSaved;
  const stats = html`<div class="grid cols-4">
    <div class="card stat row"><div class="grow"><div class="label">${icon('hdd')}Used</div><div class="value">${bytes(s.used)}</div><div class="sub">of ${bytes(s.capacity)} · ${bytes(s.free)} free</div></div>${ring(s.used, s.capacity, 56)}</div>
    <div class="card stat"><div class="label">${icon('zap')}Space saved</div><div class="value">${s.logicalBytes ? pctLabel(saved, s.logicalBytes) : '—'}</div><div class="sub">${s.logicalBytes ? `${bytes(saved)} not stored` : 'after the first backup'}</div></div>
    <div class="card stat"><div class="label">${icon('shield')}Data protected</div><div class="value">${bytes(s.logicalBytes)}</div><div class="sub">${plural(s.snapshots, 'backup')} · ${plural(s.files, 'file')}</div></div>
    ${detail.network
      ? html`<div class="card stat"><div class="label">${icon('users')}Members</div><div class="value">${detail.network.members.length}</div><div class="sub">${detail.network.settings.memberLimit ? `${bytes(detail.network.settings.memberLimit)} limit each` : 'no per-member limit'}</div></div>`
      : html`<div class="card stat"><div class="label">${icon('users')}Members</div><div class="value">${s.members}</div><div class="sub">${pod.memberQuota ? `${bytes(pod.memberQuota)} limit each` : 'no per-member limit'}</div></div>`}
  </div>`;

  const warn = usedCls ? html`<div class="callout ${usedCls}">${icon('alert')}<span>This pod is <b>${pctLabel(s.used, s.capacity)} full</b>. ${founder ? 'Consider pledging more space in Settings, or ask members to delete old backups.' : 'Delete old backups or ask a founder for more space.'}</span></div><br>` : '';

  let body;
  if (tab === 'members') body = detail.network ? tabNetworkMembers(pod, detail) : tabMembers(pod, detail);
  else if (tab === 'activity') body = tabActivity(pod, detail);
  else if (tab === 'settings') body = detail.network ? tabNetworkSettings(pod, detail) : tabSettings(pod, detail);
  else body = tabBackups(pod, detail);

  // Pledges can promise more than the disk holds; tell founders before backups start failing.
  let overcommitted = '';
  if (pod.storage === 'founders') {
    const mine = detail.storage.founders.find((f) => f.userId === detail.me.userId);
    if (founder && !mine?.lastSeen) {
      overcommitted = html`<div class="callout warn">${icon('hdd')}<span class="grow"><b>Your computer isn’t keeping this pod yet.</b> Backups are kept on both founders’ computers, so set up the storage app on yours. Until then the server holds new backups, and uploads pause when its relay space fills up.</span><button class="btn sm primary" data-action="setup-storage">Set up my computer</button></div><br>`;
    } else if (founder && mine.freeBytes != null && mine.freeBytes < detail.me.allocation - mine.heldBytes) {
      overcommitted = html`<div class="callout warn">${icon('hdd')}<span>Your storage folder’s disk on “${mine.device}” only has <b>${bytes(mine.freeBytes)}</b> free, less than the ${bytes(detail.me.allocation - mine.heldBytes)} your pledge still promises.</span></div><br>`;
    }
  } else if (pod.storage === 'network') {
    overcommitted = networkBanners(detail.network);
  } else if (founder && detail.diskFree < s.free) {
    overcommitted = html`<div class="callout warn">${icon('hdd')}<span>The server’s disk only has <b>${bytes(detail.diskFree)}</b> free, less than the ${bytes(s.free)} this pod still promises. Backups will fail when the disk fills up.</span></div><br>`;
  }

  mount(seq, html`${head}${warn}${overcommitted}${stats}<br>${tabs}${body}`, {
    actions: podActions(pod, detail),
    forms: podForms(pod, detail),
    inputs: podInputs(),
    changes: podChanges(pod),
    onMount: () => {
      if (tab === 'activity') {
        const log = document.querySelector('.chat-log');
        if (log) log.scrollTop = log.scrollHeight;
        pollTimer = setInterval(() => refreshChat(podId), 10000);
      }
    },
  });
}

window.addEventListener('hashchange', () => clearInterval(pollTimer));

// ---- backups tab -----------------------------------------------------------------------

function storageCard(pod, detail) {
  const s = pod.stats;
  const founder = detail.me.role === 'founder';
  let segments;
  if (founder) {
    segments = detail.members.filter((m) => m.used_bytes > 0).map((m) => ({ label: m.id === detail.me.userId ? `${m.name} (you)` : m.name, value: m.used_bytes, color: colorFor(m.id) }));
  } else {
    segments = [
      { label: 'Your backups', value: detail.me.usedBytes, color: colorFor(detail.me.userId) },
      { label: 'Everyone else', value: Math.max(0, s.used - detail.me.usedBytes), color: 'var(--faint)' },
    ].filter((x) => x.value > 0);
  }
  const founders = detail.members.filter((m) => m.role === 'founder');
  return html`<div class="card">
    <div class="card-head"><h3>Storage</h3><span class="muted small">${pctLabel(s.used, s.capacity)} used</span></div>
    <div class="bar lg ${usageClass(s.used, s.capacity)}">${segments.map((g) => html`<span data-pct="${pct(g.value, s.capacity)}" data-bg="${g.color}" title="${g.label}: ${bytes(g.value)}"></span>`)}</div>
    <div class="legend">${segments.map((g) => html`<span><i data-bg="${g.color}"></i>${g.label} · ${bytes(g.value)}</span>`)}<span><i data-bg="var(--card-2)"></i>Free · ${bytes(s.free)}</span></div>
    <div class="divider"></div><br>
    <div class="small muted">${pod.storage === 'founders' ? 'Every backup is kept on both founders’ computers, so capacity is the smaller pledge:' : pod.storage === 'network' ? 'Each of your backups is kept on two other members’ servers, so you can use half of your pledge:' : 'Capacity comes from the founders’ pledges:'}</div>
    <div class="stack tight mt-sm">${founders.map((f) => html`<div class="row small">${avatar(f, 'sm')}<span class="grow">${f.name}</span><span class="strong">${bytes(f.allocation)}</span></div>`)}</div>
  </div>`;
}

// Pods on the founders' computers: whose computer holds what. Every member sees it.
function computersCard(pod, detail) {
  const st = detail.storage;
  const founder = detail.me.role === 'founder';
  const mine = st.founders.find((f) => f.userId === detail.me.userId);
  return html`<div class="card stack">
    <div class="card-head"><h3>Founders’ computers</h3>${founder && mine?.lastSeen ? html`<button class="btn sm ghost" data-action="setup-storage">${icon('hdd')} Setup</button>` : ''}</div>
    ${st.founders.map((f) => {
      const state = f.online ? ['ok', 'check', 'Online'] : f.lastSeen ? ['warn', 'alert', `Offline since ${ago(f.lastSeen)}`] : ['warn', 'clock', 'Not set up yet'];
      const you = f.userId === detail.me.userId;
      return html`<div class="row small">
        <span class="feed-icon ${state[0] === 'ok' ? 'brand' : 'warn'}">${icon(state[1])}</span>
        <div class="grow"><b>${you ? 'Your computer' : `${f.name}’s computer`}</b>${f.device ? html` <span class="faint">· ${f.device}</span>` : ''}
          <div class="${state[0] === 'ok' ? 'muted' : 'stale'} tiny">${state[2]} · holds ${bytes(f.heldBytes)} of ${bytes(f.allocation)}${f.behindBytes ? ` · ${bytes(f.behindBytes)} still to copy` : f.lastSeen ? ' · up to date' : ''}</div></div>
        ${you && !f.lastSeen ? html`<button class="btn sm primary" data-action="setup-storage">Set up</button>` : ''}
      </div>`;
    })}
    ${st.relayBytes ? html`<div class="tiny muted">${bytes(st.relayBytes)} is on the server waiting to be copied${st.relayBytes >= st.relayLimit * 0.8 ? '. New uploads pause when it reaches ' + bytes(st.relayLimit) : ''}.</div>` : ''}
    <p class="tiny faint">The server only passes backups along. Founders can’t read encrypted backups.</p>
  </div>`;
}

// ---- server-network pods ---------------------------------------------------------------

const netAvatar = (m) => avatar({ id: parseInt(m.id.slice(0, 6), 16), name: m.name });

// Prominent notices: admin requests waiting for an answer, an unsaved recovery key, removal.
function networkBanners(n) {
  if (!n) return '';
  const out = [];
  if (n.state === 'removed') out.push(html`<div class="callout danger">${icon('alert')}<span><b>This server is no longer in the pod.</b> Your backups are still here, but no other member keeps copies any more. Delete the pod from Settings when you no longer need them.</span></div>`);
  if (!n.recoveryKeyShown) out.push(html`<div class="callout warn">${icon('key')}<span class="grow"><b>Save your recovery key.</b> Without it, losing this server means losing your backups in this pod.</span><button class="btn sm primary" data-action="net-recovery-key">Show it</button></div>`);
  for (const r of n.requests) {
    const when = new Date(r.decideAt) > new Date() ? `on ${dateOnly(r.decideAt)}` : 'once everyone has answered';
    const status = r.refusals.length ? `Refused by ${r.refusals.join(', ')}.` : r.waitingFor.length ? `Waiting for ${r.waitingFor.join(', ')}.` : 'Everyone approved.';
    out.push(html`<div class="callout warn">${icon('shield')}<span class="grow"><b>${r.mine ? 'You asked' : `${r.name} asked`} to become an admin.</b> It’s granted ${when} if every other member approves and no admin refuses. ${status}</span>
      ${!r.mine && !r.answered ? html`<button class="btn sm primary" data-action="net-answer" data-id="${r.id}" data-approve="1">${icon('check')} Approve</button><button class="btn sm" data-action="net-answer" data-id="${r.id}" data-approve="0">Refuse</button>` : ''}</div>`);
  }
  return out.length ? html`${out.map((b) => html`${b}<br>`)}` : '';
}

// Who keeps what: every member's server, its pledge and use, and the copies of your pieces.
function serversCard(n) {
  const c = n.copies;
  const others = n.members.filter((m) => !m.me);
  return html`<div class="card stack">
    <div class="card-head"><h3>Members’ servers</h3><a class="btn sm ghost" href="#/pods/${podCache.detail.pod.id}/members">${icon('users')} All</a></div>
    ${c.pieces ? html`<div class="small ${c.full === c.pieces ? 'muted' : 'stale'}">${c.full === c.pieces
      ? `All ${plural(c.pieces, 'piece')} of your backups have ${n.target === 1 ? 'a copy' : `${n.target} copies`} on other members’ servers.`
      : `${c.full} of ${plural(c.pieces, 'piece')} have ${n.target} copies so far. The rest are being copied.`}${c.away ? ` ${c.away} are still coming back to this server.` : ''}</div>` : ''}
    ${!others.length ? html`<div class="callout warn">${icon('alert')}<span>No other members yet, so this server holds the <b>only copy</b> of your backups. ${n.admin ? 'Invite a server to start keeping copies.' : ''}</span></div>` : ''}
    ${n.members.map((m) => {
      const state = m.me ? ['ok', 'check', 'This server'] : m.online ? ['ok', 'check', 'Online'] : m.lastSeen ? ['warn', 'alert', `Unreachable since ${ago(m.lastSeen)}${m.counted ? '' : ' · its copies are being replaced'}`] : ['warn', 'clock', 'Not reached yet'];
      return html`<div class="row small">
        <span class="feed-icon ${state[0] === 'ok' ? 'brand' : 'warn'}">${icon(state[1])}</span>
        <div class="grow"><b>${m.me ? 'Your server' : `${m.name}’s server`}</b>${m.admin ? html` <span class="badge sm">Admin</span>` : ''}
          <div class="${state[0] === 'ok' ? 'muted' : 'stale'} tiny">${state[2]} · keeps ${bytes(m.held)} of ${bytes(m.pledge)} pledged${m.location === 'storage' ? ' on a storage server' : ''} · own backups ${bytes(m.stored)}${!m.me && m.holdsForMe ? ` · ${bytes(m.holdsForMe)} of yours` : ''}</div></div>
      </div>`;
    })}
    <p class="tiny faint">Backups here are end-to-end encrypted: other members hold pieces they can’t read.</p>
  </div>`;
}

function tabNetworkMembers(pod, detail) {
  const n = detail.network;
  const me = n.members.find((m) => m.me);
  return html`<div class="split">
    <div class="card pad-0">
      <div class="card-head pad-head"><h3>${plural(n.members.length, 'member')}</h3></div>
      <div class="list">${n.members.map((m) => html`<div class="list-item">
        ${netAvatar(m)}
        <div class="grow ellipsis">
          <div class="row wrap"><span class="strong">${m.name}${m.me ? ' (you)' : ''}</span>${m.admin ? html`<span class="badge brand">Admin</span>` : ''}${m.me || m.online ? '' : html`<span class="badge warn">Unreachable</span>`}</div>
          <div class="meta ellipsis">${[`pledged ${bytes(m.pledge)}`, `keeps ${bytes(m.held)} for others`, `own backups ${bytes(m.stored)}`, m.address].filter(Boolean).join(' · ')}</div>
          <div class="row mt-xs"><div class="bar thin grow"><span data-pct="${pct(m.held, m.pledge)}" data-bg="${colorFor(parseInt(m.id.slice(0, 6), 16))}"></span></div><span class="tiny muted">${pctLabel(m.held, m.pledge || 1)} of pledge in use</span></div>
        </div>
        ${n.admin && !m.me && n.state === 'active' ? html`
          <button class="btn sm ghost" data-action="net-admin" data-id="${m.id}" data-admin="${m.admin ? 0 : 1}">${m.admin ? 'Remove admin' : 'Make admin'}</button>
          <button class="btn sm ghost danger" data-action="net-remove" data-id="${m.id}" data-name="${m.name}">Remove</button>` : ''}
      </div>`)}</div>
    </div>
    <div class="stack">
      ${n.admin ? html`<div class="card stack">
        <div><h3>Invite a server</h3><p class="muted small">Each new member needs their own one-time code. It works once and expires after 7 days. Their server must be able to reach this one.</p></div>
        <div><button class="btn primary" data-action="net-invite">${icon('key')} Create an invite code</button></div>
        ${n.invites.length ? html`<div class="stack tight">${n.invites.map((i) => html`<div class="row small"><span class="grow">${i.usedAt ? html`Used by <b>${i.usedName}</b> ${ago(i.usedAt)}` : `Unused · expires ${dateOnly(i.expiresAt)}`}</span>${i.usedAt ? '' : html`<button class="btn sm ghost" data-action="net-cancel-invite" data-id="${i.id}">Cancel</button>`}</div>`)}</div>` : ''}
      </div>` : html`<div class="card stack">
        <div><h3>Admins</h3><p class="muted small">Admins invite and remove members and change the pod’s settings. You can ask to become one: it’s granted after 7 days if every other member approves and no admin refuses.</p></div>
        ${n.requests.some((r) => r.mine) ? html`<div class="tiny muted">You’ve asked. See the notice above.</div>` : n.state === 'active' ? html`<div><button class="btn" data-action="net-request-admin">${icon('shield')} Ask to become an admin</button></div>` : ''}
      </div>`}
      <div class="card small"><h3>Usage</h3><p class="muted">Everyone can see every member’s usage. Each member can use as much of the others’ space as they pledge${n.settings.memberLimit ? `, up to ${bytes(n.settings.memberLimit)}` : ''}. Your pledge is ${bytes(me.pledge)}.</p></div>
    </div>
  </div>`;
}

function tabNetworkSettings(pod, detail) {
  const n = detail.network;
  const s = pod.stats;
  return html`<div class="grid cols-2">
    ${n.admin ? html`<form class="card stack" data-form="pod-details">
      <div><h3>Pod details</h3><p class="muted small">Changes reach every member’s server.</p></div>
      <label class="field">Name<input type="text" name="name" value="${pod.name}" required maxlength="60"></label>
      <div><button class="btn primary" type="submit">Save</button></div>
    </form>` : ''}
    <form class="card stack" data-form="allocation">
      <div><h3>Your pledge</h3><p class="muted small">Space for the other members’ backups. You keep ${bytes(n.members.find((m) => m.me).held)} for them now, and you can back up ${bytes(s.capacity)} yourself (${bytes(s.used)} in use). Lowering it moves pieces to members with room; if there isn’t enough room, you’re told how far it can go now.</p></div>
      <label class="field">Space you pledge${sizeInput('allocation', detail.me.allocation)}</label>
      <div><button class="btn primary" type="submit">Update pledge</button></div>
    </form>
    <div class="card stack">
      <div><h3>Where your pledge is kept</h3><p class="muted small">${n.location === 'storage' ? 'On your storage server: a device running the Backup Buddy storage app. This server passes pieces along.' : 'On this server.'}</p></div>
      <div class="row wrap">
        ${n.location === 'storage'
          ? html`<button class="btn" data-action="net-location" data-where="server">Keep it on this server</button><button class="btn ghost" data-action="setup-storage">${icon('hdd')} Storage server setup</button>`
          : html`<button class="btn" data-action="net-location" data-where="storage">${icon('hdd')} Use a storage server</button>`}
      </div>
    </div>
    ${n.admin ? html`<form class="card stack" data-form="net-rules">
      <div><h3>Rules for everyone</h3><p class="muted small">Only admins can change these. They apply on every member’s server.</p></div>
      <label class="check"><input type="checkbox" name="cleanup" ${n.settings.keepDays ? 'checked' : ''}><span>Clean up old versions<div class="muted small">Remove versions older than this many days. Pinned versions, and the newest of each backup, are always kept.</div></span></label>
      <label class="field">Days to keep<input type="number" name="keepDays" min="1" max="3650" value="${n.settings.keepDays || 30}"></label>
      <label class="check"><input type="checkbox" name="limit" ${n.settings.memberLimit ? 'checked' : ''}><span>Limit how much each member can back up<div class="muted small">On top of the usual limit of half their pledge.</div></span></label>
      <label class="field">Limit per member${sizeInput('memberLimit', n.settings.memberLimit || 10 * GB)}</label>
      <div><button class="btn primary" type="submit">Save</button></div>
    </form>` : html`<div class="card small"><h3>Rules for everyone</h3><p class="muted">${n.settings.keepDays ? `Versions older than ${n.settings.keepDays} days are removed, except pinned ones and the newest of each backup.` : 'Old versions are kept.'} ${n.settings.memberLimit ? `Each member can back up at most ${bytes(n.settings.memberLimit)}.` : ''} Admins can change this.</p></div>`}
    <form class="card stack" data-form="net-address">
      <div><h3>This server’s address</h3><p class="muted small">How the other members’ servers reach this one. If it changes, they’re told directly.</p></div>
      <label class="field">Address<input type="url" name="address" value="${n.address || guessAddress(null)}" required></label>
      <div><button class="btn primary" type="submit">Save</button></div>
    </form>
    <div class="card stack">
      <div><h3>Recovery key</h3><p class="muted small">With it and any member’s address, a new server can take this one’s place if it’s lost.</p></div>
      <div><button class="btn" data-action="net-recovery-key">${icon('key')} Show recovery key</button></div>
    </div>
    <div class="card stack danger-zone">
      <div><h3>Leave this pod</h3><p class="muted small">This server leaves the pod, the other members delete the copies they keep for you, and your backups here are deleted. This can’t be undone.</p></div>
      <div><button class="btn danger" data-action="delete-pod">${icon('door')} Leave and delete</button></div>
    </div>
  </div>`;
}

function networkActions(pod, detail) {
  const podId = pod.id;
  return {
    'net-recovery-key': async () => {
      const { recoveryKey } = await api('GET', `/api/pods/${podId}/network/recovery-key`);
      await showRecoveryKey(podId, recoveryKey);
      refreshPod();
    },
    'net-invite': async () => {
      const { code, expiresAt } = await api('POST', `/api/pods/${podId}/network/invites`);
      modal(String(html`${modalHead('Invite a server')}<div class="modal-body stack">
        <p>Send this one-time code to the new member. On their own Backup Buddy server they choose <b>Join with a code</b>. It works once and expires on ${dateOnly(expiresAt)}.</p>
        <div class="code-box"><span class="code">${code}</span><button class="btn sm" data-action="copy" data-text="${code}">${icon('copy')} Copy</button></div>
        <p class="small muted">This code is shown only now. Their server must be able to reach this one at ${detail.network.address}.</p>
        <div class="modal-foot"><button class="btn primary" data-action="close-modal">Done</button></div></div>`), { actions: { copy: (el) => copyText(el.dataset.text) }, onClose: () => refreshPod() });
    },
    'net-cancel-invite': async (el) => { await api('DELETE', `/api/pods/${podId}/network/invites/${el.dataset.id}`); toast('Invite cancelled'); refreshPod(); },
    'net-remove': async (el) => {
      if (!(await confirmDialog({ title: `Remove ${el.dataset.name}?`, body: 'Their server leaves the pod. Every member deletes the copies they keep for them, and copies of yours on their server are made again elsewhere.', confirm: 'Remove', danger: true }))) return;
      await api('DELETE', `/api/pods/${podId}/network/members/${el.dataset.id}`);
      toast(`${el.dataset.name} was removed`);
      refreshPod();
    },
    'net-admin': async (el) => { await api('PUT', `/api/pods/${podId}/network/members/${el.dataset.id}/admin`, { admin: el.dataset.admin === '1' }); refreshPod(); },
    'net-request-admin': async () => {
      if (!(await confirmDialog({ title: 'Ask to become an admin?', body: 'Every member sees your request. It’s granted after 7 days if every other member approves and no admin refuses. An admin can also approve it straight away.', confirm: 'Ask' }))) return;
      await api('POST', `/api/pods/${podId}/network/admin-requests`);
      refreshPod();
    },
    'net-answer': async (el) => { await api('POST', `/api/pods/${podId}/network/admin-requests/${el.dataset.id}`, { approve: el.dataset.approve === '1' }); refreshPod(); },
    'net-location': async (el) => {
      await api('PUT', `/api/pods/${podId}/network/location`, { location: el.dataset.where });
      if (el.dataset.where === 'storage') setupStorage('network'); else refreshPod();
    },
  };
}

function setupStorage(kind = 'founders') {
  const server = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'https://your-server-address' : location.origin;
  const intro = kind === 'network'
    ? html`<p>Your storage server is a device running the Backup Buddy storage app. It keeps the pieces other members send you and stays connected to this server, so nothing needs opening on your router.</p>
      <p class="small muted">Run it on a device that’s on most of the time, with enough free space for your pledge. The same app also keeps any pods you founded “on our own computers”.</p>`
    : html`<p>The storage app keeps <b>every pod you founded</b> on your computer and stays connected, so the server can send it new backups and fetch them back for restores. It works from anywhere, with nothing to set up on your router.</p>
      <p class="small muted">Run it on a computer that’s on most of the time, with enough free space for your pledges. Restores need at least one founder’s computer to be on.</p>`;
  const m = modal(String(html`${modalHead(kind === 'network' ? 'Set up your storage server' : 'Set up storage on your computer')}<div class="modal-body stack">
    ${intro}
    <p class="small">It signs in with an API token of its own. Create one now and you’ll get the command to paste:</p>
    <div><button class="btn primary" data-action="make-command">${icon('plus')} Create my setup command</button></div>
    <div class="modal-foot"><button class="btn" data-action="close-modal">Close</button></div></div>`), {
    wide: true,
    actions: {
      copy: (el) => copyText(el.dataset.text),
      'make-command': async () => {
        const { token } = await api('POST', '/api/tokens', { name: 'Storage app' });
        const oneLine = `curl -fsSL https://raw.githubusercontent.com/TECWiSaRd/backup-buddy/main/install.sh | BACKUP_BUDDY_STORAGE=1 BB_SERVER=${server} BB_TOKEN=${token} sh`;
        const byHand = `BB_SERVER=${server} BB_TOKEN=${token} node cli.js storage --dir ~/BackupBuddyStorage`;
        m.set(html`${modalHead('Set up storage on your computer')}<div class="modal-body stack">
          <div class="callout warn">${icon('alert')}<span>The command contains a token that is shown only once. Anyone with it can act as you, so don’t share it.</span></div>
          <div><b>Mac or Linux</b> <span class="muted small">(needs Docker; keeps running after restarts)</span></div>
          <div class="code-box sm"><span class="code">${oneLine}</span><button class="btn sm" data-action="copy" data-text="${oneLine}">${icon('copy')}</button></div>
          <p class="small muted">Your pods go in <code>~/BackupBuddyStorage</code>. Put <code>BACKUP_BUDDY_STORAGE_DIR=/path</code> before <code>sh</code> to use another disk.</p>
          <div><b>Any computer with Node.js 24</b> <span class="muted small">(in a copy of Backup Buddy; keep it running)</span></div>
          <div class="code-box sm"><span class="code">${byHand}</span><button class="btn sm" data-action="copy" data-text="${byHand}">${icon('copy')}</button></div>
          <p class="small muted">When it’s running, this page shows your computer as online.</p>
          <div class="modal-foot"><button class="btn primary" data-action="close-modal">Done</button></div></div>`);
      },
    },
    onClose: () => refreshPod(),
  });
}

// Who else holds the data. Shown to every member: it's their files that get copied.
function copyCard(pod, detail) {
  const founder = detail.me.role === 'founder';
  const list = detail.mirrors;
  return html`<div class="card stack">
    <div class="card-head"><h3>Second copy</h3>${founder ? html`<button class="btn sm ghost" data-action="setup-mirror">${icon('hdd')} ${list.some((m) => m.userId === detail.me.userId) ? 'Commands' : 'Keep one'}</button>` : ''}</div>
    ${list.length ? list.map((m) => html`<div class="row small">
        <span class="feed-icon ${isStale(m.syncedAt) ? 'warn' : 'brand'}">${icon(isStale(m.syncedAt) ? 'alert' : 'copy')}</span>
        <div class="grow"><b>${m.userId === detail.me.userId ? 'You keep a copy' : `${m.name} keeps a copy`}</b>
          <div class="${isStale(m.syncedAt) ? 'stale' : 'muted'} tiny" title="${dateTime(m.syncedAt)}">Updated ${ago(m.syncedAt)} · ${plural(m.snapshots, 'backup')}, ${bytes(m.bytes)}</div></div>
        ${m.userId === detail.me.userId ? html`<button class="btn sm ghost" data-action="forget-mirror" title="Remove from this list">${icon('x')}</button>` : ''}
      </div>`) : html`<div class="callout warn">${icon('alert')}<span>The server holds the <b>only copy</b> of these backups. ${founder ? 'Keep a second one on your own computer.' : 'A founder can keep a second one on their own computer.'}</span></div>`}
    <p class="tiny faint">Whoever keeps a copy can read backups that aren’t encrypted.</p>
  </div>`;
}

function setupMirror(pod) {
  const server = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'https://your-server-address' : location.origin;
  modal(String(html`${modalHead('Keep a second copy')}<div class="modal-body">
    <p>Run this on <b>your own computer</b> (it needs Node.js 24+ and a copy of Backup Buddy). It copies the whole pod, then only what’s new each time.</p>
    <pre class="snippet">${`node cli.js login --server ${server} --token <your API token>
node cli.js mirror --pod ${pod.id} --to ~/backup-buddy-copy`}</pre>
    <p class="small muted">Create the token under <a href="#/settings" data-action="close-and-settings">Settings</a>. Schedule the second command (for example nightly with cron) so the copy stays current. If the server is ever lost, <code>node cli.js recover</code> turns the copy into a new one.</p>
    <p class="small muted">The copy includes <b>every member’s</b> backups. You can’t read the encrypted ones.</p>
    <div class="modal-foot"><button class="btn primary" data-action="close-modal">Close</button></div></div>`), {
    wide: true,
    actions: { 'close-and-settings': () => { document.querySelector('.modal [data-action="close-modal"]').click(); go('#/settings'); } },
  });
}

function savingsCard(pod) {
  const s = pod.stats;
  if (!s.logicalBytes) {
    return html`<div class="card"><h3>How Backup Buddy saves space</h3><br><div class="stack small muted">
      <div class="row">${icon('layers')}<span><b>Deduplication.</b> Files are split into pieces by content. A piece that exists anywhere in the pod is never stored again, even across members.</span></div>
      <div class="row">${icon('zap')}<span><b>Compression.</b> Each new piece is compressed with zstd. Photos, videos and zips are stored as-is.</span></div>
      <div class="row">${icon('clock')}<span><b>Incremental.</b> Files unchanged since your last backup aren’t uploaded at all.</span></div>
    </div></div>`;
  }
  const row = (label, value, hint) => html`<div class="savings-row"><span>${label}<div class="tiny faint">${hint}</div></span><div class="bar"><span data-pct="${pct(value, s.logicalBytes)}"></span></div><span class="right strong">${bytes(value)}</span></div>`;
  return html`<div class="card">
    <div class="card-head"><h3>How Backup Buddy saves space</h3></div>
    <div class="stack">
      ${row('Original size', s.logicalBytes, 'all backups as plain copies')}
      ${row('After dedup', s.uniqueBytes, s.dedupSaved ? `−${bytes(s.dedupSaved)} duplicate data` : 'no duplicates found yet')}
      ${row('On disk', s.storedBytes, s.compressionSaved ? `−${bytes(s.compressionSaved)} by compression` : 'nothing gained by compression yet')}
    </div>
    <br><div class="callout">${icon('zap')}<span>Every ${bytes(1024 ** 3)} backed up here takes about <b>${bytes(Math.round((s.storedBytes / s.logicalBytes) * 1024 ** 3))}</b> of real disk space.</span></div>
  </div>`;
}

function uploadArea(ds) {
  const podId = Number(ds.pod);
  const j = up.currentJob();
  if (j && j.podId !== podId && !['done', 'error', 'cancelled'].includes(j.phase)) {
    return String(html`<div class="callout">${icon('info')}<span>A backup to <a href="#/pods/${j.podId}">${j.podName}</a> is running. You can start another one when it finishes.</span></div>`);
  }
  if (j && j.podId === podId) return String(jobPanel(j));
  if (selection && selection.podId === podId) return String(selectionPanel(selection, ds));
  return String(html`
    <div class="dropzone" data-drop="files">
      ${icon('upload', 'big-icon')}
      <h3>Drop folders or files here to back them up</h3>
      <p class="muted small">Unchanged files are skipped automatically, so backing up the same folder again is fast.</p>
      <br>
      <div class="row wrap center">
        <button class="btn primary" data-action="pick" data-kind="folder">${icon('folder')} Choose a folder</button>
        <button class="btn" data-action="pick" data-kind="files">${icon('file')} Choose files</button>
      </div>
      <input type="file" class="hidden" id="pick-folder" webkitdirectory multiple data-change="picked">
      <input type="file" class="hidden" id="pick-files" multiple data-change="picked">
    </div>`);
}

function selectionPanel(sel, ds) {
  const size = sel.items.reduce((a, i) => a + i.file.size, 0);
  const free = Number(ds.free);
  const names = (podCache?.names || []);
  return html`<form class="stack" data-form="start-backup">
    <div class="row between wrap">
      <div><h3>${plural(sel.items.length, 'file')} · ${bytes(size)}</h3>
        <div class="muted small">${sel.excluded.length ? html`${plural(sel.excluded.length, 'file')} skipped by your exclusion rules. <a href="#" data-action="show-excluded">See which</a>` : 'Nothing excluded.'}</div></div>
      <button type="button" class="btn ghost sm" data-action="clear-selection">${icon('x')} Clear</button>
    </div>
    ${size > free ? html`<div class="callout warn">${icon('alert')}<span>That’s more than the ${bytes(free)} left in this pod. It may still fit after dedup and compression (we only count what’s actually stored), but it might not.</span></div>` : ''}
    <div class="grid compact">
      <label class="field">Backup name
        <input type="text" name="name" value="${sel.name}" list="backup-names" required maxlength="100" data-input="sel-field">
        <datalist id="backup-names">${names.map((n) => html`<option value="${n}">`)}</datalist>
      </label>
      <label class="field">Note (optional)<input type="text" name="note" value="${sel.note || ''}" maxlength="500" placeholder="e.g. Before upgrading macOS" data-input="sel-field"></label>
    </div>
    ${encryptToggle(ds)}
    <div class="row wrap"><button type="submit" class="btn primary lg">${icon('upload')} Back up now</button><span class="tiny faint">Reuse a name to keep versions together.</span></div>
  </form>`;
}

function encryptToggle(ds) {
  const required = ds.encreq === '1';
  if (!ks.canEncrypt() && (required || me.encryption)) {
    return html`<div class="callout warn">${icon('lock')}<span><b>Encryption isn’t available over plain http.</b> ${required ? 'This pod only accepts encrypted backups, so open Backup Buddy over https:// to make one.' : 'Open Backup Buddy over https:// to encrypt, or continue and these files are uploaded unencrypted.'}</span></div>`;
  }
  if (!me.encryption) {
    return required
      ? html`<div class="callout warn">${icon('lock')}<span>This pod only accepts <b>end-to-end encrypted</b> backups. Set up your encryption key first. It takes a minute.</span><button type="button" class="btn sm primary" data-action="setup-encryption">Set up</button></div>`
      : html`<div class="callout">${icon('lock')}<span><b>Want only you to be able to read this backup?</b> Set up end-to-end encryption and files are encrypted on this device before upload.</span><button type="button" class="btn sm" data-action="setup-encryption">Set up</button></div>`;
  }
  const on = required || (selection?.encrypted ?? localStorage.getItem('bb-encrypt') !== '0');
  return html`<label class="check encrypt-toggle ${on ? 'on' : ''}">
    <input type="checkbox" name="encrypted" ${on ? 'checked' : ''} ${required ? 'disabled' : ''} data-change="encrypt-toggle">
    <span>${icon('lock')} <b>End-to-end encrypt</b>${required ? html` <span class="badge">Required by this pod</span>` : ''}
      <div class="muted small">Encrypted on this device before upload. Only you can read the files or see their names.${ks.isUnlocked() ? '' : ' You’ll be asked for your passphrase.'}</div></span>
  </label>`;
}

function jobPanel(j) {
  const p = up.jobProgress(j);
  if (j.phase === 'done') {
    const snap = j.result.snapshot;
    return html`<div class="stack">
      <div class="row wrap"><span class="feed-icon brand">${icon(snap.encrypted ? 'lock' : 'check')}</span><div class="grow"><h3>Backup “${snap.name}” complete</h3>
        <div class="muted small">${plural(snap.file_count, 'file')} · ${bytes(snap.logical_bytes)} protected${snap.encrypted ? ' · end-to-end encrypted' : ''}</div></div>
        <button class="btn sm" data-action="browse-job" data-id="${snap.id}">${icon('folder')} Browse files</button>
        <button class="btn sm primary" data-action="dismiss-job">Done</button></div>
      <div class="grid cols-4">
        <div class="card flat stat"><div class="label">Uploaded</div><div class="value">${plural(j.uploadFiles, 'file')}</div><div class="sub">${bytes(j.uploadBytes)}</div></div>
        <div class="card flat stat"><div class="label">Unchanged, skipped</div><div class="value">${plural(j.reused, 'file')}</div><div class="sub">${bytes(j.reusedBytes)}</div></div>
        <div class="card flat stat"><div class="label">New space used</div><div class="value">${bytes(snap.new_bytes)}</div><div class="sub">${pctLabel(snap.new_bytes, snap.logical_bytes)} of the backup’s size</div></div>
      </div>
      ${j.result.pruned ? html`<div class="callout">${icon('clock')}<span>Removed ${plural(j.result.pruned, 'older backup')} named “${snap.name}” to follow your retention setting.</span></div>` : ''}
    </div>`;
  }
  if (j.phase === 'error' || j.phase === 'cancelled') {
    return html`<div class="stack">
      <div class="callout ${j.phase === 'error' ? 'danger' : ''}">${icon('alert')}<span>${j.phase === 'error' ? html`<b>Backup failed.</b> ${j.error?.message}` : 'Backup cancelled.'} Nothing partial was kept.</span></div>
      <div class="row"><button class="btn" data-action="dismiss-job">OK</button></div></div>`;
  }
  const label = { starting: 'Starting…', checking: `Checking ${plural(j.totalFiles, 'file')} for changes…`, uploading: `Uploading ${j.filesDone.toLocaleString()} of ${plural(j.uploadFiles, 'file')}`, finishing: 'Sealing the backup…' }[j.phase];
  return html`<div class="stack upload-progress">
    <div class="row between"><div class="row wrap"><h3>Backing up “${j.name}”</h3>${j.encrypted ? html`<span class="badge brand">${icon('lock')}Encrypting on this device</span>` : ''}</div><button class="btn sm danger" data-action="cancel-job">Cancel</button></div>
    <div class="bar"><span data-pct="${j.phase === 'uploading' || j.phase === 'finishing' ? p.pct : 2}"></span></div>
    <div class="upload-stats">
      <span class="strong">${label}</span>
      ${j.phase === 'uploading' ? html`<span>${bytes(p.loaded)} of ${bytes(p.total)}</span><span>${bytes(p.speed)}/s</span><span>${duration(p.eta)} left</span>` : ''}
      ${j.reused ? html`<span>${plural(j.reused, 'file')} unchanged, skipped</span>` : ''}
    </div>
    ${j.waiting ? html`<div class="callout warn">${icon('clock')}<span><b>Paused.</b> ${j.waiting}</span></div>` : ''}
    ${j.current.length ? html`<div class="upload-current ellipsis">${j.current.join(' · ')}</div>` : ''}
    <p class="tiny faint">You can keep using Backup Buddy while this runs. Just don’t close the tab.</p>
  </div>`;
}

function snapshotRow(s) {
  return html`<div class="list-item clickable" tabindex="0" data-action="open-snapshot" data-id="${s.id}">
    <span class="feed-icon ${s.pinned ? 'brand' : ''}">${icon(s.pinned ? 'pin' : 'layers')}</span>
    <div class="grow ellipsis">
      <div class="row wrap"><span class="strong ellipsis">${s.name}</span>
        ${s.pinned ? html`<span class="badge brand">Pinned</span>` : ''}
        ${s.verify_ok === 1 ? html`<span class="badge ok" title="Checked ${dateTime(s.verified_at)}">${icon('shield')}Verified</span>` : s.verify_ok === 0 ? html`<span class="badge danger">${icon('alert')}Damaged</span>` : ''}
        ${s.encrypted ? html`<span class="badge brand" title="End-to-end encrypted: only you can read it">${icon('lock')}Encrypted</span>` : ''}
        ${s.source === 'cli' ? html`<span class="badge accent">${icon('terminal')}CLI</span>` : ''}
      </div>
      <div class="meta ellipsis" title="${dateTime(s.finished_at)}">${ago(s.finished_at)} · ${plural(s.file_count, 'file')} · ${bytes(s.logical_bytes)} · added ${bytes(s.new_bytes)}${s.note ? ` · ${s.note}` : ''}</div>
    </div>
    ${s.encrypted
      ? html`<button class="btn ghost icon" data-action="zip-encrypted" data-id="${s.id}" title="Decrypt and download as .zip" aria-label="Decrypt and download as zip">${icon('download')}</button>`
      : html`<a class="btn ghost icon" href="/api/snapshots/${s.id}/zip" download title="Download as .zip" aria-label="Download as zip">${icon('download')}</a>`}
    <div class="menu-wrap">
      <button class="btn ghost icon" data-action="toggle-menu" aria-label="More actions">${icon('more')}</button>
      <div class="menu hidden">
        <button data-action="open-snapshot" data-id="${s.id}">${icon('folder')} Browse files</button>
        <button data-action="verify" data-id="${s.id}">${icon('shield')} Verify integrity</button>
        <button data-action="compare" data-id="${s.id}">${icon('compare')} Compare with…</button>
        <button data-action="pin" data-id="${s.id}" data-pinned="${s.pinned}">${icon('pin')} ${s.pinned ? 'Unpin' : 'Pin (protect from cleanup)'}</button>
        <button data-action="edit-snapshot" data-id="${s.id}">${icon('edit')} Rename / note</button>
        <hr>
        <button class="danger" data-action="delete-snapshot" data-id="${s.id}">${icon('trash')} Delete</button>
      </div>
    </div>
  </div>`;
}

function tabBackups(pod, detail) {
  const snaps = podCache.snapshots || [];
  const filter = sessionStorage.getItem(`bb-filter-${pod.id}`) || '';
  const shown = filter ? snaps.filter((s) => s.name === filter) : snaps;
  return html`<div class="split">
    <div class="stack">
      <div class="card" id="upload-area" data-pod="${pod.id}" data-free="${pod.stats.free}" data-encreq="${pod.requireEncryption ? 1 : 0}">${raw(uploadArea({ pod: pod.id, free: pod.stats.free, encreq: pod.requireEncryption ? '1' : '0' }))}</div>
      <div class="card pad-0">
        <div class="card-head pad-head">
          <div class="row wrap"><h3>Your backups</h3>${isStale(snaps[0]?.finished_at) ? html`<span class="stale tiny">Newest is from ${ago(snaps[0].finished_at)}. Back up again to catch up.</span>` : ''}</div>
          ${podCache.names?.length > 1 ? html`<select class="btn sm auto-w" data-change="filter">
            <option value="">All (${snaps.length})</option>${podCache.names.map((n) => html`<option ${n === filter ? 'selected' : ''}>${n}</option>`)}</select>` : ''}
        </div>
        ${shown.length ? html`<div class="list">${shown.map(snapshotRow)}</div>` : html`<div class="empty small">No backups yet. Drop a folder above to make your first one.</div>`}
        ${detail.me.keepLast ? html`<div class="tiny faint pad-foot">Keeping the newest ${detail.me.keepLast} of each backup name. Pinned backups are never removed. <a href="#/pods/${pod.id}/settings">Change</a></div>` : ''}
      </div>
    </div>
    <div class="stack">
      ${storageCard(pod, detail)}
      ${pod.storage === 'founders' ? computersCard(pod, detail) : pod.storage === 'network' ? serversCard(detail.network) : copyCard(pod, detail)}
      ${savingsCard(pod)}
      <div class="card small">
        <div class="card-head"><h3>Exclusion rules</h3><button class="btn sm ghost" data-action="edit-excludes">${icon('edit')} Edit</button></div>
        <div class="pill-list">${up.getExcludes().map((p) => html`<span class="badge">${p}</span>`)}</div>
        <p class="tiny faint mt-sm">Matching files are skipped when you choose files to back up. Saved in this browser.</p>
      </div>
    </div>
  </div>`;
}

// ---- members tab -----------------------------------------------------------------------

function tabMembers(pod, detail) {
  const founder = detail.me.role === 'founder';
  const requests = detail.members.filter((m) => m.role === 'requested');
  const members = detail.members.filter((m) => m.role !== 'requested');
  const cap = pod.stats.capacity;
  return html`<div class="split">
    <div class="stack">
      ${requests.length ? html`<div class="card pad-0"><div class="card-head pad-head"><h3>Waiting for approval</h3></div><div class="list">
        ${requests.map((m) => html`<div class="list-item">${avatar(m)}<div class="grow"><div class="strong">${m.name}</div><div class="meta">${m.email} · asked ${ago(m.joined_at)}</div></div>
          <button class="btn sm primary" data-action="approve" data-id="${m.id}">${icon('check')} Approve</button>
          <button class="btn sm" data-action="remove-member" data-id="${m.id}" data-name="${m.name}" data-request="1">Decline</button></div>`)}</div></div>` : ''}
      <div class="card pad-0">
        <div class="card-head pad-head"><h3>${plural(members.length, 'member')}</h3></div>
        <div class="list">${members.map((m) => html`<div class="list-item">
          ${avatar(m)}
          <div class="grow ellipsis">
            <div class="row wrap"><span class="strong">${m.name}${m.id === detail.me.userId ? ' (you)' : ''}</span><span class="badge ${m.role === 'founder' ? 'brand' : ''}">${m.role === 'founder' ? 'Founder' : 'Member'}</span></div>
            <div class="meta ellipsis">${[m.email, m.role === 'founder' ? `pledged ${bytes(m.allocation)}` : null, m.backups !== undefined ? plural(m.backups, 'backup') : null, m.last_backup ? `last ${ago(m.last_backup)}` : null, `joined ${dateOnly(m.joined_at)}`].filter(Boolean).join(' · ')}</div>
            ${m.used_bytes !== undefined ? html`<div class="row mt-xs"><div class="bar thin grow"><span data-pct="${pct(m.used_bytes, pod.memberQuota && m.role !== 'founder' ? pod.memberQuota : cap)}" data-bg="${colorFor(m.id)}"></span></div><span class="tiny muted">${bytes(m.used_bytes)}${pod.memberQuota && m.role !== 'founder' ? ` / ${bytes(pod.memberQuota)}` : ''}</span></div>` : ''}
          </div>
          ${founder && m.role === 'member' ? html`<button class="btn sm ghost danger" data-action="remove-member" data-id="${m.id}" data-name="${m.name}">Remove</button>` : ''}
        </div>`)}</div>
      </div>
    </div>
    <div class="stack">${inviteCard(pod, founder)}</div>
  </div>`;
}

function inviteCard(pod, founder) {
  if (!pod.inviteCode) {
    return html`<div class="card"><h3>Inviting people</h3><p class="muted small">New members need a founder’s approval. Ask ${pod.founders.map((f) => f.name).join(' or ')} for the invite code.</p></div>`;
  }
  const link = `${location.origin}/#/join/${pod.inviteCode}`;
  return html`<div class="card stack">
    <div><h3>Invite people</h3><p class="muted small">Anyone with this code can ${pod.requireApproval ? 'ask to join' : 'join'} and store backups here.${pod.memberQuota ? ` Each member can use up to ${bytes(pod.memberQuota)}.` : ''}</p></div>
    <div class="code-box"><span class="code">${pod.inviteCode}</span><button class="btn sm" data-action="copy" data-text="${pod.inviteCode}">${icon('copy')}</button></div>
    <div class="code-box sm"><span class="code">${link}</span><button class="btn sm" data-action="copy" data-text="${link}" data-what="Link copied">${icon('copy')}</button></div>
    ${navigator.share ? html`<div>${shareButton(link, `Join “${pod.name}” on Backup Buddy with the code ${pod.inviteCode}.`)}</div>` : ''}
    ${founder ? html`<div class="row wrap"><button class="btn sm ghost" data-action="new-invite">${icon('key')} Generate a new code</button><span class="tiny faint">The old code stops working.</span></div>` : ''}
  </div>`;
}

// ---- activity tab ----------------------------------------------------------------------

const EVENT_ICONS = {
  created: ['plus', 'brand'], buddy: ['heart', 'brand'], joined: ['users', 'brand'], request: ['user', ''], approved: ['check', 'brand'],
  mirror: ['copy', 'brand'], removed: ['door', ''], left: ['door', ''], backup: ['upload', 'brand'], deleted: ['trash', ''], retention: ['clock', ''],
  settings: ['settings', ''], allocation: ['hdd', ''], warning: ['alert', 'warn'], 'verify-failed': ['alert', 'danger'],
  admin: ['shield', 'brand'], 'admin-request': ['shield', 'warn'], repair: ['copy', 'warn'], recovered: ['check', 'brand'], invite: ['key', ''],
};

const feedItem = (e) => {
  const [ic, cls] = EVENT_ICONS[e.type] || ['activity', ''];
  return html`<div class="feed-item"><span class="feed-icon ${cls}">${icon(ic)}</span><div class="grow"><div class="small">${e.user_name ? html`<b>${e.user_name}</b> ` : ''}${e.detail}</div><div class="tiny faint" title="${dateTime(e.created_at)}">${ago(e.created_at)}</div></div></div>`;
};

const chatMessages = (msgs, detail) => (msgs.length ? msgs.map((m) => html`<div class="msg ${m.user_id === me.id ? 'mine' : ''}">
    ${m.user_id !== me.id ? avatar({ id: m.user_id, name: m.user_name || '?' }, 'sm') : ''}
    <div><div class="who">${m.user_id === me.id ? '' : m.user_name || 'Former member'} · ${ago(m.created_at)}</div><div class="bubble">${m.body}</div></div>
    ${m.user_id === me.id || detail.me.role === 'founder' ? html`<button class="btn ghost icon del" data-action="delete-message" data-id="${m.id}" aria-label="Delete message">${icon('trash')}</button>` : ''}
  </div>`) : html`<div class="empty small">No messages yet. Say hi to your pod!</div>`);

function tabActivity(pod, detail) {
  const events = podCache.events || [];
  return html`<div class="split">
    <div class="card">
      <div class="card-head"><h3>Activity</h3></div>
      <div id="feed">${events.length ? events.map(feedItem) : html`<div class="empty small">Nothing yet.</div>`}</div>
      ${events.length === 50 ? html`<button class="btn sm block" data-action="more-events" data-before="${events.at(-1).id}">Load older</button>` : ''}
    </div>
    <div class="card chat">
      <div class="card-head"><h3>Pod wall</h3><span class="tiny faint">Visible to all members</span></div>
      <div class="chat-log">${chatMessages(podCache.messages || [], detail)}</div>
      <form data-form="message"><input type="text" name="body" placeholder="Write a message…" maxlength="1000" autocomplete="off" required><button class="btn primary" type="submit">Send</button></form>
    </div>
  </div>`;
}

async function refreshChat(podId) {
  const log = document.querySelector('.chat-log');
  if (!log || !podCache) return;
  const { messages } = await api('GET', `/api/pods/${podId}/messages`);
  if (JSON.stringify(messages.map((m) => m.id)) === JSON.stringify((podCache.messages || []).map((m) => m.id))) return;
  podCache.messages = messages;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = String(chatMessages(messages, podCache.detail));
  hydrate(log);
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ---- settings tab ----------------------------------------------------------------------

function tabSettings(pod, detail) {
  const founder = detail.me.role === 'founder';
  const s = pod.stats;
  return html`<div class="grid cols-2">
    <form class="card stack" data-form="my-settings">
      <div><h3>Your backup settings</h3><p class="muted small">Only affects your own backups in this pod.</p></div>
      <label class="check"><input type="checkbox" name="retain" ${detail.me.keepLast ? 'checked' : ''} data-change="toggle-retain"><span>Automatically remove old backups<div class="muted small">After each backup, keep only the newest ones with the same name. Pinned backups are always kept.</div></span></label>
      <label class="field ${detail.me.keepLast ? '' : 'hidden'}" id="keep-field">Backups to keep per name<input type="number" name="keepLast" min="1" max="1000" value="${detail.me.keepLast || 10}"></label>
      <div><button class="btn primary" type="submit">Save</button></div>
    </form>
    ${founder ? html`
    <form class="card stack" data-form="pod-details">
      <div><h3>Pod details</h3></div>
      <label class="field">Name<input type="text" name="name" value="${pod.name}" required maxlength="60"></label>
      <label class="field">Description<input type="text" name="description" value="${pod.description}" maxlength="300"></label>
      <div><button class="btn primary" type="submit">Save</button></div>
    </form>
    <form class="card stack" data-form="allocation">
      <div><h3>Your pledge</h3><p class="muted small">${pod.storage === 'founders'
        ? `Space on your own computer. Every backup is kept on both founders’ computers, so the pod holds as much as the smaller pledge: ${bytes(s.capacity)}, with ${bytes(s.used)} in use.`
        : `Total capacity is ${bytes(s.capacity)}, and ${bytes(s.used)} is in use.`} You can lower your pledge as long as everything still fits.</p></div>
      <label class="field">Space you pledge${sizeInput('allocation', detail.me.allocation)}</label>
      <div><button class="btn primary" type="submit">Update pledge</button></div>
    </form>
    <form class="card stack" data-form="member-rules">
      <div><h3>Member rules</h3></div>
      <label class="check"><input type="checkbox" name="limit" ${pod.memberQuota ? 'checked' : ''} data-change="toggle-limit"><span>Limit how much each member can use<div class="muted small">Founders aren’t limited.</div></span></label>
      <label class="field ${pod.memberQuota ? '' : 'hidden'}" id="limit-field">Limit per member${sizeInput('memberQuota', pod.memberQuota || 10 * GB)}</label>
      <label class="check"><input type="checkbox" name="requireApproval" ${pod.requireApproval ? 'checked' : ''}><span>New members need approval<div class="muted small">People with the invite code send a request that a founder approves.</div></span></label>
      <label class="check"><input type="checkbox" name="requireEncryption" ${pod.requireEncryption ? 'checked' : ''}><span>Only accept end-to-end encrypted backups<div class="muted small">Every new backup must be encrypted on the member’s device, so nobody hosting the pod can read anything. Existing backups aren’t affected.</div></span></label>
      <div><button class="btn primary" type="submit">Save rules</button></div>
    </form>
    ${pod.storage === 'founders' ? '' : html`<div class="card stack">
      <div><h3>Where backups are kept</h3><p class="muted small">This pod is stored on the server. You can move it onto your and your buddy’s own computers instead: the server sends everything to both storage apps and then removes its copy. Moving back isn’t possible.</p></div>
      <div><button class="btn" data-action="move-to-founders">${icon('hdd')} Move to our computers</button></div>
    </div>`}
    <div class="card stack danger-zone">
      <div><h3>Danger zone</h3><p class="muted small">Deleting the pod permanently erases every member’s backups. This can’t be undone.</p></div>
      <div><button class="btn danger" data-action="delete-pod">${icon('trash')} Delete this pod</button></div>
    </div>` : html`
    <div class="card stack danger-zone">
      <div><h3>Leave this pod</h3><p class="muted small">Your backups in this pod are deleted when you leave.</p></div>
      <div><button class="btn danger" data-action="leave">${icon('door')} Leave pod</button></div>
    </div>`}
  </div>`;
}

// ---- pod handlers ----------------------------------------------------------------------

function podActions(pod, detail) {
  const podId = pod.id;
  return {
    copy: (el) => copyText(el.dataset.text, el.dataset.what || 'Copied'),
    invite: () => {
      const link = `${location.origin}/#/join/${pod.inviteCode}`;
      modal(String(html`${modalHead('Invite people')}<div class="modal-body">
        <p class="muted">Send this code or link to friends and family. ${pod.requireApproval ? 'A founder approves each request.' : 'They can join straight away.'}</p>
        <div class="code-box"><span class="code">${pod.inviteCode}</span><button class="btn sm" data-action="copy" data-text="${pod.inviteCode}">${icon('copy')} Copy</button></div>
        <div class="code-box sm"><span class="code">${link}</span><button class="btn sm" data-action="copy" data-text="${link}" data-what="Link copied">${icon('copy')}</button></div>
        ${navigator.share ? html`<div>${shareButton(link, `Join “${pod.name}” on Backup Buddy with the code ${pod.inviteCode}.`)}</div>` : ''}
      </div>`), { actions: { copy: (el) => copyText(el.dataset.text, el.dataset.what || 'Copied') } });
    },
    'new-buddy-code': async () => { await api('POST', `/api/pods/${podId}/buddy-code`); toast('New buddy code created'); refreshPod(); },
    'new-invite': async () => {
      if (!(await confirmDialog({ title: 'Generate a new invite code?', body: 'The current code and link stop working. People who already joined are not affected.', confirm: 'Generate' }))) return;
      await api('POST', `/api/pods/${podId}/invite`);
      toast('New invite code ready');
      refreshPod();
    },
    'setup-storage': () => setupStorage(detail.network ? 'network' : 'founders'),
    ...networkActions(pod, detail),
    'move-to-founders': async () => {
      const ok = await confirmDialog({
        title: 'Move this pod to your computers?',
        body: `Both founders need the storage app running, each with room for ${bytes(pod.stats.used)} now and their full pledge later. The server keeps its copy until both computers have everything. This can’t be undone.`,
        confirm: 'Move it',
      });
      if (!ok) return;
      await api('PATCH', `/api/pods/${podId}`, { storage: 'founders' });
      toast('Moving to the founders’ computers');
      go(`#/pods/${podId}/backups`);
    },
    'delete-pod': async () => {
      const typed = await confirmDialog(detail.network
        ? { title: `Leave “${pod.name}”?`, body: `This server leaves the pod, the other members delete the copies they keep for you, and your ${plural(pod.stats.snapshots, 'backup')} here are deleted.`, confirm: 'Leave and delete', danger: true, typeToConfirm: pod.name }
        : { title: `Delete “${pod.name}”?`, body: `This permanently deletes the pod and all ${plural(pod.stats.snapshots, 'backup')} from every member.`, confirm: 'Delete forever', danger: true, typeToConfirm: pod.name });
      if (!typed) return;
      await api('DELETE', `/api/pods/${podId}`, { confirm: typed });
      toast('Pod deleted');
      go('#/');
    },
    leave: async () => {
      if (!(await confirmDialog({ title: 'Leave this pod?', body: 'All your backups in this pod will be deleted.', confirm: 'Leave pod', danger: true }))) return;
      await api('DELETE', `/api/pods/${podId}/members/${me.id}`);
      toast(`You left ${pod.name}`);
      go('#/');
    },
    approve: async (el) => { await api('POST', `/api/pods/${podId}/members/${el.dataset.id}/approve`); toast('Approved'); refreshPod(); },
    'remove-member': async (el) => {
      const isReq = el.dataset.request;
      if (!isReq && !(await confirmDialog({ title: `Remove ${el.dataset.name}?`, body: 'Their backups in this pod will be deleted and the space freed.', confirm: 'Remove', danger: true }))) return;
      await api('DELETE', `/api/pods/${podId}/members/${el.dataset.id}`);
      toast(isReq ? 'Request declined' : `${el.dataset.name} was removed`);
      refreshPod();
    },
    'more-events': async (el) => {
      const { events } = await api('GET', `/api/pods/${podId}/events?before=${el.dataset.before}`);
      const feed = document.getElementById('feed');
      feed.insertAdjacentHTML('beforeend', String(html`${events.map(feedItem)}`));
      if (events.length < 50) el.remove(); else el.dataset.before = events.at(-1).id;
    },
    'delete-message': async (el) => { await api('DELETE', `/api/messages/${el.dataset.id}`); refreshChat(podId); },

    'setup-mirror': () => setupMirror(pod),
    'forget-mirror': async () => {
      if (!(await confirmDialog({ title: 'Remove your copy from the list?', body: 'Use this if you’ve stopped updating it. Nothing is deleted from your computer, and it is listed again the next time it updates.', confirm: 'Remove' }))) return;
      await api('DELETE', `/api/pods/${podId}/mirror`);
      refreshPod();
    },

    // backups
    pick: (el) => document.getElementById(el.dataset.kind === 'folder' ? 'pick-folder' : 'pick-files').click(),
    'clear-selection': () => { selection = null; up.clearJob(); repaintUpload(); },
    'show-excluded': () => modal(String(html`${modalHead('Skipped files')}<div class="modal-body"><div class="pill-list">${selection.excluded.slice(0, 500).map((p) => html`<span class="badge">${p}</span>`)}</div>${selection.excluded.length > 500 ? html`<p class="muted small">…and ${selection.excluded.length - 500} more</p>` : ''}</div>`), { wide: true }),
    'cancel-job': () => up.cancelJob(),
    'dismiss-job': () => { up.clearJob(); selection = null; refreshPod(); },
    'browse-job': (el) => { up.clearJob(); selection = null; go(`#/pods/${podId}/backups/${el.dataset.id}`); },
    'open-snapshot': (el) => go(`#/pods/${podId}/backups/${el.dataset.id}`),
    verify: (el) => verifySnapshot(podId, (podCache.snapshots || []).find((s) => s.id === +el.dataset.id)),
    compare: (el) => compareSnapshot(podId, +el.dataset.id),
    'setup-encryption': async () => { if (await openSetup(me, (u) => { me = u; })) repaintUpload(); },
    'zip-encrypted': async (el) => {
      const snap = (podCache.snapshots || []).find((s) => s.id === +el.dataset.id);
      const files = await sealedFiles(podId, snap.id);
      if (files) await downloadSealedZip({ podId, snapshotId: snap.id, files, zipName: snap.name });
    },
    pin: async (el) => {
      const pinned = el.dataset.pinned !== '1';
      await api('PATCH', `/api/snapshots/${el.dataset.id}`, { pinned });
      toast(pinned ? 'Pinned. It won’t be removed by automatic cleanup.' : 'Unpinned');
      refreshPod();
    },
    'edit-snapshot': (el) => editSnapshot((podCache.snapshots || []).find((s) => s.id === +el.dataset.id), refreshPod),
    'delete-snapshot': (el) => deleteSnapshot((podCache.snapshots || []).find((s) => s.id === +el.dataset.id), refreshPod),
    'edit-excludes': () => {
      const m = modal(String(html`${modalHead('Exclusion rules')}<form class="modal-body" data-form="excludes">
        <p class="muted small">One rule per line. <code>*</code> matches anything. A rule ending in <code>/</code> skips a whole folder (e.g. <code>node_modules/</code>). Other rules match file names (e.g. <code>*.tmp</code>).</p>
        <textarea name="rules" rows="10" class="mono">${up.getExcludes().join('\n')}</textarea>
        <div class="modal-foot"><button type="button" class="btn ghost" data-action="reset-excludes">Reset to defaults</button><span class="grow"></span><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Save</button></div>
      </form>`), {
        actions: { 'reset-excludes': () => { m.el.querySelector('textarea').value = up.DEFAULT_EXCLUDES.join('\n'); } },
        forms: { excludes: (d) => { up.setExcludes(d.rules.split('\n')); m.close(); toast('Exclusion rules saved'); refreshPod(); } },
      });
    },
  };
}

function podForms(pod, detail) {
  const podId = pod.id;
  return {
    'start-backup': async (d) => {
      const encrypted = !!me.encryption && ks.canEncrypt() && (pod.requireEncryption || d.encrypted);
      if (pod.requireEncryption && !encrypted) throw new Error(ks.canEncrypt() ? 'This pod only accepts encrypted backups. Set up encryption first.' : 'This pod only accepts encrypted backups, which need an https:// connection.');
      // Never let someone who normally encrypts upload readable files without saying so.
      if (me.encryption && !ks.canEncrypt() && !(await confirmDialog({ title: 'Upload without encryption?', body: 'This connection can’t encrypt, so the server and the pod founders would be able to read these files.', confirm: 'Upload unencrypted', danger: true }))) return;
      if (encrypted && !ks.isUnlocked() && !(await openUnlock({ reason: 'Enter your passphrase to encrypt this backup on your device.' }))) return;
      if (!pod.requireEncryption && me.encryption && ks.canEncrypt()) localStorage.setItem('bb-encrypt', encrypted ? '1' : '0');
      const items = selection.items;
      selection = null;
      up.startBackup({ podId, podName: pod.name, name: d.name, note: d.note, items, encrypted }).then((j) => {
        if (j.phase === 'error') toastError(j.error);
      });
    },
    message: async (d, form) => {
      await api('POST', `/api/pods/${podId}/messages`, { body: d.body });
      form.reset();
      await refreshChat(podId);
      const log = document.querySelector('.chat-log');
      if (log) log.scrollTop = log.scrollHeight;
    },
    'my-settings': async (d) => {
      await api('PATCH', `/api/pods/${podId}/me`, { keepLast: d.retain ? Number(d.keepLast) : null });
      toast('Saved');
      refreshPod();
    },
    'pod-details': async (d) => { await api('PATCH', `/api/pods/${podId}`, { name: d.name, description: d.description }); toast('Saved'); refreshPod(); },
    'net-rules': async (d) => {
      await api('PATCH', `/api/pods/${podId}`, { keepDays: d.cleanup ? Number(d.keepDays) : 0, memberLimit: d.limit ? readSize(d, 'memberLimit') : null });
      toast('Saved for every member');
      refreshPod();
    },
    'net-address': async (d) => { await api('PUT', '/api/network/address', { address: d.address }); toast('The other members are being told'); refreshPod(); },
    allocation: async (d) => { await api('PUT', `/api/pods/${podId}/allocation`, { allocation: readSize(d, 'allocation') }); toast('Pledge updated'); refreshPod(); },
    'member-rules': async (d) => {
      await api('PATCH', `/api/pods/${podId}`, { memberQuota: d.limit ? readSize(d, 'memberQuota') : null, requireApproval: d.requireApproval, requireEncryption: d.requireEncryption });
      toast('Rules saved');
      refreshPod();
    },
  };
}

// Remember what's typed, so the form survives a repaint (e.g. locking or unlocking the key).
function podInputs() { return { 'sel-field': (el) => { if (selection) selection[el.name] = el.value; } }; }

function podChanges(pod) {
  return {
    picked: (el) => { acceptFiles(pod, up.fromFileList(el.files)); el.value = ''; },
    filter: (el) => { sessionStorage.setItem(`bb-filter-${pod.id}`, el.value); refreshPod(); },
    'toggle-retain': (el) => document.getElementById('keep-field').classList.toggle('hidden', !el.checked),
    'encrypt-toggle': (el) => {
      el.closest('.encrypt-toggle').classList.toggle('on', el.checked);
      if (selection) selection.encrypted = el.checked;
    },
    'toggle-limit': (el) => document.getElementById('limit-field').classList.toggle('hidden', !el.checked),
  };
}

function repaintUpload() {
  const area = document.getElementById('upload-area');
  if (area) { area.innerHTML = String(uploadArea(area.dataset)); hydrate(area); }
}

function acceptFiles(pod, items) {
  const excluded = up.makeExcluder(up.getExcludes());
  const keep = [];
  const skipped = [];
  for (const it of items) (excluded(it.path) ? skipped : keep).push(it);
  if (!keep.length) {
    toast(items.length ? 'Every file matched your exclusion rules.' : 'No files found there.', 'error');
    return repaintUpload();
  }
  up.clearJob();
  selection = { podId: pod.id, items: keep, excluded: skipped.map((i) => i.path), name: up.suggestName(keep) };
  repaintUpload();
  // Select the suggested name, and make sure the button that finishes the job is on screen.
  document.querySelector('#upload-area input[name="name"]')?.select();
  document.querySelector('#upload-area button[type="submit"]')?.scrollIntoView({ block: 'nearest' });
}

// Drag and drop. While a pod's backup page is open the whole window is a drop target; anywhere
// else, stop the browser from navigating away to a dropped file.
let dragTimer = 0;
const dragsFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const dropTarget = () => (document.querySelector('.modal-backdrop') ? null : document.querySelector('#upload-area .dropzone'));

document.addEventListener('dragover', (e) => {
  if (!dragsFiles(e)) return;
  e.preventDefault();
  const ok = !!dropTarget();
  e.dataTransfer.dropEffect = ok ? 'copy' : 'none';
  document.body.classList.toggle('dragging', ok);
  clearTimeout(dragTimer); // dragover repeats while dragging, so silence means it's over
  dragTimer = setTimeout(() => document.body.classList.remove('dragging'), 200);
});
document.addEventListener('drop', async (e) => {
  if (!dragsFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove('dragging');
  const dz = dropTarget();
  if (!dz || !podCache) return;
  dz.innerHTML = '<div class="loading"><span class="spinner"></span>&nbsp; Reading files…</div>';
  try {
    acceptFiles(podCache.detail.pod, await up.fromDrop(e.dataTransfer));
  } catch (err) {
    toastError(err);
    repaintUpload();
  }
});

// ---- snapshot actions shared by pod & snapshot pages -----------------------------------

// Ensures the key is unlocked, then returns the backup's files with decrypted names.
async function sealedFiles(podId, snapshotId) {
  if (!ks.isUnlocked() && !(await openUnlock({ reason: 'This backup is end-to-end encrypted. Enter your passphrase to decrypt it on this device.' }))) return null;
  const { files } = await api('GET', `/api/snapshots/${snapshotId}`);
  return openNames(await ks.getKeyring().pod(podId), files);
}

function verifyResult(r) {
  const what = r.mode === 'storage' ? 'stored pieces' : r.mode === 'deep' ? 'files were downloaded, decrypted and' : 'files';
  return html`${r.ok
    ? html`<div class="callout">${icon('shield')}<span>${r.mode === 'storage' && r.where === 'founders'
      ? html`Every piece of ${plural(r.files, 'file')} is kept on at least one founder’s computer. Their storage apps check each piece’s fingerprint when it arrives.${r.encrypted ? ' For a full check, decrypt everything on this device too.' : ''}`
      : r.mode === 'storage'
      ? html`All pieces of ${plural(r.files, 'file')} are present and intact on the server’s disk. For a full check, decrypt everything on this device too.`
      : html`All ${plural(r.files, 'file')} (${bytes(r.bytes)}) ${r.mode === 'deep' ? 'were downloaded, decrypted and match their fingerprints exactly' : 'were read back and match their checksums exactly'}.`}</span></div>`
    : html`<div class="callout danger">${icon('alert')}<span>${plural(r.errorCount, 'file')} failed the check (${what}). ${r.where === 'founders' ? 'Pieces are missing from both founders’ computers. Check that their storage apps are running and have their folders.' : 'The disk holding this pod may be failing, or the data was altered.'}</span></div>
      <div class="list">${r.errors.map((e) => html`<div class="list-item small"><span class="grow ellipsis mono">${e.realPath || e.path}</span><span class="muted">${e.error}</span></div>`)}</div>`}`;
}

async function verifySnapshot(podId, snap) {
  const m = modal(String(html`${modalHead('Verifying backup')}<div class="modal-body"><div class="row"><span class="spinner"></span><span>${snap.encrypted || podCache?.detail?.pod.storage === 'founders' ? 'Checking every stored piece…' : 'Re-reading every piece and checking it against its fingerprint…'}</span></div></div>`), {
    actions: {
      deep: async () => {
        m.close();
        const files = await sealedFiles(podId, snap.id);
        if (!files) return;
        const r = await deepVerifySnapshot({ podId, snapshot: snap, files });
        if (!r) return;
        modal(String(html`${modalHead(r.ok ? 'Backup is healthy' : 'Problems found')}<div class="modal-body">${verifyResult(r)}<div class="modal-foot"><button class="btn primary" data-action="close-modal">Close</button></div></div>`));
        if (location.hash.includes('/backups/')) { snapCache = null; render(); } else refreshPod();
      },
    },
  });
  try {
    const r = await api('POST', `/api/snapshots/${snap.id}/verify`);
    if (snap.encrypted && r.errors.length && ks.isUnlocked()) {
      const keys = await ks.getKeyring().pod(podId);
      for (const e of r.errors) e.realPath = await keys.openName(e.path.slice(2), e.name).catch(() => e.path);
    }
    m.set(html`${modalHead(r.ok ? (snap.encrypted ? 'Storage check passed' : 'Backup is healthy') : 'Problems found')}<div class="modal-body">
      ${verifyResult(r)}
      <div class="modal-foot">
        ${snap.encrypted && r.ok ? html`<button class="btn" data-action="deep">${icon('lock')} Full check on this device</button>` : ''}
        <button class="btn primary" data-action="close-modal">Close</button></div></div>`);
    if (!snap.encrypted || !r.ok) { if (location.hash.includes('/backups/')) { snapCache = null; render(); } else refreshPod(); }
  } catch (e) {
    m.close();
    toastError(e);
  }
}

async function compareSnapshot(podId, id) {
  const { snapshots } = await api('GET', `/api/pods/${podId}/snapshots`);
  const base = snapshots.find((s) => s.id === id);
  // Encrypted and plain backups store paths differently, so only like can be compared.
  const others = snapshots.filter((s) => s.id !== id && !!s.encrypted === !!base.encrypted);
  if (!others.length) return toast(`You need at least two ${base.encrypted ? 'encrypted' : 'unencrypted'} backups to compare.`, 'error');
  if (base.encrypted && !ks.isUnlocked() && !(await openUnlock({ reason: 'These backups are encrypted. Unlock to see which files changed.' }))) return;
  const keys = base.encrypted ? await ks.getKeyring().pod(podId) : null;
  const older = others.find((s) => s.finished_at < base.finished_at && s.name === base.name) || others.find((s) => s.finished_at < base.finished_at) || others[0];
  const opt = (s) => html`<option value="${s.id}" ${s.id === older.id ? 'selected' : ''}>${s.name} · ${dateTime(s.finished_at)}</option>`;
  const m = modal(String(html`${modalHead('Compare backups')}<div class="modal-body">
    <div class="grid cols-2"><label class="field">From<select data-change="cmp">${others.map(opt)}</select></label>
      <label class="field">To<input type="text" value="${base.name} · ${dateTime(base.finished_at)}" disabled></label></div>
    <div id="cmp-out"><div class="loading"><span class="spinner"></span></div></div></div>`), {
    wide: true,
    changes: { cmp: (el) => run(+el.value) },
    actions: { 'cmp-tab': (el) => { m.el.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== el.dataset.tab)); m.el.querySelectorAll('[data-tab]').forEach((t) => t.classList.toggle('on', t === el)); } },
  });
  async function run(fromId) {
    const out = m.el.querySelector('#cmp-out');
    out.innerHTML = '<div class="loading"><span class="spinner"></span></div>';
    const r = await api('GET', `/api/snapshots/${fromId}/compare/${id}`);
    if (keys) {
      for (const f of [...r.added, ...r.removed, ...r.changed]) f.path = await keys.openName(f.path.slice(2), f.name).catch(() => '(unreadable name)');
      for (const l of [r.added, r.removed, r.changed]) l.sort((a, b) => a.path.localeCompare(b.path));
    }
    const list = (items, cls, fmt) => (items.length ? html`<div class="list">${items.map((f) => html`<div class="list-item small"><span class="grow ellipsis mono ${cls}">${f.path}</span><span class="muted">${fmt(f)}</span></div>`)}</div>` : html`<div class="empty small">None</div>`);
    out.innerHTML = String(html`
      <div class="row wrap small"><span class="badge ok">+${r.counts.added} added</span><span class="badge warn">~${r.counts.changed} changed</span><span class="badge danger">−${r.counts.removed} removed</span><span class="badge">${r.counts.unchanged} unchanged</span></div><br>
      <div class="seg"><button class="on" data-action="cmp-tab" data-tab="changed">Changed</button><button data-action="cmp-tab" data-tab="added">Added</button><button data-action="cmp-tab" data-tab="removed">Removed</button></div><br>
      <div data-pane="changed">${list(r.changed, 'diff-changed', (f) => `${bytes(f.oldSize)} → ${bytes(f.size)}`)}</div>
      <div data-pane="added" class="hidden">${list(r.added, 'diff-added', (f) => bytes(f.size))}</div>
      <div data-pane="removed" class="hidden">${list(r.removed, 'diff-removed', (f) => bytes(f.size))}</div>`);
  }
  run(older.id).catch((e) => { m.close(); toastError(e); });
}

function editSnapshot(s, after) {
  const m = modal(String(html`${modalHead('Rename backup')}<form class="modal-body" data-form="edit">
    <label class="field">Name<input type="text" name="name" value="${s.name}" required maxlength="100"></label>
    <label class="field">Note<input type="text" name="note" value="${s.note}" maxlength="500"></label>
    <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Save</button></div></form>`), {
    forms: { edit: async (d) => { await api('PATCH', `/api/snapshots/${s.id}`, d); m.close(); toast('Saved'); after(); } },
  });
}

async function deleteSnapshot(s, after) {
  if (s.pinned) return toast('This backup is pinned. Unpin it first.', 'error');
  if (!(await confirmDialog({ title: `Delete “${s.name}”?`, body: `Backup from ${dateTime(s.finished_at)} with ${plural(s.file_count, 'file')}. Data shared with your other backups stays. Only what this backup alone uses is freed.`, confirm: 'Delete', danger: true }))) return;
  const r = await api('DELETE', `/api/snapshots/${s.id}`);
  toast(`Deleted. ${bytes(r.freed)} freed.`);
  after();
}

// ---- snapshot browser ------------------------------------------------------------------

let snapCache = null; // { id, snapshot, files, keyId }

async function viewSnapshot(seq, podId, sid, query) {
  if (!snapCache || snapCache.id !== sid || query.get('refresh')) {
    const r = await api('GET', `/api/snapshots/${sid}`);
    snapCache = { id: sid, ...r, keyId: null };
    if (!r.snapshot.encrypted) r.files.forEach((f) => { f.realPath = f.path; });
  }
  const detail = podCache?.detail?.pod?.id === podId ? podCache.detail : await api('GET', `/api/pods/${podId}`);
  const { snapshot: s, files } = snapCache;
  const enc = !!s.encrypted;

  const head = html`
    <div class="crumbs"><a href="#/">Pods</a> <span>/</span> <a href="#/pods/${podId}">${detail.pod.name}</a> <span>/</span> <span>${s.name}</span></div>
    <div class="page-head">
      <div class="grow">
        <div class="row wrap"><h1>${s.name}</h1>
          ${enc ? html`<span class="badge brand" title="Only you can read this backup">${icon('lock')}End-to-end encrypted</span>` : ''}
          ${s.pinned ? html`<span class="badge brand">${icon('pin')}Pinned</span>` : ''}
          ${s.verify_ok === 1 ? html`<span class="badge ok">${icon('shield')}Verified ${ago(s.verified_at)}</span>` : s.verify_ok === 0 ? html`<span class="badge danger">${icon('alert')}Damaged</span>` : ''}
        </div>
        <p>${dateTime(s.finished_at)} · ${plural(s.file_count, 'file')} · ${bytes(s.logical_bytes)} · added ${bytes(s.new_bytes)} of new data${s.reused_files ? ` · ${plural(s.reused_files, 'file')} unchanged from earlier` : ''}</p>
        ${s.note ? html`<p class="small">“${s.note}”</p>` : ''}
      </div>
      ${enc ? html`<button class="btn primary" data-action="zip-all" ${ks.isUnlocked() ? '' : 'disabled'}>${icon('download')} Download all (.zip)</button>`
        : html`<a class="btn primary" href="/api/snapshots/${sid}/zip" download>${icon('download')} Download all (.zip)</a>`}
      <div class="menu-wrap">
        <button class="btn" data-action="toggle-menu">${icon('more')} More</button>
        <div class="menu hidden">
          <button data-action="verify">${icon('shield')} Verify integrity</button>
          <button data-action="compare">${icon('compare')} Compare with…</button>
          <button data-action="pin">${icon('pin')} ${s.pinned ? 'Unpin' : 'Pin'}</button>
          <button data-action="edit">${icon('edit')} Rename / note</button>
          <hr><button class="danger" data-action="delete">${icon('trash')} Delete backup</button>
        </div>
      </div>
    </div>`;

  const actions = {
    verify: () => verifySnapshot(podId, s),
    compare: () => compareSnapshot(podId, sid),
    pin: async () => { await api('PATCH', `/api/snapshots/${sid}`, { pinned: !s.pinned }); snapCache = null; render(); },
    edit: () => editSnapshot(s, () => { snapCache = null; render(); }),
    delete: () => deleteSnapshot(s, () => { snapCache = null; go(`#/pods/${podId}`); }),
  };

  // Encrypted and locked: nothing to show until the key is unlocked on this device.
  if (enc && !ks.isUnlocked()) {
    return mount(seq, html`${head}
      <div class="card locked-card">
        <div class="empty">
          <div class="lock-art">${icon('lock')}</div>
          <h2>This backup is end-to-end encrypted</h2>
          <p>File names and contents can only be decrypted with your key, on your device. Not even the server can read them.</p>
          <br><button class="btn primary lg" data-action="unlock-key">${icon('unlock')} Unlock to browse</button>
        </div>
      </div>`, { actions });
  }
  if (enc && snapCache.keyId !== ks.getKeyring().keyId) {
    mount(seq, html`${head}<div class="card"><div class="loading"><span class="spinner"></span>&nbsp; Decrypting ${plural(files.length, 'file name')}…</div></div>`, { actions });
    try {
      await openNames(await ks.getKeyring().pod(podId), files);
    } catch (e) {
      return mount(seq, html`${head}<div class="callout danger">${icon('alert')}<span>${e.message}</span></div>`, { actions });
    }
    snapCache.keyId = ks.getKeyring().keyId;
    if (seq !== renderSeq) return;
  }

  const dir = (query.get('dir') || '').replace(/^\/+|\/+$/g, '');
  const prefix = dir ? `${dir}/` : '';
  const folders = new Map();
  const here = [];
  for (const f of files) {
    if (!f.realPath.startsWith(prefix)) continue;
    const rest = f.realPath.slice(prefix.length);
    const i = rest.indexOf('/');
    if (i < 0) here.push(f);
    else {
      const name = rest.slice(0, i);
      const g = folders.get(name) || { name, count: 0, size: 0 };
      g.count++;
      g.size += f.size;
      folders.set(name, g);
    }
  }
  here.sort((a, b) => a.realPath.localeCompare(b.realPath));
  const dirLink = (d) => `#/pods/${podId}/backups/${sid}${d ? `?dir=${encodeURIComponent(d)}` : ''}`;
  const crumbs = dir ? dir.split('/') : [];
  const byId = new Map(files.map((f) => [f.id, f]));

  const dlFile = (f) => (enc
    ? html`<button class="btn ghost icon sm" data-action="dl-file" data-id="${f.id}" title="Decrypt and download">${icon('download')}</button>`
    : html`<a class="btn ghost icon sm" href="/api/files/${f.id}/download" download title="Download">${icon('download')}</a>`);
  const dlFolder = (folder) => (enc
    ? html`<button class="btn ghost icon sm" data-action="zip-folder" data-prefix="${folder}" title="Decrypt and download folder as .zip">${icon('download')}</button>`
    : html`<a class="btn ghost icon sm" href="/api/snapshots/${sid}/zip?prefix=${encodeURIComponent(folder)}" download title="Download folder as .zip">${icon('download')}</a>`);

  const fileRow = (f, showPath) => html`<tr>
    <td class="ellipsis">${icon('file', 'file-icon')} ${showPath ? html`<span class="faint">${f.realPath.slice(0, f.realPath.lastIndexOf('/') + 1)}</span>` : ''}${f.realPath.split('/').pop()}</td>
    <td class="muted">${bytes(f.size)}</td>
    <td class="muted" title="${dateTime(f.mtime)}">${dateOnly(f.mtime)}</td>
    <td class="actions">
      <button class="btn ghost icon sm" data-action="history" data-id="${f.id}" title="Other versions">${icon('history')}</button>
      ${dlFile(f)}
    </td></tr>`;

  const table = (rows) => html`<div class="table-wrap"><table class="table files"><thead><tr><th>Name</th><th>Size</th><th>Modified</th><th></th></tr></thead><tbody id="file-rows">${rows}</tbody></table></div>`;

  const rows = html`
    ${dir ? html`<tr class="clickable" tabindex="0" data-action="nav" data-href="${dirLink(crumbs.slice(0, -1).join('/'))}"><td colspan="4">${icon('back')} <span class="muted">Up one level</span></td></tr>` : ''}
    ${[...folders.values()].sort((a, b) => a.name.localeCompare(b.name)).map((g) => html`<tr class="clickable" tabindex="0" data-action="nav" data-href="${dirLink(prefix + g.name)}">
      <td class="ellipsis">${icon('folder', 'folder-icon')} <b>${g.name}</b></td><td class="muted">${bytes(g.size)}</td><td class="muted">${plural(g.count, 'file')}</td>
      <td class="actions">${dlFolder(prefix + g.name)}</td></tr>`)}
    ${here.map((f) => fileRow(f, false))}`;

  mount(seq, html`${head}
    <div class="card pad-0">
      <div class="row wrap toolbar">
        <div class="crumbs grow flush">${icon('folder', 'folder-icon')} <a href="${dirLink('')}">${s.name}</a>${crumbs.map((c, i) => html` <span>/</span> <a href="${dirLink(crumbs.slice(0, i + 1).join('/'))}">${c}</a>`)}</div>
        <div class="search-box"><input type="search" placeholder="Search all files…" data-input="search" aria-label="Search files"></div>
      </div>
      ${table(rows)}
      ${!folders.size && !here.length ? html`<div class="empty small">This folder is empty.</div>` : ''}
    </div>
    ${enc ? html`<p class="tiny faint center-text">${icon('lock')} Files are decrypted on this device as you download them.</p>` : ''}`, {
    actions: {
      ...actions,
      nav: (el) => go(el.dataset.href),
      history: (el) => showHistory(podId, byId.get(+el.dataset.id).realPath, enc),
      'dl-file': (el) => downloadSealedFile({ podId, snapshotId: sid, file: byId.get(+el.dataset.id) }),
      'zip-folder': (el) => {
        const folder = el.dataset.prefix;
        const parent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/') + 1) : '';
        const list = files.filter((f) => f.realPath.startsWith(`${folder}/`));
        return downloadSealedZip({ podId, snapshotId: sid, files: list, zipName: folder.split('/').pop(), stripPrefix: parent });
      },
      'zip-all': () => downloadSealedZip({ podId, snapshotId: sid, files, zipName: s.name }),
    },
    inputs: {
      search: (el) => {
        const q = el.value.trim().toLowerCase();
        const body = document.getElementById('file-rows');
        if (!q) { body.innerHTML = String(rows); return; }
        const hits = files.filter((f) => f.realPath.toLowerCase().includes(q));
        body.innerHTML = String(html`${hits.slice(0, 500).map((f) => fileRow(f, true))}${hits.length > 500 ? html`<tr><td colspan="4" class="muted small">Showing 500 of ${hits.length} matches. Refine your search.</td></tr>` : ''}${!hits.length ? html`<tr><td colspan="4" class="muted small">No files match “${q}”.</td></tr>` : ''}`);
      },
    },
  });
}

async function showHistory(podId, path, encrypted = false) {
  let query = path;
  if (encrypted) query = `e:${await (await ks.getKeyring().pod(podId)).pathId(path)}`;
  const { versions } = await api('GET', `/api/pods/${podId}/history?path=${encodeURIComponent(query)}`);
  modal(String(html`${modalHead('Version history')}<div class="modal-body">
    <p class="mono small ellipsis">${path}</p>
    <div class="list">${versions.map((v, i) => {
      const changed = i === versions.length - 1 || versions[i + 1].crc32 !== v.crc32 || versions[i + 1].size !== v.size;
      return html`<div class="list-item">
        <div class="grow"><div class="strong small">${v.snapshot_name} · ${dateTime(v.finished_at)}</div><div class="meta">${bytes(v.size)} · modified ${dateTime(v.mtime)} ${changed ? '' : '· same as previous'}</div></div>
        ${changed ? html`<span class="badge ${i === 0 ? 'brand' : ''}">${i === 0 ? 'Latest' : 'Changed'}</span>` : ''}
        ${encrypted ? html`<button class="btn sm" data-action="dl-version" data-i="${i}" title="Decrypt and download this version">${icon('download')}</button>`
          : html`<a class="btn sm" href="/api/files/${v.id}/download" download title="Download this version">${icon('download')}</a>`}</div>`;
    })}</div></div>`), {
    wide: true,
    actions: {
      'dl-version': (el) => {
        const v = versions[+el.dataset.i];
        return downloadSealedFile({ podId, snapshotId: v.snapshot_id, file: { id: v.id, size: v.size, mtime: v.mtime, realPath: path } });
      },
    },
  });
}

// ---- account settings ------------------------------------------------------------------

async function viewSettings(seq) {
  const [{ tokens }, sys, vaultInfo] = await Promise.all([api('GET', '/api/tokens'), api('GET', '/api/system'), api('GET', '/api/vault')]);
  const theme = getTheme();
  mount(seq, html`
    <div class="page-head"><div class="grow"><h1>Settings</h1><p>Your account, encryption, appearance and automation.</p></div></div>
    <div class="grid cols-2">
      ${encryptionCard(me, vaultInfo)}
      <form class="card stack" data-form="profile">
        <h3>Profile</h3>
        <label class="field">Name<input type="text" name="name" value="${me.name}" required maxlength="60"></label>
        <label class="field">Email<input type="email" value="${me.email}" disabled></label>
        <div><button class="btn primary" type="submit">Save</button></div>
      </form>
      <form class="card stack" data-form="password">
        <h3>Password</h3>
        <label class="field">Current password<input type="password" name="current" autocomplete="current-password" required></label>
        <label class="field">New password<input type="password" name="next" autocomplete="new-password" minlength="8" required></label>
        <p class="tiny faint">${sys.sharedAccounts ? 'This changes it on every server that shares accounts, and signs you out on other devices within a few minutes.' : 'Changing it signs you out on other devices.'}</p>
        <div><button class="btn primary" type="submit">Change password</button></div>
      </form>
      <div class="card stack">
        <h3>Appearance</h3>
        <div class="seg">${['auto', 'light', 'dark'].map((t) => html`<button class="${theme === t ? 'on' : ''}" data-action="theme" data-theme="${t}">${{ auto: 'System', light: 'Light', dark: 'Dark' }[t]}</button>`)}</div>
      </div>
      <div class="card stack">
        <h3>Server</h3>
        <div class="small muted">Backup Buddy ${sys.version}<br>${bytes(sys.disk.free)} free of ${bytes(sys.disk.total)} on the server’s disk</div>
        ${sys.sharedAccounts ? html`<div class="small muted">Accounts are shared with other Backup Buddy servers through ${sys.sharedAccounts}. Your name, password and encryption key are the same on all of them.</div>` : ''}
      </div>
      <div class="card stack span-all">
        <div class="row between wrap"><div><h3>API tokens & command-line backups</h3><p class="muted small">Use the CLI with a token to run scheduled backups, e.g. nightly from cron or Task Scheduler.</p></div>
          <button class="btn" data-action="new-token">${icon('plus')} New token</button></div>
        ${tokens.length ? html`<div class="card flat pad-0"><div class="list">${tokens.map((t) => html`<div class="list-item">${icon('key')}
          <div class="grow"><div class="strong">${t.name}</div><div class="meta"><span class="mono">${t.prefix}…</span> · created ${dateOnly(t.created_at)} · ${t.last_used_at ? `last used ${ago(t.last_used_at)}` : 'never used'}</div></div>
          <button class="btn sm danger" data-action="revoke" data-id="${t.id}" data-name="${t.name}">Revoke</button></div>`)}</div></div>` : ''}
        <details class="more"><summary>How to use the CLI</summary>
<pre class="snippet">${`# One-time setup (needs Node.js 24+ and a copy of Backup Buddy)
node cli.js login --server ${location.origin} --token bb_xxxxxxxx

# See your pods
node cli.js pods

# Back up a folder (only changed files are uploaded)
node cli.js backup ~/Documents --pod 1 --name "Documents" --keep 14

# List backups and restore one
node cli.js list --pod 1
node cli.js restore 42 ./restored

# Nightly at 2am (crontab -e)
0 2 * * * cd /path/to/backup-buddy && node cli.js backup ~/Documents --pod 1 --name Documents`}</pre>
        </details>
      </div>
    </div>`, {
    actions: {
      ...encryptionActions(me, { onUser: (u) => { me = u; }, rerender: () => render() }),
      theme: (el) => { localStorage.setItem('bb-theme', el.dataset.theme); applyTheme(); render(); },
      'new-token': () => {
        const m = modal(String(html`${modalHead('New API token')}<form class="modal-body" data-form="token">
          <label class="field">What’s it for?<input type="text" name="name" placeholder="e.g. Laptop nightly backup" required maxlength="60"></label>
          <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Create</button></div></form>`), {
          actions: { copy: (el) => copyText(el.dataset.text) },
          forms: {
            token: async (d) => {
              const r = await api('POST', '/api/tokens', d);
              m.set(html`${modalHead('Copy your token now')}<div class="modal-body">
                <div class="callout warn">${icon('alert')}<span>This is the only time it will be shown. Anyone with it can read and write your backups.</span></div>
                <div class="code-box sm"><span class="code">${r.token}</span><button class="btn sm" data-action="copy" data-text="${r.token}">${icon('copy')}</button></div>
                <pre class="snippet">node cli.js login --server ${location.origin} --token ${r.token}</pre>
                <div class="modal-foot"><button class="btn primary" data-action="close-modal">Done</button></div></div>`);
            },
          },
          onClose: () => render(),
        });
      },
      revoke: async (el) => {
        if (!(await confirmDialog({ title: `Revoke “${el.dataset.name}”?`, body: 'Anything using this token stops working immediately.', confirm: 'Revoke', danger: true }))) return;
        await api('DELETE', `/api/tokens/${el.dataset.id}`);
        toast('Token revoked');
        render();
      },
    },
    forms: {
      profile: async (d) => { me = (await api('PATCH', '/api/me', d)).user; toast('Profile saved'); render(); },
      password: async (d, form) => { await api('POST', '/api/me/password', d); form.reset(); toast('Password changed'); },
    },
  }, 'settings');
}
