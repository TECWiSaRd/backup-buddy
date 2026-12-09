# Backup Buddy

Share backup space with someone you trust. Two people (the **founders**) start a **pod** and pledge disk space to it. Friends and family join the pod and keep their backups there. Backups are deduplicated and compressed, and can be end-to-end encrypted.

It needs [Node.js](https://nodejs.org) 24 or newer and nothing else: there are no packages to install.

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
2. When your buddy joins and adds their pledge, the pod goes live. The two pledges add up to its capacity.
3. **Invite others** with the `JOIN-…` code. Founders can require approval, limit the space per member, or accept only encrypted backups.
4. **Back up** by dropping folders anywhere on the pod page. Use the same backup name each time to keep versions together.
5. **Restore** a single file, a folder or a whole backup as a zip. You can also browse older versions of a file, compare two backups, verify a backup, pin it, or remove old ones automatically.

**Where the data lives:** everything is stored on the computer running the server. A pledge sets how large the pod may grow. It doesn't use disk space on your buddy's own computer unless they [keep a second copy](#a-second-copy-on-your-buddys-computer).

## A second copy on your buddy's computer

Either founder can keep a copy of the whole pod. The copying computer connects to the server, so it needs no open ports. It needs Node.js 24+, a copy of Backup Buddy and an API token for a founder's account.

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

On the computer with the copy:

```sh
node cli.js recover ~/backup-buddy-copy ~/backup-buddy-data
DATA_DIR=~/backup-buddy-data npm start
```

`recover` prints a temporary password for each person. Encryption passphrases and recovery keys work as before. API tokens have to be created again, including the one used for copying, and the new server should be set up for [HTTPS](#https).

To get back something deleted in the last 30 days, run `node cli.js recover ~/backup-buddy-copy` to list earlier states, then add `--as-of <entry>` to the recover command.

## Shared accounts for several servers

If you run more than one Backup Buddy server, they can share accounts: one sign-in works on all of them, and each person has the same name, password and encryption key everywhere. Pods and backups stay on each server.

Accounts live in a small separate service (`accounts/`), which you can host anywhere with HTTPS, for example on Railway with a persistent volume mounted at `/data`. Build it with `accounts/Dockerfile` from the project root, and set `ADMIN_TOKEN` to a long random secret.

Give each server its own key, then start the server with it:

```sh
ACCOUNTS_URL=https://accounts.example.com ADMIN_TOKEN=… node accounts/admin.js add mac-server
ACCOUNTS_URL=https://accounts.example.com ACCOUNTS_KEY=srv_… npm start
```

`admin.js` can also `list` servers, issue a `new-key`, or `remove` one.

- **Existing accounts move over** the first time a server connects, with their passwords and encryption keys. If someone already registered the same email elsewhere, that person must enter both passwords once to join the two accounts, so nobody can take over an account by registering its email first.
- **Each server can only see accounts that have signed in to it.**
- **Password changes** sign people out on other servers within 5 minutes.
- **If the accounts service is unreachable**, people who are signed in carry on. Signing in, registering and account changes wait until it's back.
- The service stores names, emails, password hashes and the passphrase-protected encryption vaults. It never sees backups.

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
- **Where the data is:** in Docker, a volume called `backup-buddy-data`; the container only listens on this computer (`127.0.0.1:8080`), and Tailscale passes visitors to it. To keep the backups somewhere else too, set up a [second copy](#a-second-copy-on-your-buddys-computer).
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

## Protecting the server

A [second copy](#a-second-copy-on-your-buddys-computer) covers each pod it is set up for, one folder per pod. To copy the whole server instead, including passwords and every pod, copy `DATA_DIR` while the server is stopped:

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
| `test/` | API, encryption and CLI tests |
