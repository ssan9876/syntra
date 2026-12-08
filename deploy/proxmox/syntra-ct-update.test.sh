#!/usr/bin/env bash
#
# Runs the shipped syntra-ct-update end to end against stubs for curl, docker
# and systemctl: a console request, its progress file, and --console-updates.
#
# It writes /opt/syntra, /etc/systemd/system and /usr/local/sbin, so it runs
# only as root on a machine made for it:
#
#   docker run --rm -v "$PWD":/src:ro -e SYNTRA_CT_TEST_DISPOSABLE=1 \
#     debian:13-slim bash /src/deploy/proxmox/syntra-ct-update.test.sh
set -uo pipefail

[ "${SYNTRA_CT_TEST_DISPOSABLE:-}" = 1 ] && [ "$(id -u)" = 0 ] || {
  echo "syntra-ct-update.test.sh: run it as root in a disposable container (see the top of this file)." >&2
  exit 2
}

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF=/usr/local/sbin/syntra-ct-update
DIR=/opt/syntra
STATUS=$DIR/var/update.status
REQUEST=$DIR/var/request/update
STUB=/stub
FIXTURES=/fixtures

pass=0
fail=0
ok() {
  if [ "$2" = "$3" ]; then
    pass=$(( pass + 1 ))
  else
    fail=$(( fail + 1 ))
    printf 'FAIL: %s\n  expected: %s\n  actual:   %s\n' "$1" "$3" "$2" >&2
  fi
}
has() {
  case "$2" in
    *"$3"*) pass=$(( pass + 1 )) ;;
    *) fail=$(( fail + 1 )); printf 'FAIL: %s\n  expected to contain: %s\n  actual: %s\n' "$1" "$3" "$2" >&2 ;;
  esac
}

# --- stubs --------------------------------------------------------------------

mkdir -p "$STUB" "$FIXTURES"
cat > "$STUB/curl" <<'SH'
#!/usr/bin/env bash
# The last argument is the URL; -o names where it goes.
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -H) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
case "$url" in
  */releases/latest) echo '{ "tag_name": "v2.0.0" }' ;;
  */releases/download/*) cp "/fixtures/${url##*/}" "$out" 2>/dev/null || exit 22 ;;
  *) exit 22 ;;
esac
SH
cat > "$STUB/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >> /stub/docker.log
case "$*" in
  *pg_dump*) echo dump ;;
  "compose up"*) exit "$(cat /stub/up-exit 2>/dev/null || echo 0)" ;;
