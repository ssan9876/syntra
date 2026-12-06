#!/usr/bin/env bash
# Update the Syntra Compose install in /opt/syntra to another release.
#
#   syntra-ct-update            # the latest release
#   syntra-ct-update 1.26.0     # a given release
#   syntra-ct-update --check    # installed and latest versions
#   syntra-ct-update --verify <tarball> <version>
#                               # check a release's provenance, change nothing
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
# This file is also embedded in syntra-lxc.sh, which is run as a single file
# on the Proxmox host. CI fails when the two differ.
set -euo pipefail
REPO=ssan9876/syntra
DIR=/opt/syntra
DUMPS=/opt/syntra-dumps
GH_MIN=2.102.0
SELF=/usr/local/sbin/syntra-ct-update
die() { echo "syntra-ct-update: $*" >&2; exit 1; }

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

[ -f "$DIR/RELEASE.json" ] && [ -f "$DIR/.env" ] || die "No Syntra install in $DIR."
current=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DIR/RELEASE.json" | head -1)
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
grep -Eq '^[0-9]+(\.[0-9]+)*(-[0-9A-Za-z.]+)?$' <<<"$target" || die "Version \"$target\" is not a release number."
[ "$target" != "$current" ] || { echo "Syntra $current is already installed."; exit 0; }
[ "$(printf '%s\n%s\n' "$current" "$target" | sort -V | tail -1)" = "$target" ] \
  || die "Downgrade from $current to $target refused. Restore a dump from $DUMPS instead."

base="https://github.com/$REPO/releases/download/v$target"
echo "==> Downloading Syntra $target"
curl -fsSL -o "$tmp/syntra-$target.tar.gz" "$base/syntra-$target.tar.gz" || die "Release $target could not be downloaded."
curl -fsSL -o "$tmp/syntra-$target.tar.gz.sha256" "$base/syntra-$target.tar.gz.sha256" || die "Checksum for $target could not be downloaded."
(cd "$tmp" && sha256sum -c --quiet "syntra-$target.tar.gz.sha256") || die "Checksum of release $target does not match."
verify_provenance "$tmp/syntra-$target.tar.gz" "$target"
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
  SYNTRA_CT_UPDATE_REPLACED=1 exec "$SELF" "$target"
fi

cd "$DIR"
umask 077
mkdir -p "$DUMPS" && chmod 0700 "$DUMPS"
dump="$DUMPS/pre-$target-from-$current-$(date +%Y%m%d-%H%M%S).dump"
echo "==> Dumping the database to $dump"
docker compose exec -T postgres pg_dump -U syntra -Fc syntra > "$dump" || die "Database dump failed. Nothing was changed."

# Only what the release ships is replaced. A folder of the operator's own
# beside it (certs, ldap-tls) is mounted by the override file and stays.
echo "==> Replacing the release's files in $DIR"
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
docker compose pull --quiet
docker compose up -d --wait --wait-timeout 300 \
  || die "Syntra $target did not become healthy. See: cd $DIR && docker compose logs api. Previous files: /opt/syntra.prev-$current. Database before the update: $dump."
echo "Updated Syntra $current to $target."
