#!/usr/bin/env bash
# Update the Syntra Compose install in /opt/syntra to another release.
#
#   syntra-ct-update            # the latest release
#   syntra-ct-update 1.26.0     # a given release
#   syntra-ct-update --check    # installed and latest versions
#   syntra-ct-update --verify <tarball> <version>
#                               # check a release's provenance, change nothing
#   syntra-ct-update --console-updates on|off
#                               # let Administration -> Updates run this updater
#   syntra-ct-update --request  # run the update the console asked for
#
# Dumps the database first, keeps the previous files in /opt/syntra.prev-<v>,
# and replaces only the top-level files and folders the release ships: .env,
# docker-compose.override.yml and folders of your own (certs, ldap-tls) stay.
#
# A release is installed only when its Sigstore attestation names this
# repository, its release workflow and the release's tag (gh attestation
# verify, gh 2.102.0 or later). gh and jq are installed from GitHub's apt
# repository when they are missing. SYNTRA_UPDATE_CHECKSUM_ONLY=1 skips that
# check and relies on the .sha256 from the same release alone.
#
# The updater replaces itself with the one in the release it installs
# (deploy/proxmox/syntra-ct-update.sh) and hands the update over to it.
#
# Console updates: the API container writes the version to
# /opt/syntra/var/request/update, syntra-ct-update-request.path starts this
# script as root with --request, and each step is written to
# /opt/syntra/var/update.status, which the console reads. The request holds a
# release number and nothing else is accepted from it.
#
# This file is also embedded in syntra-lxc.sh, which is run as a single file
# on the Proxmox host. CI fails when the two differ.
set -euo pipefail
REPO=ssan9876/syntra
DIR=/opt/syntra
DUMPS=/opt/syntra-dumps
GH_MIN=2.102.0
SELF=/usr/local/sbin/syntra-ct-update
VAR=$DIR/var
STATUS=$VAR/update.status
REQUEST=$VAR/request/update
UNIT=syntra-ct-update-request
# The API container runs as `node`.
API_UID=1000
VERSION_RE='^[0-9]+(\.[0-9]+)*(-[0-9A-Za-z.]+)?$'

# One line the console reads: time, step, detail. Written only once an update
# has begun or the console asked for one, so --check and --verify leave the
# last update's result alone.
REPORT=${SYNTRA_CT_UPDATE_REPORT:-0}
status() {
  [ "$REPORT" = 1 ] || return 0
  mkdir -p "$VAR" && chmod 0755 "$VAR"
  printf '%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "${2:-}" > "$STATUS.tmp"
  chmod 0644 "$STATUS.tmp"
  mv -f "$STATUS.tmp" "$STATUS"
}
die() { echo "syntra-ct-update: $*" >&2; status failed "$*"; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

gh_version() {
  gh --version 2>/dev/null | sed -n 's/^gh version \([0-9][0-9.]*\).*/\1/p' | head -1
}

# A container made before the provenance check has no gh or jq, or Debian's
# older gh. Both come from apt; gh from GitHub's own repository.
install_gh() {
  local ghv
  ghv=$(gh_version) || ghv=""
  if [ -n "$ghv" ] && [ "$(printf '%s\n%s\n' "$GH_MIN" "$ghv" | sort -V | head -1)" = "$GH_MIN" ] \
    && command -v jq >/dev/null 2>&1; then
    return 0
  fi
  if [ "$(id -u)" != 0 ] || ! command -v apt-get >/dev/null 2>&1; then
    return 0
  fi
  echo "==> Installing gh and jq for the provenance check"
  (
    set -e
    export DEBIAN_FRONTEND=noninteractive
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
    chmod a+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list
    apt-get update -q
    apt-get install -y -q gh jq
  ) >"$tmp/gh-install.log" 2>&1 \
    || echo "syntra-ct-update: gh and jq were not installed: $(tail -1 "$tmp/gh-install.log")" >&2
}

# Fails closed: no gh, an old gh, no attestation or a mismatch all stop here.
verify_provenance() {
  local tarball=$1 version=$2 ghv digest work
  case "${SYNTRA_UPDATE_CHECKSUM_ONLY:-}" in
    1|true|yes)
      echo "==> Provenance check skipped: SYNTRA_UPDATE_CHECKSUM_ONLY is set" >&2
      return 0 ;;
  esac
  install_gh
  ghv=$(gh_version) || ghv=""
  [ -n "$ghv" ] || die "gh not found, so the provenance of $version cannot be checked. Install gh $GH_MIN or later, or run with SYNTRA_UPDATE_CHECKSUM_ONLY=1 to update on the checksum alone."
  [ "$(printf '%s\n%s\n' "$GH_MIN" "$ghv" | sort -V | head -1)" = "$GH_MIN" ] \
    || die "gh $ghv is older than $GH_MIN, so the provenance of $version cannot be checked. Upgrade gh, or run with SYNTRA_UPDATE_CHECKSUM_ONLY=1."
  command -v jq >/dev/null 2>&1 || die "jq not found. Install it: apt-get install jq."
  echo "==> Checking the provenance of $version"
  digest=$(sha256sum "$tarball" | cut -d' ' -f1)
  work="$tmp/provenance"
  mkdir -p "$work"
  curl -fsSL -H 'Accept: application/vnd.github+json' -o "$work/attestations.json" \
    "https://api.github.com/repos/$REPO/attestations/sha256:$digest" \
    || die "Release $version has no attestation from $REPO. Nothing was changed."
  jq -c '.attestations[]?.bundle | select(. != null)' "$work/attestations.json" > "$work/bundles.jsonl" \
    && [ -s "$work/bundles.jsonl" ] \
    || die "Release $version has no attestation from $REPO. Nothing was changed."
  # --bundle: gh needs no login, and a scratch config keeps it off root's.
  env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$work/config" XDG_CACHE_HOME="$work/cache" \
      GH_NO_UPDATE_NOTIFIER=1 GH_PROMPT_DISABLED=1 \
    gh attestation verify "$tarball" --bundle "$work/bundles.jsonl" --repo "$REPO" \
      --signer-workflow "$REPO/.github/workflows/release.yml" \
      --source-ref "refs/tags/v$version" --deny-self-hosted-runners >/dev/null \
    || die "Provenance check failed for release $version: no attestation from $REPO/.github/workflows/release.yml matches it. Nothing was changed."
}

