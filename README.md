# Backup Buddy

Share backup space with people you trust. A group shares a **pod**: everyone who keeps the pod's backups **pledges** some space for the others, and every backup is kept in more than one place. Backups are deduplicated and compressed, and can be end-to-end encrypted.

A pod's backups can live in one of three places, chosen when it's created:

- **On the founders' computers**: two people (the founders) each run the storage app, and every backup is kept on both. Friends and family join and back up into the pod.
- **On each member's own server**: every member runs Backup Buddy on their own server. Your backups stay on yours, and two copies of each are kept on other members' servers.
- **On this server**: everything is stored on the server running Backup Buddy.

It needs [Node.js](https://nodejs.org) 24 or newer and nothing else: there are no packages to install.

**Provided as is.** Backup Buddy is free software under the [MIT license](LICENSE), without any warranty. You are responsible for your own data and for what you agree to keep for others: keep more than one copy of anything important, and test your restores.

A word on terms: a **server** is a computer running Backup Buddy (the web app and everything behind it), a **storage server** is a device running only the storage app, and a **device** is whatever you use to open the web app.

## Quick start

```sh
npm start
```

Open <http://localhost:8080>, create an account and start a pod.

That's enough to try it. To host it for your buddy, see [Hosting it](#hosting-it): a one-line install for macOS and Linux, and step-by-step instructions for every system.

## HTTPS

Browsers only allow encryption on `https://` pages (and on `localhost`). If someone opens the server from another computer over plain `http://`, they can't use end-to-end encryption in the browser, and their password travels unprotected. Use one of these.

**Tailscale** (easiest if you already use it). Start the server normally, then:

```sh
npm start
tailscale serve --bg 8080      # on Linux, prefix with sudo
tailscale serve status         # shows the https:// address
```

Your buddy needs to be on your tailnet, or you can share the machine with them. Tailscale asks you to enable HTTPS certificates the first time.

**Your own certificate:**

```sh
HOST=0.0.0.0 TLS_CERT=/path/fullchain.pem TLS_KEY=/path/privkey.pem npm start
```

**A reverse proxy**, for example Caddy with a domain name:

```sh
caddy reverse-proxy --from backups.example.com --to 127.0.0.1:8080
```

On a home network you trust, `HOST=0.0.0.0 npm start` also works, without browser encryption.

## Using it

1. **Start a pod** and pledge some space. Send the `BUDDY-…` code to your buddy.
2. When your buddy joins and adds their pledge, the pod goes live. Each of you then [sets up the storage app](#founders-computers) on your own computer.
3. **Invite others** with the `JOIN-…` code. Founders can require approval, limit the space per member, or accept only encrypted backups.
4. **Back up** by dropping folders anywhere on the pod page. Use the same backup name each time to keep versions together.
5. **Restore** a single file, a folder or a whole backup as a zip. You can also browse older versions of a file, compare two backups, verify a backup, pin it, or remove old ones automatically.

**Where the data lives:** each pod chooses when it's created.

- **On the founders' computers** (the default): every backup is kept on both founders' own computers, and the server only passes pieces along. See [Founders' computers](#founders-computers).
- **On each member's own server**: see [Members' own servers](#members-own-servers).
- **On this server**: everything is stored on the computer running Backup Buddy, and the founders' pledges add up to the pod's size. A founder can [keep a second copy](#a-second-copy-of-a-server-pod) on their own computer, and can later move the pod onto the founders' computers (Settings → Where backups are kept). Moving back isn't possible.

## Founders' computers

Each founder runs the **storage app** on a computer of their own. It keeps every pod they founded, connects out to the server (so it works from anywhere, with no router settings), and waits for work:

- **New backups** arrive at the server first. Both storage apps copy them, and once both have a piece the server deletes its own copy. The server only ever holds what's still on its way.
- **Restores** fetch the pieces back from whichever founder's computer is online. If both are off, the restore says so; try again when one is on.
- **Repairs**: if a piece goes missing or is damaged on one computer, the storage app fetches a good copy from the other founder's computer.

Because every piece is on both computers, a pod holds as much as the **smaller** of the two pledges, and losing one computer loses nothing.

### Setting it up

On the pod page, choose **Set up my computer**. It creates a token for the storage app and shows the command to run:

- **Mac or Linux:** one command (it needs [Docker](https://www.docker.com/products/docker-desktop/)). It installs the storage app, keeps your pods in `~/BackupBuddyStorage` (or wherever `BACKUP_BUDDY_STORAGE_DIR` points), and starts again by itself after a restart.
- **Any computer with Node.js 24** and a copy of Backup Buddy:

  ```sh
  BB_SERVER=https://backups.example.com BB_TOKEN=bb_… node cli.js storage --dir ~/BackupBuddyStorage
  ```

  Keep it running, for example with launchd, systemd or Task Scheduler.

Use a computer that's on most of the time, with enough free space for your pledges. The pod page shows each founder's computer as online or offline, how much it holds and how much it still has to copy, and warns you if its disk has less free space than your pledge needs. Each person runs one storage app; it keeps all their pods.

### When a computer is off

New backups wait on the server until **both** computers have them. The server sets aside a limited amount of space for this: 5 GB per pod and 20 GB in total by default (`RELAY_SPACE_GB`, `RELAY_SPACE_TOTAL_GB`). When it's full, uploads pause and carry on by themselves once the founders' computers catch up. The web app and the command line both wait rather than fail.

So a pod on the founders' computers works best when both of them are on most of the time, or at least regularly.

**What the founders hold:** each founder's computer has every member's backups. Founders can't read encrypted backups, so new pods accept only end-to-end encrypted backups unless you untick that when creating the pod.

**If the server is lost:** each pod folder in the storage folder (`pod-<id>`) has the same layout as a second copy, so `node cli.js recover` turns it into a new server (see below).

## Members' own servers

In these pods every member runs their own Backup Buddy server, and there are no founders. Your backups live on your server: you back up, restore, browse versions and download zips there, as with any pod. Your server also keeps **two copies of every piece** on other members' servers (one if there are only two of you), and keeps the pieces other members send you, up to your pledge.

- **Encryption is required.** Other members only ever hold pieces they can't read, and file names are encrypted too.
- **Your share:** you can use as much of the others' space as you pledge. Every piece is kept twice, so you can back up half of your pledge. Admins can also set a smaller limit per member.
- **Where your pledge is kept:** on your server, or on a **storage server**: another device running the storage app (the same one used for founders' computers). Choose when you create or join the pod, and change it in Settings. With a storage server, your server only passes pieces along.
- **Checks and repairs:** each server checks now and then that the members holding its pieces still have the exact bytes. A copy that's missing or damaged is copied again straight away, from your server to the member with the most unused pledge (never you, and never the member that already holds the other copy). A server that can't be reached for **2 days** counts as missing, and its copies are replaced; when it comes back, the extra copies are removed.
- **Lowering your pledge:** the pieces over the new amount move to members with room. If the others don't have enough room, you're told how far you can lower it now.
- **Clean-up:** versions older than 30 days are removed unless they're pinned; the newest version of each backup is always kept. Admins can change the age or turn it off.
- **Everyone's usage is visible:** each member's pledge, how much of it they keep for others, and how big their own backups are.

### Inviting members

Whoever creates the pod is its first **admin**. Admins invite members, remove them, make other members admins and change the pod's settings.

1. On the pod page, choose **Invite a server**. You get a one-time code like `ABCD-EFGH-JKLM-NPQR`.
2. The new member signs in on their own server, chooses **Join with a code**, enters the code, their pledge and their server's address.
3. Their server joins, and from then on the servers talk to each other directly.

Behind the scenes, your server leaves one small entry with the Backup Buddy service, encrypted with a key that only the code gives. The joining server claims it, which deletes it from the service, and keeps the address encrypted on its side. Each code works once; unused codes expire after 7 days. The service never sees the code, the address or anything about your backups. Servers tell each other directly when an address changes.

**Servers must be able to reach each other.** Use an address the other members' servers can open: a [Tailscale](https://tailscale.com) machine shared with them, [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), or a public HTTPS address (see [HTTPS](#https)). The address is asked for when you create or join a pod, and can be changed in the pod's Settings (or set with `PUBLIC_URL`).

**Becoming an admin:** any member can ask. The request is shown prominently on every member's pod page and logged in the activity. It's granted after 7 days if every other non-admin member approves and no admin refuses; an admin can also approve it straight away.

**Leaving:** deleting the pod from Settings takes your server out of it. The other members delete the copies they kept for you, and your backups on your server are deleted.

### Your recovery key

When you create or join one of these pods, you get a **recovery key** (`XXXXX-XXXXX-XXXXX-XXXXX-XXXXX`). Keep it somewhere safe, away from your server: you can show it again in the pod's Settings.

The other members keep an encrypted copy of your server's records for the pod, which only your recovery key opens. If your server is lost, set up a new one, sign in (with your encryption key: your passphrase or encryption recovery key), and choose **Join with a code → Recover a lost server**. Enter the recovery key and the address of any other member's server. Your backups reappear on the new server, and their pieces are copied back from the other members in the background; restores work straight away.

## A second copy of a server pod

For pods stored on the server, either founder can keep a copy of the whole pod. The copying computer connects to the server, so it needs no open ports. It needs Node.js 24+, a copy of Backup Buddy and an API token for a founder's account.

```sh
node cli.js login --server https://backups.example.com --token bb_…
node cli.js mirror --pod 1 --to ~/backup-buddy-copy
```

The first run copies everything; later runs copy only what's new. Schedule it so the copy stays current, for example every night:

```
0 3 * * * cd /path/to/backup-buddy && /usr/bin/node cli.js mirror --pod 1 --to /home/you/backup-buddy-copy --quiet
```

The pod page shows who keeps a copy and when it was last updated, and flags it after a week.

**What's in the copy:** every member's backups, names and email addresses, the pod's messages and activity, and each person's encryption key in its passphrase-protected form. Whoever holds it can read backups that aren't encrypted, and could try guessing passphrases offline. Passwords, sign-in sessions and API tokens are left out.

**Deleted backups** stay in the copy for 30 days (`--keep-deleted <days>`), so a mistake or a damaged server doesn't take the copy with it.

### If the server is lost

On the computer with the copy (or, for a pod on the founders' computers, use `~/BackupBuddyStorage/pod-<id>` as the copy):

```sh
node cli.js recover ~/backup-buddy-copy ~/backup-buddy-data
DATA_DIR=~/backup-buddy-data npm start
```

`recover` prints a temporary password for each person. Encryption passphrases and recovery keys work as before. API tokens have to be created again, including the one used for copying, and the new server should be set up for [HTTPS](#https).

To get back something deleted in the last 30 days, run `node cli.js recover ~/backup-buddy-copy` to list earlier states, then add `--as-of <entry>` to the recover command.

## Shared accounts for several servers

If you run more than one Backup Buddy server, they can share accounts: one sign-in works on all of them, and each person has the same name, password and encryption key everywhere. Pods and backups stay on each server.

Accounts live in a small separate service (`accounts/`), which you can host anywhere with HTTPS, for example on Railway with a persistent volume mounted at `/data`. Build it with `accounts/Dockerfile` from the project root, and set `ADMIN_TOKEN` to a long random secret.

A server can join with just the address:

```sh
ACCOUNTS_URL=https://accounts.example.com npm start
```

It then signs every request with a key of its own (kept in `DATA_DIR/server-key.pem`) and solves a small proof-of-work puzzle, which makes flooding the service costly. The signature shows that requests come from the same server as before. It can't prove the server runs unmodified Backup Buddy: the code is public, so nothing can. Rate limits and small size limits do the rest.

You can also give a server a key of its own from the service's admin, which skips the puzzle:

```sh
ACCOUNTS_URL=https://accounts.example.com ADMIN_TOKEN=… node accounts/admin.js add mac-server
ACCOUNTS_URL=https://accounts.example.com ACCOUNTS_KEY=srv_… npm start
```

`admin.js` can also `list` servers, issue a `new-key`, or `remove` one.

- **Existing accounts move over** the first time a server connects, with their passwords and encryption keys. If someone already registered the same email elsewhere, that person must enter both passwords once to join the two accounts, so nobody can take over an account by registering its email first.
- **Each server can only see accounts that have signed in to it.**
- **Password changes** sign people out on other servers within 5 minutes.
- **Each server keeps its own check of your password** and a copy of your encryption vault (still locked by your passphrase).
- **If the accounts service is unreachable**, people who are signed in carry on, and people can sign in with the password that server last saw. Registering and account changes wait until it's back.
- **Logins unused for 3 months are removed from the service** to keep it small. Your account and backups on each server stay. The next time you sign in on one of your servers (or use it from the command line), it puts the login back; your other servers ask you to sign in once more to link up again. Backups, storage apps and command-line tokens on a server count as using it.
- The service stores names, emails, password hashes and the passphrase-protected encryption vaults. It never sees backups. It also passes on invites to [members' own servers](#inviting-members) pods.

## How space is saved

- Files are split into pieces based on their content (about 768 KB on average), so a small edit to a large file only adds the pieces that changed.
- Each unique piece is stored once per pod, across files, backups and members. Encrypted pieces are only shared between your own backups.
- Pieces are compressed when that actually helps. Photos, video and archives are generally left as they are.
- Files with the same path, size and modification time as last time aren't uploaded again.

## End-to-end encryption

Turn it on under **Settings**. Files are encrypted on your device before upload. You choose a passphrase and receive a recovery key.

**If you lose both the passphrase and the recovery key, nobody can recover your encrypted backups.**

| | You | Server and founders |
|---|---|---|
| File contents, file and folder names | yes | no |
| File sizes and dates, number of files, which files changed | yes | yes |
| Backup names and notes | yes | yes |

How it works: your key is 256 random bits. The server stores it only after it has been encrypted with your passphrase (PBKDF2-SHA256, 600,000 rounds, AES-256-GCM). Each pod gets its own keys, derived with HKDF. Pieces and file names are encrypted with AES-256-GCM, and pieces are identified by a keyed hash (HMAC). The browser forgets your key when you reload, lock it, or leave it idle for 30 minutes.

Limits to know about:

- The server delivers the web page that does the encrypting. Whoever controls the server could alter that code to capture your passphrase. If that matters to you, use the command-line tool from your own copy of Backup Buddy.
- Whoever has the server's database can try guessing your passphrase offline, so make it long.
- Because sizes are visible, someone running the server could recognise a widely shared file (a popular video, say) from the sizes of its pieces.

The server can check that encrypted pieces are intact on its disk. A **full check** downloads and decrypts everything on your device.

## Command line

The command-line tool is for scheduled and large backups. Create a token under **Settings → API tokens**.

```sh
node cli.js login --server https://backups.example.com --token bb_…
node cli.js pods
node cli.js backup ~/Documents --pod 1
node cli.js list --pod 1
node cli.js restore <backup-id> ./restored
node cli.js verify <backup-id> --deep
node cli.js help
```

For a nightly encrypted backup, put your passphrase in a file only you can read (`chmod 600 ~/.bb-pass`) and add a line to `crontab -e`. Cron has a short `PATH`, so use the full path to `node` (`which node`):

```
0 2 * * * cd /path/to/backup-buddy && /usr/bin/node cli.js backup ~/Documents --pod 1 --keep 14 --passphrase-file ~/.bb-pass --quiet
```

For very large restores of encrypted backups, prefer the command line. Chrome and Edge can write straight to disk, but other browsers build the whole download in memory first.

## Hosting it

The easiest way on every system is the same: run Backup Buddy in Docker, and let [Tailscale](https://tailscale.com) give it a private `https://` address that only you and the people you share it with can reach. Nothing is exposed to the internet and there are no router settings to change.

Before you start, in the [Tailscale admin console](https://login.tailscale.com/admin/dns), turn on **MagicDNS** and **HTTPS certificates** (one time, for your whole tailnet).

Pick a computer that stays on. A laptop that sleeps takes the server offline with it.

### The one-line install (macOS and Linux)

Install Docker Desktop on a Mac, or nothing on Linux (it offers to install Docker for you). Install Tailscale if you want the `https://` address. Then, in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/TECWiSaRd/backup-buddy/main/install.sh | sh
```

It downloads Backup Buddy to `~/backup-buddy`, builds and starts it in Docker, turns on `tailscale serve` and prints your address. Run the same command again to update; your backups are kept.

You can change what it does by putting settings before `sh`, for example `… | BACKUP_BUDDY_PORT=9000 sh`:

| Setting | What it does |
|---|---|
| `BACKUP_BUDDY_DIR` | Where the code goes (default `~/backup-buddy`) |
| `BACKUP_BUDDY_PORT` | The port on this computer (default `8080`) |
| `BACKUP_BUDDY_REF` | A branch or tag to install instead of `main` |
| `ACCOUNTS_URL`, `ACCOUNTS_KEY` | Join a [shared accounts service](#shared-accounts-for-several-servers) |
| `NO_TAILSCALE=1` | Skip the https step |

On Windows, or to do it by hand, follow the steps below.

### By hand

Get the code with `git clone https://github.com/TECWiSaRd/backup-buddy.git`, which makes a `backup-buddy` folder. The commands below run from inside it.

#### macOS

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and [Tailscale](https://tailscale.com/download/mac), and sign in to Tailscale.
2. In Docker Desktop, open **Settings → General** and turn on **Start Docker Desktop when you sign in to your computer**.
3. In Terminal, from the `backup-buddy` folder:

   ```sh
   docker compose up -d --build
   /Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg 8080
   ```

   The second command prints your `https://…ts.net` address.
4. Keep the Mac awake: **System Settings → Energy** (or **Battery → Options** on a laptop), turn on **Prevent automatic sleeping when the display is off**.

#### Windows

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) (it sets up WSL 2 for you) and [Tailscale](https://tailscale.com/download/windows), and sign in to Tailscale.
2. In Docker Desktop, open **Settings → General** and turn on **Start Docker Desktop when you sign in to your computer**.
3. In PowerShell, from the `backup-buddy` folder:

   ```powershell
   docker compose up -d --build
   tailscale serve --bg 8080
   ```

   The second command prints your `https://…ts.net` address.
4. Stop the PC from sleeping: **Settings → System → Power & battery → Screen and sleep**, set sleep to **Never** when plugged in.

#### Linux (including Raspberry Pi)

```sh
curl -fsSL https://get.docker.com | sh          # Docker
sudo usermod -aG docker $USER                   # then log out and back in
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up

cd backup-buddy
docker compose up -d --build
sudo tailscale serve --bg 8080                  # prints your https://…ts.net address
```

Docker and Tailscale start on boot, and so does the container. On a Raspberry Pi, use a 64-bit OS, and run it from an SSD rather than the SD card if you can: SD cards wear out under constant writes.

**Without Docker**, install Node.js 24+ and run it as a service. Save this as `/etc/systemd/system/backup-buddy.service`, adjusting the user and paths:

```ini
[Unit]
Description=Backup Buddy
After=network-online.target
Wants=network-online.target

[Service]
User=backupbuddy
WorkingDirectory=/opt/backup-buddy
Environment=DATA_DIR=/mnt/backups/backup-buddy
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now backup-buddy
```

### After it's running

- **Inviting your buddy:** they need to be on your tailnet. The simplest way is to share just this computer with them from the Tailscale admin console (**Machines → … → Share**).
- **Updating:** run the install command again, or `git pull` and then `docker compose up -d --build`. Your data is kept.
- **Where the data is:** in Docker, a volume called `backup-buddy-data`; the container only listens on this computer (`127.0.0.1:8080`), and Tailscale passes visitors to it. Pods on the [founders' computers](#founders-computers) keep only pieces in transit there; for pods on the server, set up a [second copy](#a-second-copy-of-a-server-pod).
- **Shared accounts:** to use the [shared accounts service](#shared-accounts-for-several-servers), put `ACCOUNTS_URL=…` and `ACCOUNTS_KEY=…` in a file called `accounts.env` next to `compose.yaml`, then run `docker compose up -d` again.
- **Without Tailscale**, see [HTTPS](#https) for other ways to serve it securely.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Port to listen on |
| `HOST` | `127.0.0.1` | `0.0.0.0` accepts connections from other computers |
| `DATA_DIR` | `data` next to `server.js` | Database and backup pieces |
| `TLS_CERT`, `TLS_KEY` | | Serve HTTPS directly |
| `COOKIE_SECURE` | | Set to `1` if a proxy provides HTTPS but doesn't send `X-Forwarded-Proto` |
| `RELAY_SPACE_GB` | `5` | For pods on the founders' computers: how much each pod may hold here while waiting for both founders' computers |
| `RELAY_SPACE_TOTAL_GB` | `20` | The same, for all such pods together |
| `PUBLIC_URL` | | This server's address for other members' servers, if not set in the web app |
| `DIRECTORY_URL` | the Backup Buddy service | The [accounts service](#shared-accounts-for-several-servers) that passes on invites to pods on members' own servers. Empty turns invites off |

The accounts service itself reads `PORT`, `DATA_DIR`, `ADMIN_TOKEN`, and `WORK_BITS` (the puzzle's difficulty, default `16`).

## Protecting the server

A [second copy](#a-second-copy-of-a-server-pod) covers each pod it is set up for, one folder per pod. To copy the whole server instead, including passwords and every pod, copy `DATA_DIR` while the server is stopped:

```sh
sudo systemctl stop backup-buddy
rsync -a /mnt/backups/backup-buddy/ buddy@other-computer:backup-buddy-copy/
sudo systemctl start backup-buddy
```

## Development

```sh
npm run dev    # restarts when files change
npm test
```

| Path | Contents |
|---|---|
| `server.js`, `lib/` | HTTP server, API, storage and database |
| `public/` | Web app. Parts of `public/js/` are also used by the server and CLI |
| `cli.js` | Command-line tool |
| `accounts/` | The shared accounts service, which also passes on invites |
| `test/` | Tests, including several servers working together |
