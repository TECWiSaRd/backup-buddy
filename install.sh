#!/bin/sh
# Backup Buddy installer for macOS and Linux. Run it again to update.
#
#   curl -fsSL https://raw.githubusercontent.com/TECWiSaRd/backup-buddy/main/install.sh | sh
#
# Settings (all optional), given as environment variables before `sh`:
#   BACKUP_BUDDY_DIR    where the code goes            (default: ~/backup-buddy)
#   BACKUP_BUDDY_PORT   port on this computer           (default: 8080)
#   BACKUP_BUDDY_REF    branch or tag to install        (default: main)
#   GITHUB_TOKEN        only needed if the repository is made private again
#   ACCOUNTS_URL, ACCOUNTS_KEY   join a shared accounts service (see README)
#   NO_TAILSCALE=1      don't set up https with Tailscale
#
# On a founder's computer, install the storage app instead of a server (the pod page
# gives you this command, token included):
#   BACKUP_BUDDY_STORAGE=1 BB_SERVER=https://... BB_TOKEN=bb_... sh
#   BACKUP_BUDDY_STORAGE_DIR   where your pods are kept (default: ~/BackupBuddyStorage)
#
# Your backups live in a Docker volume, not in BACKUP_BUDDY_DIR, so updating
# or reinstalling the code never touches them.

set -eu

REPO="TECWiSaRd/backup-buddy"
DIR="${BACKUP_BUDDY_DIR:-$HOME/backup-buddy}"
PORT="${BACKUP_BUDDY_PORT:-8080}"
REF="${BACKUP_BUDDY_REF:-main}"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mNote:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# `curl | sh` gives the script stdin, so questions go to the terminal instead.
has_tty() { (exec < /dev/tty) 2> /dev/null; }
ask() {
  has_tty || return 1
  printf '%s [y/N] ' "$1" > /dev/tty
  read -r answer < /dev/tty || return 1
  case "$answer" in y | Y | yes | Yes) return 0 ;; *) return 1 ;; esac
}

case "$PORT" in '' | *[!0-9]*) die "BACKUP_BUDDY_PORT must be a number." ;; esac
command -v curl > /dev/null || die "curl is needed."
command -v tar > /dev/null || die "tar is needed."
OS="$(uname -s)"

STORAGE="${BACKUP_BUDDY_STORAGE:-}"
if [ "$STORAGE" = 1 ]; then
  STORAGE_DIR="${BACKUP_BUDDY_STORAGE_DIR:-$HOME/BackupBuddyStorage}"
  if [ -z "${BB_SERVER:-}" ] || [ -z "${BB_TOKEN:-}" ]; then
    [ -f "$DIR/storage.env" ] || die "Set BB_SERVER and BB_TOKEN. The pod page gives you the whole command (Founders' computers → Set up)."
  else
    BB_SERVER="${BB_SERVER%/}"
    # Check the token now rather than after a long build.
    code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $BB_TOKEN" "$BB_SERVER/api/me" || true)"
    case "$code" in
      200) ;;
      401) die "The server didn't accept that token. Create a new setup command on the pod page." ;;
      000) die "Can't reach $BB_SERVER from this computer. Check the address, and that this computer is on the same tailnet if it uses Tailscale." ;;
      *) die "$BB_SERVER answered with HTTP $code. Is that the Backup Buddy address?" ;;
    esac
  fi
fi

# --- Docker -----------------------------------------------------------------

DOCKER="docker"
docker_works() { $DOCKER info > /dev/null 2>&1; }

if ! command -v docker > /dev/null 2>&1; then
  case "$OS" in
    Darwin)
      die "Docker isn't installed. Install Docker Desktop from https://www.docker.com/products/docker-desktop/, open it once, then run this again." ;;
    Linux)
      ask "Docker isn't installed. Install it now with Docker's official script (needs sudo)?" ||
        die "Docker is needed. Install it with: curl -fsSL https://get.docker.com | sh"
      curl -fsSL https://get.docker.com | sh
      sudo usermod -aG docker "$(id -un)" || true
      warn "You were added to the docker group. Log out and back in to use docker without sudo." ;;
    *) die "This installer supports macOS and Linux. On Windows, follow \"Hosting it\" in README.md." ;;
  esac
