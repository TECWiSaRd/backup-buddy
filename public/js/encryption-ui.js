// Encryption UI: unlock / set-up dialogs, the recovery key screen and the settings card.

import { html, icon, modal, modalHead, toast, copyText, confirmDialog, api, plural } from './core.js';
import * as ks from './keystore.js';
import { unwrapMaster } from './vault.js';

const fingerprint = (keyId) => (keyId || '').match(/.{1,4}/g)?.join(' ') || '';

export function keyPill(user) {
  if (!user?.encryption) return '';
  return ks.isUnlocked()
    ? html`<button class="key-pill on" data-action="lock-key" title="Your encryption key is unlocked in this tab. Click to lock it now.">${icon('unlock')}<span>Unlocked</span></button>`
    : html`<button class="key-pill" data-action="unlock-key" title="Unlock to make or open encrypted backups">${icon('lock')}<span>Locked</span></button>`;
}

function strengthMeter() {
  return html`<div class="strength" aria-live="polite"><div class="bar thin"><span id="pw-meter" data-pct="0"></span></div><span class="tiny muted" id="pw-label">Use 4+ random words or 12+ mixed characters.</span></div>`;
}
function paintStrength(root, value) {
  const s = ks.strength(value);
  const bar = root.querySelector('#pw-meter');
  bar.style.width = `${s.score * 25}%`;
  bar.style.background = ['var(--faint)', 'var(--danger)', 'var(--warn)', 'var(--brand)', 'var(--ok)'][s.score];
  root.querySelector('#pw-label').textContent = s.label ? `${s.label} passphrase` : 'Use 4+ random words or 12+ mixed characters.';
}

