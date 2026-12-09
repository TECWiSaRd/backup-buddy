#!/usr/bin/env node
// Manage which Backup Buddy servers may use the accounts service.
//
//   ACCOUNTS_URL=https://… ADMIN_TOKEN=… node accounts/admin.js add mac-server
//   … node accounts/admin.js list
//   … node accounts/admin.js new-key mac-server     (replaces a lost or leaked key)
//   … node accounts/admin.js remove mac-server

const [cmd, name] = process.argv.slice(2);
const { ACCOUNTS_URL, ADMIN_TOKEN } = process.env;
if (!ACCOUNTS_URL || !ADMIN_TOKEN) {
  console.error('Set ACCOUNTS_URL and ADMIN_TOKEN.');
  process.exit(1);
}

async function call(method, path, body) {
  const res = await fetch(ACCOUNTS_URL.replace(/\/+$/, '') + path, {
    method,
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`✖ ${data.error || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  return data;
}

if ((cmd === 'add' || cmd === 'new-key') && name) {
  const { key } = await call('POST', '/admin/servers', { name, replace: cmd === 'new-key' });
  console.log(`✔ ${cmd === 'add' ? 'Added' : 'New key for'} “${name}”. Start that server with:\n`);
  console.log(`    ACCOUNTS_URL=${ACCOUNTS_URL} ACCOUNTS_KEY=${key}\n`);
  console.log('The key is shown only once. Keep it secret: it lets a server sign people in.');
} else if (cmd === 'list') {
  const { servers, accounts } = await call('GET', '/admin/servers');
  console.log(`${accounts} account(s)`);
  for (const s of servers) console.log(`  ${s.name.padEnd(24)} ${String(s.accounts).padStart(5)} accounts   last seen ${s.last_seen_at ? new Date(s.last_seen_at).toLocaleString() : 'never'}`);
} else if (cmd === 'remove' && name) {
  await call('DELETE', `/admin/servers/${encodeURIComponent(name)}`);
  console.log(`✔ Removed “${name}”. It can no longer sign anyone in.`);
} else {
  console.error('Usage: node accounts/admin.js add <name> | list | new-key <name> | remove <name>');
  process.exit(1);
}