if [ "${1:-}" = --verify ]; then
  [ $# -eq 3 ] || die "Usage: syntra-ct-update --verify <tarball> <version>"
  verify_provenance "$2" "${3#v}"
  exit 0
fi

# The request is removed before anything else, so a request that cannot be
# served does not start this unit again.
requested=""
if [ "${1:-}" = --request ]; then
  [ $# -eq 1 ] || die "Usage: syntra-ct-update --request"
  [ -e "$REQUEST" ] || [ -L "$REQUEST" ] || exit 0
  # Written by the API container: read as data, a short first line only.
  requested=$(head -c 128 "$REQUEST" 2>/dev/null | head -n 1 | tr -d '\r') || requested=""
  rm -rf -- "$REQUEST"
  REPORT=1
  if [ "$requested" = --rollback ]; then
    die "Rollback is not available on this install. Restore a dump from $DUMPS."
  fi
  requested=${requested#v}
  grep -Eq "$VERSION_RE" <<<"$requested" || die "The update request is not a release number. Nothing was changed."
  set -- "$requested"
fi

[ -f "$DIR/RELEASE.json" ] && [ -f "$DIR/.env" ] || die "No Syntra install in $DIR."
current=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DIR/RELEASE.json" | head -1)

set_env() {
  if grep -q "^$1=" "$DIR/.env"; then
    sed -i "s|^$1=.*|$1=$2|" "$DIR/.env"
  else
    echo "$1=$2" >> "$DIR/.env"
  fi
}

if [ "${1:-}" = --console-updates ]; then
  [ $# -eq 2 ] || die "Usage: syntra-ct-update --console-updates on|off"
  [ "$(id -u)" = 0 ] || die "Run --console-updates as root."
  case "$2" in
    on)
      grep -q 'SYNTRA_UPDATE_VAR' "$DIR/docker-compose.yml" \
        || die "Syntra $current cannot be updated from the console. Update first: syntra-ct-update."
      install -d -m 0755 "$VAR"
      install -d -m 0700 -o "$API_UID" -g "$API_UID" "$VAR/request"
      set_env RELEASE_REPO "$REPO"
      set_env SYNTRA_UPDATE_VAR "$VAR"
      # The console says what a failed update leaves: this updater keeps the
      # previous files and a dump, and puts neither back.
      set_env RELEASE_ROLLBACK manual
      cat > "/etc/systemd/system/$UNIT.path" <<UNIT_FILE
# Starts $UNIT.service when the console asks for an update.
[Unit]
Description=Watch for Syntra update requests from the console

[Path]
PathExists=$REQUEST
Unit=$UNIT.service

[Install]
WantedBy=paths.target
UNIT_FILE
      cat > "/etc/systemd/system/$UNIT.service" <<UNIT_FILE
# Runs the update the console asked for, as root. Not in a container, so the
# restart at the end of an update does not stop it.
# SYNTRA_UPDATE_CHECKSUM_ONLY=1 in /etc/default/syntra-ct-update skips the
# provenance check.
[Unit]
Description=Syntra update requested from the console
After=docker.service

[Service]
Type=oneshot
EnvironmentFile=-/etc/default/syntra-ct-update
ExecStart=$SELF --request
UNIT_FILE
      systemctl daemon-reload
      systemctl enable --now "$UNIT.path"
      (cd "$DIR" && docker compose up -d --wait --wait-timeout 300 api) \
        || die "Syntra did not restart. See: cd $DIR && docker compose logs api."
      echo "Console updates are on: Administration -> Updates."
      ;;
    off)
      systemctl disable --now "$UNIT.path" 2>/dev/null || true
      rm -f "/etc/systemd/system/$UNIT.path" "/etc/systemd/system/$UNIT.service"
      systemctl daemon-reload
      rm -rf "$VAR/request"
      sed -i -e '/^RELEASE_REPO=/d' -e '/^RELEASE_ROLLBACK=/d' "$DIR/.env"
      (cd "$DIR" && docker compose up -d --wait --wait-timeout 300 api) \
        || die "Syntra did not restart. See: cd $DIR && docker compose logs api."
      echo "Console updates are off."
      ;;
    *) die "Usage: syntra-ct-update --console-updates on|off" ;;
  esac
  exit 0
fi
latest() {
  curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\{0,1\}\([^"]*\)".*/\1/p' | head -1
}

if [ "${1:-}" = --check ]; then
  echo "installed: $current"
  echo "latest:    $(latest || echo unknown)"
  exit 0
fi

target=${1:-}
[ -n "$target" ] || target=$(latest) || true
[ -n "$target" ] || die "Latest release could not be read from GitHub. Pass a version, e.g. syntra-ct-update 1.26.0."
target=${target#v}
grep -Eq "$VERSION_RE" <<<"$target" || die "Version \"$target\" is not a release number."
if [ "$target" = "$current" ]; then
  echo "Syntra $current is already installed."
  status succeeded "$current"
  exit 0
fi
[ "$(printf '%s\n%s\n' "$current" "$target" | sort -V | tail -1)" = "$target" ] \
  || die "Downgrade from $current to $target refused. Restore a dump from $DUMPS instead."

# One update at a time. A second one leaves the first one's status alone.
exec 9>/run/syntra-ct-update.lock
flock -n 9 || { echo "syntra-ct-update: Another update is running." >&2; exit 1; }

# From here the console is told, when console updates are on.
[ ! -d "$VAR/request" ] || REPORT=1

base="https://github.com/$REPO/releases/download/v$target"
echo "==> Downloading Syntra $target"
status downloading "$target"
curl -fsSL -o "$tmp/syntra-$target.tar.gz" "$base/syntra-$target.tar.gz" || die "Release $target could not be downloaded."
curl -fsSL -o "$tmp/syntra-$target.tar.gz.sha256" "$base/syntra-$target.tar.gz.sha256" || die "Checksum for $target could not be downloaded."
status verifying "$target"
(cd "$tmp" && sha256sum -c --quiet "syntra-$target.tar.gz.sha256") || die "Checksum of release $target does not match."
verify_provenance "$tmp/syntra-$target.tar.gz" "$target"
status unpacking "$target"
mkdir "$tmp/new"
tar -xzf "$tmp/syntra-$target.tar.gz" --strip-components=1 -C "$tmp/new"

# The release's own updater does the update. It downloads and checks the
# release again under its own rules.
newer="$tmp/new/deploy/proxmox/syntra-ct-update.sh"
if [ -z "${SYNTRA_CT_UPDATE_REPLACED:-}" ] && [ -f "$newer" ] && ! cmp -s "$newer" "$SELF"; then
  bash -n "$newer" || die "The updater in release $target does not parse. Nothing was changed."
  echo "==> Replacing $SELF with the updater from $target"
  install -m 0755 "$newer" "$SELF.new"
  mv -f "$SELF.new" "$SELF"
  rm -rf "$tmp"
  SYNTRA_CT_UPDATE_REPLACED=1 SYNTRA_CT_UPDATE_REPORT=$REPORT exec "$SELF" "$target"
fi

cd "$DIR"
umask 077
mkdir -p "$DUMPS" && chmod 0700 "$DUMPS"
dump="$DUMPS/pre-$target-from-$current-$(date +%Y%m%d-%H%M%S).dump"
echo "==> Dumping the database to $dump"
status backing-up "$dump"
docker compose exec -T postgres pg_dump -U syntra -Fc syntra > "$dump" || die "Database dump failed. Nothing was changed."

# Only what the release ships is replaced. A folder of the operator's own
# beside it (certs, ldap-tls) is mounted by the override file and stays.
echo "==> Replacing the release's files in $DIR"
status switching "$target"
rm -rf "/opt/syntra.prev-$current"
cp -a "$DIR" "/opt/syntra.prev-$current"
for entry in "$tmp/new"/* "$tmp/new"/.[!.]*; do
  [ -e "$entry" ] || continue
  name=${entry##*/}
  case "$name" in .env|docker-compose.override.yml) rm -rf "$entry"; continue ;; esac
  rm -rf "${DIR:?}/$name"
done
cp -a "$tmp/new/." "$DIR/"
if grep -q '^SYNTRA_VERSION=' .env; then
  sed -i "s/^SYNTRA_VERSION=.*/SYNTRA_VERSION=$target/" .env
else
  echo "SYNTRA_VERSION=$target" >> .env
fi

echo "==> Starting Syntra $target"
docker compose pull --quiet || die "The images of Syntra $target could not be pulled. Previous files: /opt/syntra.prev-$current. Database before the update: $dump."
status checking "$target"
docker compose up -d --wait --wait-timeout 300 \
  || die "Syntra $target did not become healthy. See: cd $DIR && docker compose logs api. Previous files: /opt/syntra.prev-$current. Database before the update: $dump."
status succeeded "$target"
echo "Updated Syntra $current to $target."