function downloadText(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function recoveryScreen(m, code, email, onDone) {
  m.set(html`${modalHead('Save your recovery key')}
    <form class="modal-body" data-form="saved">
      <div class="callout warn">${icon('alert')}<span><b>This is the only way back in if you forget your passphrase.</b> Nobody else, including the pod founders and whoever runs the server, can recover your encrypted backups for you.</span></div>
      <div class="recovery-code mono">${code}</div>
      <div class="row wrap">
        <button type="button" class="btn sm" data-action="copy-code">${icon('copy')} Copy</button>
        <button type="button" class="btn sm" data-action="download-code">${icon('download')} Download as .txt</button>
      </div>
      <p class="tiny muted">Keep it in a password manager or print it and store it somewhere safe, not on the same disk you’re backing up.</p>
      <label class="check"><input type="checkbox" name="ack" required><span>I’ve saved my recovery key somewhere safe</span></label>
      <div class="modal-foot"><button class="btn primary" type="submit">Done</button></div>
    </form>`);
  return {
    actions: {
      'copy-code': () => copyText(code, 'Recovery key copied'),
      'download-code': () => downloadText('backup-buddy-recovery-key.txt', `Backup Buddy recovery key\nAccount: ${email}\nCreated: ${new Date().toLocaleString()}\n\n${code}\n\nUse this to unlock your encrypted backups if you forget your passphrase.\n`),
    },
    forms: { saved: () => { m.close(); onDone(); } },
  };
}

const HTTPS_NEEDED = 'This page was opened over plain http, so your browser won’t let it encrypt or decrypt anything. Open Backup Buddy over https:// instead (whoever runs the server can turn that on). On the server’s own computer, http://localhost works too.';

function explainHttps() {
  modal(String(html`${modalHead('Encryption needs a secure connection')}<div class="modal-body">
    <p>${HTTPS_NEEDED}</p>
    <div class="modal-foot"><button class="btn primary" data-action="close-modal">OK</button></div></div>`));
  return Promise.resolve(false);
}

// Set up encryption: choose a passphrase, then save the recovery key. Resolves true when done.
export function openSetup(user, onUser) {
  if (!ks.canEncrypt()) return explainHttps();
  return new Promise((resolve) => {
    let finished = false;
    const m = modal(String(html`${modalHead('Set up end-to-end encryption')}
      <form class="modal-body" data-form="setup">
        <div class="stack small">
          <div class="row">${icon('lock')}<span>Files are encrypted <b>on your device</b> before they’re uploaded. The server and the pod founders can’t read their contents or names.</span></div>
          <div class="row">${icon('key')}<span>Your passphrase unlocks your key. It never leaves this device, and nobody can reset it for you.</span></div>
          <div class="row">${icon('layers')}<span>Your own backups still dedup and skip unchanged files, so they stay small and fast.</span></div>
        </div>
        <label class="field">Passphrase<input type="password" name="pass" autocomplete="new-password" minlength="10" required data-input="pw"></label>
        ${strengthMeter()}
        <label class="field">Repeat passphrase<input type="password" name="pass2" autocomplete="new-password" required></label>
        <label class="check"><input type="checkbox" name="ack" required><span class="small">I understand that if I lose both my passphrase and my recovery key, my encrypted backups can’t be recovered by anyone.</span></label>
        <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Create my key</button></div>
      </form>`), {
      inputs: { pw: (el) => paintStrength(m.el, el.value) },
      forms: {
        setup: async (d) => {
          if (d.pass !== d.pass2) throw new Error('The passphrases don’t match.');
          if (d.pass.length < 10) throw new Error('Use at least 10 characters.');
          if (ks.strength(d.pass).score < 2) throw new Error('That passphrase is too easy to guess. Add more words or characters.');
          const { recoveryKey, user: u } = await ks.setup(d.pass);
          onUser?.(u);
          const next = recoveryScreen(m, recoveryKey, user.email, () => { finished = true; toast('Encryption is on. Your key is unlocked in this tab.'); resolve(true); });
          Object.assign(m.handlers.actions, next.actions);
          Object.assign(m.handlers.forms, next.forms);
        },
      },
      onClose: () => { if (!finished) resolve(ks.isUnlocked()); },
    });
  });
}

// Unlock with passphrase (or recovery key). Resolves true if unlocked.
export function openUnlock({ reason } = {}) {
  if (ks.isUnlocked()) return Promise.resolve(true);
  if (!ks.canEncrypt()) return explainHttps();
  return new Promise((resolve) => {
    let ok = false;
    const passForm = () => html`${modalHead('Unlock encryption')}
      <form class="modal-body" data-form="unlock">
        <p class="muted">${reason || 'Enter your passphrase to make or open encrypted backups in this tab.'}</p>
        <label class="field">Passphrase<input type="password" name="pass" autocomplete="current-password" required></label>
        <p class="tiny faint">Stays unlocked until you lock it, reload the page, or are inactive for 30 minutes.</p>
        <div class="modal-foot"><button type="button" class="btn ghost" data-action="use-recovery">Forgot it? Use recovery key</button><span class="grow"></span><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Unlock</button></div>
      </form>`;
    const recForm = () => html`${modalHead('Unlock with recovery key')}
      <form class="modal-body" data-form="recover">
        <p class="muted">Enter the recovery key you saved when you set up encryption. Spaces, dashes and capitals don’t matter.</p>
        <textarea name="code" class="mono" rows="3" required spellcheck="false" autocomplete="off" placeholder="XXXXX-XXXXX-XXXXX-…"></textarea>
        <div class="modal-foot"><button type="button" class="btn ghost" data-action="use-pass">Use passphrase</button><span class="grow"></span><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Unlock</button></div>
      </form>`;
    const newPassForm = () => html`${modalHead('Choose a new passphrase')}
      <form class="modal-body" data-form="newpass">
        <div class="callout">${icon('check')}<span>Unlocked with your recovery key. Set a new passphrase so you don’t need the recovery key next time. Your recovery key stays the same.</span></div>
        <label class="field">New passphrase<input type="password" name="pass" autocomplete="new-password" minlength="10" required data-input="pw"></label>
        ${strengthMeter()}
        <label class="field">Repeat passphrase<input type="password" name="pass2" autocomplete="new-password" required></label>
        <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Skip for now</button><button class="btn primary" type="submit">Save passphrase</button></div>
      </form>`;
    const focus = () => setTimeout(() => m.el.querySelector('input, textarea')?.focus(), 20);
    const m = modal(String(passForm()), {
      actions: {
        'use-recovery': () => { m.set(recForm()); focus(); },
        'use-pass': () => { m.set(passForm()); focus(); },
      },
      inputs: { pw: (el) => paintStrength(m.el, el.value) },
      forms: {
        unlock: async (d) => { await ks.unlock(d.pass); ok = true; m.close(); toast('Unlocked'); },
        recover: async (d) => { await ks.unlockWithRecovery(d.code); ok = true; m.set(newPassForm()); focus(); },
        newpass: async (d) => {
          if (d.pass !== d.pass2) throw new Error('The passphrases don’t match.');
          if (ks.strength(d.pass).score < 2) throw new Error('That passphrase is too easy to guess.');
          await ks.changePassphrase(d.pass);
          m.close();
          toast('New passphrase saved');
        },
      },
      onClose: () => resolve(ok),
    });
  });
}

function changePassphrase() {
  const m = modal(String(html`${modalHead('Change passphrase')}
    <form class="modal-body" data-form="change">
      <p class="muted small">Your key and recovery key stay the same, so existing backups are unaffected.</p>
      <label class="field">New passphrase<input type="password" name="pass" autocomplete="new-password" minlength="10" required data-input="pw"></label>
      ${strengthMeter()}
      <label class="field">Repeat passphrase<input type="password" name="pass2" autocomplete="new-password" required></label>
      <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Change passphrase</button></div>
    </form>`), {
    inputs: { pw: (el) => paintStrength(m.el, el.value) },
    forms: {
      change: async (d) => {
        if (d.pass !== d.pass2) throw new Error('The passphrases don’t match.');
        if (ks.strength(d.pass).score < 2) throw new Error('That passphrase is too easy to guess.');
        await ks.changePassphrase(d.pass);
        m.close();
        toast('Passphrase changed');
      },
    },
  });
}

function showRecovery(user) {
  const m = modal(String(html`${modalHead('Show recovery key')}
    <form class="modal-body" data-form="confirm-pass">
      <p class="muted">Confirm your passphrase to see your recovery key.</p>
      <label class="field">Passphrase<input type="password" name="pass" autocomplete="current-password" required></label>
      <div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Show</button></div>
    </form>`), {
    actions: {},
    forms: {
      'confirm-pass': async (d) => {
        const { vault } = await ks.getVault();
        const master = await unwrapMaster(vault, d.pass);
        master.fill(0);
        const code = await ks.recoveryKey();
        const next = recoveryScreen(m, code, user.email, () => {});
        Object.assign(m.handlers.actions, next.actions);
        Object.assign(m.handlers.forms, next.forms);
      },
    },
  });
}

// Settings card. vaultInfo = GET /api/vault.
export function encryptionCard(user, vaultInfo) {
  const enabled = !!user.encryption;
  const visible = html`<table class="table small who-sees">
      <thead><tr><th>Who can see what</th><th>You</th><th>Server &amp; founders</th></tr></thead>
      <tbody>
        <tr><td>File contents</td><td>${icon('check')}</td><td class="muted">${icon('x')} Never</td></tr>
        <tr><td>File and folder names</td><td>${icon('check')}</td><td class="muted">${icon('x')} Never</td></tr>
        <tr><td>File sizes and dates</td><td>${icon('check')}</td><td>${icon('check')} <span class="tiny muted">for quotas and incremental backups</span></td></tr>
        <tr><td>Backup names and notes</td><td>${icon('check')}</td><td>${icon('check')} <span class="tiny muted">keep them generic</span></td></tr>
      </tbody></table>`;
  const insecure = ks.canEncrypt() ? '' : html`<div class="callout warn">${icon('alert')}<span>${HTTPS_NEEDED}</span></div>`;
  if (!enabled) {
    return html`<div class="card stack span-all">
      <div class="row between wrap"><div><h3>${icon('lock')} End-to-end encryption</h3><p class="muted small">Encrypt backups on your device so only you can read them, not even the people hosting your pod.</p></div>
        <button class="btn primary" data-action="setup-encryption">${icon('lock')} Set up encryption</button></div>
      ${insecure}
      ${visible}
    </div>`;
  }
  const unlocked = ks.isUnlocked();
  return html`<div class="card stack span-all">
    ${insecure}
    <div class="row between wrap">
      <div><h3>${icon('lock')} End-to-end encryption <span class="badge ok">On</span> <span class="badge ${unlocked ? 'brand' : ''}">${unlocked ? 'Unlocked in this tab' : 'Locked'}</span></h3>
        <p class="muted small">Key fingerprint <span class="mono">${fingerprint(user.encryption.keyId)}</span> · ${plural(vaultInfo.encryptedBackups, 'encrypted backup')}</p></div>
      <div class="row wrap">
        ${unlocked ? html`<button class="btn" data-action="lock-key">${icon('lock')} Lock now</button>` : html`<button class="btn primary" data-action="unlock-key">${icon('unlock')} Unlock</button>`}
      </div>
    </div>
    <div class="row wrap">
      <button class="btn sm" data-action="change-passphrase" ${unlocked ? '' : 'disabled title="Unlock first"'}>${icon('key')} Change passphrase</button>
      <button class="btn sm" data-action="show-recovery" ${unlocked ? '' : 'disabled title="Unlock first"'}>${icon('shield')} Show recovery key</button>
      ${vaultInfo.encryptedBackups === 0 ? html`<button class="btn sm ghost danger" data-action="remove-encryption">Turn off encryption</button>` : ''}
    </div>
    ${visible}
  </div>`;
}

export function encryptionActions(user, { onUser, rerender }) {
  return {
    'setup-encryption': async () => { if (await openSetup(user, onUser)) rerender(); },
    'change-passphrase': () => changePassphrase(),
    'show-recovery': () => showRecovery(user),
    'remove-encryption': async () => {
      if (!(await confirmDialog({ title: 'Turn off encryption?', body: 'Your key is deleted. You have no encrypted backups, so nothing is lost. You can set up a new key later.', confirm: 'Turn off', danger: true }))) return;
      const r = await api('DELETE', '/api/vault');
      ks.lock();
      onUser?.(r.user);
      toast('Encryption turned off');
      rerender();
    },
  };
}