esac
exit 0
SH
cat > "$STUB/systemctl" <<'SH'
#!/usr/bin/env bash
echo "$*" >> /stub/systemctl.log
SH
chmod 0755 "$STUB"/*
export PATH="$STUB:$PATH"
export SYNTRA_UPDATE_CHECKSUM_ONLY=1

# A release tarball as release.yml builds it: one top-level folder.
release() {
  local version=$1 work
  work=$(mktemp -d)
  mkdir -p "$work/syntra-$version/deploy/proxmox"
  printf '{ "version": "%s" }\n' "$version" > "$work/syntra-$version/RELEASE.json"
  printf 'services:\n  api:\n    volumes:\n      - ${SYNTRA_UPDATE_VAR:-syntra-update-var}:/opt/syntra/var\n' \
    > "$work/syntra-$version/docker-compose.yml"
  cp "$HERE/syntra-ct-update.sh" "$work/syntra-$version/deploy/proxmox/syntra-ct-update.sh"
  tar -czf "$FIXTURES/syntra-$version.tar.gz" -C "$work" "syntra-$version"
  (cd "$FIXTURES" && sha256sum "syntra-$version.tar.gz" > "syntra-$version.tar.gz.sha256")
  rm -rf "$work"
}
for v in 2.0.0 3.0.0 4.0.0; do release "$v"; done

# The install: release 1.0.0, unpacked by hand.
install -m 0755 "$HERE/syntra-ct-update.sh" "$SELF"
mkdir -p "$DIR" /etc/systemd/system /etc/default
printf '{ "version": "1.0.0" }\n' > "$DIR/RELEASE.json"
printf 'SYNTRA_VERSION=1.0.0\nMASTER_KEY=keep-me\n' > "$DIR/.env"
printf 'services: {}\n' > "$DIR/docker-compose.yml"

version() { sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DIR/RELEASE.json"; }
step() { cut -f2 "$STATUS" 2>/dev/null; }
detail() { cut -f3 "$STATUS" 2>/dev/null; }
request() { printf '%s\n' "$1" > "$REQUEST"; }
run() { "$SELF" "$@" >/stub/out.log 2>&1; echo $?; }

# --- --console-updates --------------------------------------------------------

ok "refused on a release without the mount" "$(run --console-updates on)" 1
ok "nothing enabled by the refusal" "$([ -e /etc/systemd/system/syntra-ct-update-request.path ] && echo yes || echo no)" no

ok "plain update to the latest release" "$(run)" 0
ok "now on 2.0.0" "$(version)" 2.0.0
ok "no progress file while console updates are off" "$([ -e "$STATUS" ] && echo yes || echo no)" no
ok ".env is kept" "$(grep -c '^MASTER_KEY=keep-me$' "$DIR/.env")" 1
ok "SYNTRA_VERSION follows" "$(grep '^SYNTRA_VERSION=' "$DIR/.env")" SYNTRA_VERSION=2.0.0

ok "console updates on" "$(run --console-updates on)" 0
ok "request folder belongs to the API user" "$(stat -c '%u:%g %a' "$DIR/var/request")" "1000:1000 700"
ok "RELEASE_REPO set" "$(grep '^RELEASE_REPO=' "$DIR/.env")" RELEASE_REPO=ssan9876/syntra
ok "rollback declared manual" "$(grep '^RELEASE_ROLLBACK=' "$DIR/.env")" RELEASE_ROLLBACK=manual
ok "SYNTRA_UPDATE_VAR set" "$(grep '^SYNTRA_UPDATE_VAR=' "$DIR/.env")" SYNTRA_UPDATE_VAR=/opt/syntra/var
has "path unit watches the request" "$(cat /etc/systemd/system/syntra-ct-update-request.path)" "PathExists=$REQUEST"
has "service runs the request" "$(cat /etc/systemd/system/syntra-ct-update-request.service)" "ExecStart=$SELF --request"
has "path unit enabled" "$(cat /stub/systemctl.log)" "enable --now syntra-ct-update-request.path"
has "api recreated" "$(cat /stub/docker.log)" "compose up -d --wait --wait-timeout 300 api"
ok "on a second time" "$(run --console-updates on)" 0
ok "RELEASE_REPO set once" "$(grep -c '^RELEASE_REPO=' "$DIR/.env")" 1

# --- --request ----------------------------------------------------------------

ok "no request, nothing to do" "$(run --request)" 0
ok "still no progress file" "$([ -e "$STATUS" ] && echo yes || echo no)" no

request --rollback
ok "rollback refused" "$(run --request)" 1
ok "rollback reported as failed" "$(step)" failed
has "rollback says where to go" "$(detail)" "Restore a dump from /opt/syntra-dumps"
ok "request removed" "$([ -e "$REQUEST" ] && echo yes || echo no)" no

request '3.0.0; touch /stub/injected'
ok "not a release number refused" "$(run --request)" 1
ok "reported as failed" "$(step)" failed
ok "the request's text is not in the console" "$(detail)" "The update request is not a release number. Nothing was changed."
ok "nothing ran from the request" "$([ -e /stub/injected ] && echo yes || echo no)" no
ok "still on 2.0.0" "$(version)" 2.0.0

mkdir "$REQUEST"
ok "a folder as the request is refused" "$(run --request)" 1
ok "and removed, so the unit is not started again" "$([ -e "$REQUEST" ] && echo yes || echo no)" no
ln -s /etc/hostname "$REQUEST"
ok "a link as the request is refused" "$(run --request)" 1
ok "the link is removed, not its target" "$([ -e /etc/hostname ] && [ ! -L "$REQUEST" ] && echo yes || echo no)" yes

request 1.0.0
ok "downgrade refused" "$(run --request)" 1
has "downgrade reported" "$(detail)" "Downgrade from 2.0.0 to 1.0.0 refused"

request 2.0.0
ok "same version is a success" "$(run --request)" 0
ok "reported as succeeded" "$(step)" succeeded

request v3.0.0
ok "requested update" "$(run --request)" 0
ok "now on 3.0.0" "$(version)" 3.0.0
ok "reported as succeeded" "$(printf '%s %s' "$(step)" "$(detail)")" "succeeded 3.0.0"
ok "progress file readable by the API" "$(stat -c '%a' "$STATUS")" 644
ok "request removed" "$([ -e "$REQUEST" ] && echo yes || echo no)" no
ok "previous files kept" "$(sed -n 's/.*"\([0-9.]*\)" }/\1/p' /opt/syntra.prev-2.0.0/RELEASE.json)" 2.0.0
ok "a dump was taken" "$(find /opt/syntra-dumps -name 'pre-3.0.0-from-2.0.0-*.dump' | wc -l)" 1

request 9.9.9
ok "missing release refused" "$(run --request)" 1
has "missing release reported" "$(detail)" "Release 9.9.9 could not be downloaded."

echo 1 > /stub/up-exit
request 4.0.0
ok "unhealthy release fails" "$(run --request)" 1
ok "reported as failed" "$(step)" failed
has "says where the previous files are" "$(detail)" "Previous files: /opt/syntra.prev-3.0.0"
echo 0 > /stub/up-exit

# --- --check, and off ---------------------------------------------------------

before=$(cat "$STATUS")
ok "--check works" "$(run --check)" 0
ok "--check leaves the progress file alone" "$(cat "$STATUS")" "$before"

ok "console updates off" "$(run --console-updates off)" 0
ok "units removed" "$(find /etc/systemd/system -name 'syntra-ct-update-request.*' | wc -l)" 0
ok "RELEASE_REPO removed" "$(grep -c '^RELEASE_REPO=' "$DIR/.env")" 0
ok "request folder removed" "$([ -e "$DIR/var/request" ] && echo yes || echo no)" no

printf '%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