fi

if ! docker_works; then
  if [ "$OS" = Darwin ]; then
    say "Starting Docker Desktop..."
    open -a Docker 2> /dev/null || true
    i=0
    while ! docker_works && [ $i -lt 60 ]; do sleep 2; i=$((i + 1)); done
    docker_works || die "Docker Desktop isn't running. Open it, wait until it says it's running, then run this again."
  elif sudo -n true 2> /dev/null || has_tty; then
    DOCKER="sudo docker"
    docker_works || die "Docker isn't running. Try: sudo systemctl start docker"
  else
    die "You don't have permission to use Docker. Add yourself with: sudo usermod -aG docker $(id -un)  (then log in again)"
  fi
fi
$DOCKER compose version > /dev/null 2>&1 || die "Docker Compose is missing. Update Docker, or install the docker-compose-plugin package."

# --- Code -------------------------------------------------------------------

if [ -d "$DIR/.git" ] && command -v git > /dev/null 2>&1; then
  say "Updating the code in $DIR (git)..."
  git -C "$DIR" pull --ff-only || die "git pull failed in $DIR. Fix it there, then run this again."
else
  if [ -e "$DIR" ] && [ ! -f "$DIR/compose.yaml" ]; then
    die "$DIR exists but isn't Backup Buddy. Move it, or choose another folder with BACKUP_BUDDY_DIR."
  fi
  [ -e "$DIR" ] && say "Updating the code in $DIR..." || say "Downloading Backup Buddy to $DIR..."
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/$REPO/tarball/$REF" -o "$tmp/code.tar.gz" ||
      die "Couldn't download $REF. Check that GITHUB_TOKEN can read $REPO."
  else
    curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$tmp/code.tar.gz" ||
      die "Couldn't download $REF from github.com/$REPO. Check your internet connection and BACKUP_BUDDY_REF."
  fi
  mkdir "$tmp/code"
  tar -xzf "$tmp/code.tar.gz" -C "$tmp/code" --strip-components=1
  [ -f "$tmp/code/compose.yaml" ] || die "The download doesn't look like Backup Buddy."
  mkdir -p "$DIR"
  # Replace the code but keep this computer's own files.
  for f in "$DIR"/* "$DIR"/.[!.]*; do
    [ -e "$f" ] || continue
    case "${f##*/}" in accounts.env | storage.env | .env | data) ;; *) rm -rf "$f" ;; esac
  done
  for f in "$tmp/code"/* "$tmp/code"/.[!.]*; do
    [ -e "$f" ] && mv "$f" "$DIR/"
  done
fi

# --- Settings ---------------------------------------------------------------

cd "$DIR"

# Set a value in .env, which Compose reads.
set_env() {
  if [ -f .env ]; then
    # grep -v fails when nothing is left, which is fine.
    { grep -v "^$1=" .env || true; } > .env.new
    mv .env.new .env
  fi
  printf '%s=%s\n' "$1" "$2" >> .env
}

# --- Storage app on a founder's computer ------------------------------------

if [ "$STORAGE" = 1 ]; then
  mkdir -p "$STORAGE_DIR"
  STORAGE_DIR="$(cd "$STORAGE_DIR" && pwd)"
  if [ -n "${BB_SERVER:-}" ]; then
    if [ "$OS" = Darwin ]; then name="$(scutil --get ComputerName 2> /dev/null || hostname -s)"; else name="$(hostname -s 2> /dev/null || hostname)"; fi
    (umask 077 && printf 'BB_SERVER=%s\nBB_TOKEN=%s\nBB_STORAGE_NAME=%s\n' "$BB_SERVER" "$BB_TOKEN" "$name" > storage.env)
  fi
  set_env BACKUP_BUDDY_STORAGE_DIR "$STORAGE_DIR"
  set_env BACKUP_BUDDY_UID "$(id -u)"
  set_env BACKUP_BUDDY_GID "$(id -g)"
  say "Building and starting the storage app (the first time takes a minute)..."
  $DOCKER compose -f compose.storage.yaml up -d --build
  i=0
  until $DOCKER compose -f compose.storage.yaml logs 2> /dev/null | grep -q "Storage for"; do
    i=$((i + 1))
    [ $i -lt 30 ] || die "It didn't start. See what happened with: cd $DIR && $DOCKER compose -f compose.storage.yaml logs"
    sleep 2
  done
  say "The storage app is running. Your pods are kept in $STORAGE_DIR"
  echo
  echo "The pod page now shows your computer as online. It starts again by itself after a restart,"
  echo "as long as Docker does. To see what it's doing:"
  echo "  cd $DIR && $DOCKER compose -f compose.storage.yaml logs -f"
  exit 0
fi

if [ -n "${ACCOUNTS_URL:-}" ] || [ -n "${ACCOUNTS_KEY:-}" ]; then
  [ -n "${ACCOUNTS_URL:-}" ] && [ -n "${ACCOUNTS_KEY:-}" ] || die "Set both ACCOUNTS_URL and ACCOUNTS_KEY, or neither."
  (umask 077 && printf 'ACCOUNTS_URL=%s\nACCOUNTS_KEY=%s\n' "$ACCOUNTS_URL" "$ACCOUNTS_KEY" > accounts.env)
  say "Saved the shared accounts settings in $DIR/accounts.env."
fi

set_env BACKUP_BUDDY_PORT "$PORT"

# --- Start ------------------------------------------------------------------

say "Building and starting Backup Buddy (the first time takes a minute)..."
$DOCKER compose up -d --build

i=0
until curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; do
  i=$((i + 1))
  [ $i -lt 45 ] || die "It didn't start. See what happened with: cd $DIR && $DOCKER compose logs"
  sleep 2
done
say "Backup Buddy is running at http://localhost:$PORT"

# --- HTTPS with Tailscale ---------------------------------------------------

TS=""
if command -v tailscale > /dev/null 2>&1; then
  TS="tailscale"
elif [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
  TS="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
fi

if [ "${NO_TAILSCALE:-}" = 1 ]; then
  :
elif [ -z "$TS" ]; then
  warn "Tailscale isn't installed, so only this computer can reach Backup Buddy."
  warn "To share it privately over https, install Tailscale (https://tailscale.com/download) and run this again."
else
  run_ts="$TS"
  if [ "$OS" = Linux ] && [ "$(id -u)" != 0 ]; then run_ts="sudo $TS"; fi
  current="$($TS serve status 2> /dev/null || true)"
  if printf '%s' "$current" | grep -q "127.0.0.1:$PORT"; then
    served=1
  elif printf '%s' "$current" | grep -q "https://"; then
    warn "Tailscale is already serving something else on this computer, so I left it alone."
    warn "To share Backup Buddy too, see \"tailscale serve --help\" (for example a different --https port)."
    served=skip
  elif [ "$run_ts" != "$TS" ] && ! sudo -n true 2> /dev/null && ! has_tty; then
    served=0
  else
    say "Turning on https with Tailscale..."
    # Its own messages stay visible: if https is off for your tailnet it shows a link to turn it on.
    if $run_ts serve --bg "$PORT"; then served=1; else served=0; fi
  fi
  name="$($TS status --json 2> /dev/null | sed -n 's/.*"DNSName": *"\([^"]*\)\.".*/\1/p' | head -1)"
  if [ "$served" = skip ]; then
    :
  elif [ "$served" = 1 ] && [ -n "$name" ]; then
    say "Your private https address: https://$name"
  else
    warn "Couldn't set up https with Tailscale. Turn on MagicDNS and HTTPS certificates at"
    warn "https://login.tailscale.com/admin/dns, then run: $run_ts serve --bg $PORT"
  fi
fi

echo
echo "Open it in a browser and create the first account."
echo "To update later, run the same install command again."
