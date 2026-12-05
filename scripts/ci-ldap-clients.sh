#!/usr/bin/env bash
#
# The LDAP listener against the OpenLDAP client tools, as an application that
# only speaks LDAP would use it: StartTLS and LDAPS, a person's and a service
# account's app password, people and groups, paging, and refusals.
#
# Needs: ldap-utils, the listener on LDAP_PORT (StartTLS) and LDAPS_PORT, its
# certificate in LDAPTLS_CACERT, and the variables apps/api/src/ldap/ci-seed.ts
# prints (LDAP_BASE_DN, LDAP_PERSON_DN, LDAP_PERSON_PASSWORD, LDAP_SERVICE_DN,
# LDAP_SERVICE_PASSWORD).

set -euo pipefail

# 127.0.0.1, not localhost: for "localhost" libldap checks the certificate
# against this machine's own host name instead, and the check fails.
PLAIN="ldap://127.0.0.1:${LDAP_PORT:-2389}"
SECURE="ldaps://127.0.0.1:${LDAPS_PORT:-2636}"
BASE="$LDAP_BASE_DN"
failures=0

pass() { echo "ok: $1"; }
fail() { echo "FAILED: $1"; failures=$((failures + 1)); }

# Runs a command expecting exit code $1, the rest is the command.
expect_exit() {
  local want=$1; shift
  local got=0
  "$@" >/tmp/ldap-out 2>&1 || got=$?
  [ "$got" = "$want" ]
}

# ---- binds -----------------------------------------------------------------

if out=$(ldapwhoami -x -ZZ -H "$PLAIN" -D "$LDAP_PERSON_DN" -w "$LDAP_PERSON_PASSWORD" 2>&1) \
   && [ "$out" = "dn:$LDAP_PERSON_DN" ]; then
  pass "StartTLS: a person binds with an app password ($out)"
else
  fail "StartTLS person bind: $out"
fi

if out=$(ldapwhoami -x -H "$SECURE" -D "$LDAP_SERVICE_DN" -w "$LDAP_SERVICE_PASSWORD" 2>&1) \
   && [ "$out" = "dn:$LDAP_SERVICE_DN" ]; then
  pass "LDAPS: a service account binds with an app password"
else
  fail "LDAPS service bind: $out"
fi

# 49: invalidCredentials.
if expect_exit 49 ldapwhoami -x -H "$SECURE" -D "$LDAP_PERSON_DN" -w 'not-the-password'; then
  pass "a wrong password is refused (49)"
else
  fail "wrong password: $(cat /tmp/ldap-out)"
fi

# 13: confidentialityRequired, a password in the clear.
if expect_exit 13 ldapwhoami -x -H "$PLAIN" -D "$LDAP_PERSON_DN" -w "$LDAP_PERSON_PASSWORD"; then
  pass "a bind without TLS is refused (13)"
else
  fail "bind without TLS: $(cat /tmp/ldap-out)"
fi

# ---- searches --------------------------------------------------------------

search() {
  ldapsearch -LLL -x -H "$SECURE" -D "$LDAP_SERVICE_DN" -w "$LDAP_SERVICE_PASSWORD" "$@"
}

people=$(search -b "ou=people,$BASE" '(objectClass=inetOrgPerson)' uid mail | grep '^uid:' | sort | tr '\n' ' ')
if [ "$people" = "uid: ldap-ada uid: ldap-bob " ]; then
  pass "people: $people"
else
  fail "people: '$people'"
fi

group=$(search -b "ou=groups,$BASE" "(member=$LDAP_PERSON_DN)" cn member)
if grep -q '^cn: LDAP readers' <<<"$group" && grep -q "^member: $LDAP_PERSON_DN" <<<"$group"; then
  pass "groups: LDAP readers lists the person"
else
  fail "groups: $group"
fi

memberof=$(search -b "$LDAP_PERSON_DN" -s base '(objectClass=*)' memberOf)
if grep -q "^memberOf: cn=LDAP readers,ou=groups,$BASE" <<<"$memberof"; then
  pass "memberOf on the person"
else
  fail "memberOf: $memberof"
fi

# One entry per page: both people arrive, over two pages.
paged=$(ldapsearch -x -H "$SECURE" -D "$LDAP_SERVICE_DN" -w "$LDAP_SERVICE_PASSWORD" \
  -E pr=1/noprompt -b "ou=people,$BASE" '(uid=ldap-*)' uid)
if [ "$(grep -c '^dn: ' <<<"$paged")" = 2 ] && grep -q 'pagedresults' <<<"$paged"; then
  pass "paged results, one entry a page"
else
  fail "paging: $paged"
fi

if expect_exit 53 ldapadd -x -H "$SECURE" -D "$LDAP_SERVICE_DN" -w "$LDAP_SERVICE_PASSWORD" -f /dev/stdin <<EOF
dn: uid=new,ou=people,$BASE
objectClass: inetOrgPerson
uid: new
cn: New
sn: New
EOF
then
  pass "writes are refused (53)"
else
  fail "add: $(cat /tmp/ldap-out)"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures LDAP client check(s) failed"
  exit 1
fi
echo "LDAP client checks passed"
