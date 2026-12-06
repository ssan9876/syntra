# Sign in to LDAP-only applications

Some applications cannot do SAML or OpenID Connect and only check a password
against an LDAP directory: Jenkins, Proxmox VE, Nextcloud, a NAS. Syntra can
answer them. It runs a read-only LDAP listener: applications bind to check a
password and search for people and groups, and nothing they send can change
anything.

**You need:**

- The LDAP listener running (step 1), with a TLS certificate.
- `access.manage` to add the application, and `token.manage` for a service
  account's app password.

## How it fits together

- **One LDAP application per application that connects.** It has a **base
  DN**, by default `dc=<tenant-slug>,dc=syntra` (a second one in the same
  tenant gets `dc=<app-slug>,dc=<tenant-slug>,dc=syntra`). A base DN is
  unique across the installation.
- **The bind DN chooses the application.** People bind as
  `uid=<login>,ou=people,<base DN>`, service accounts as
  `uid=<login>,ou=services,<base DN>`. The application is the one whose base
  DN ends the bind DN. A connection sees that application's tree only.
- **Who appears.** People assigned to the application (directly, through a
  group or through an org unit) under `ou=people`, as `inetOrgPerson`. Their
  active groups under `ou=groups`, as `groupOfNames`, with members limited to
  those people.
- **Passwords.** A bind takes an **app password**, made for one application.
  It looks like `sap_k3m9x2pq_abcde-fghjk-mnpqr-stuvw-xyz12`; the middle part
  identifies it, so a bind checks one password whatever the person holds. The
  primary password is refused unless you turn it on for that application,
  and also while the person's second-factor verification is locked; an app
  password still works then. Every bind goes through the sign-in policy and is audited as `ldap.bind`. A
  policy rule that asks for a second factor refuses the bind: LDAP has no way
  to answer one.
- **Failed binds** are throttled per login on each application (5 in 15
  minutes) and per client address (20). A throttled login or address gets
  *busy* for 1 minute, doubling on each repeat up to an hour; the first refusal
  of each block is audited as `ldap.bind_throttled`. A block refuses primary
  passwords and anything else not shaped like an app password. An app password
  is still checked and still binds, so wrong guesses cannot stop an
  application's service account or the people using app passwords. This is
  separate from the account lockout: LDAP failures never lock portal sign-in.
- **All binds**, successful or not, are limited to 600 a minute from one
  address and 6,000 a minute for the tenant. Over the limit a bind gets *busy*.
  `AUTH_RATE_LIMIT_MAX` does not apply to the listener.
- **Open connections** are re-checked on every search. A revoked or expired
  app password, a deactivated login or a person no longer assigned gets
  *insufficient access* and the connection is closed.

Entries:

| Entry | DN | Attributes |
|---|---|---|
| Person | `uid=jane,ou=people,dc=acme,dc=syntra` | `objectClass` (`inetOrgPerson`), `uid`, `cn`, `sn`, `givenName`, `mail`, `displayName`, `memberOf`; `entryUUID` when asked for by name or `+` |
| Group | `cn=Admins,ou=groups,dc=acme,dc=syntra` | `objectClass` (`groupOfNames`), `cn`, `member`; `entryUUID` |
| Root DSE | empty DN | `supportedLDAPVersion`, `namingContexts` (after a bind), `supportedControl`, `supportedExtension` |

Searches support base, one-level and subtree scope; `&`, `|`, `!`, `=`, `=*`,
substrings, `~=` (treated as `=`), and `>=` and `<=` (case-insensitive text
order; no order on DN-valued attributes such as `member`); the size limit and
the paged results control; StartTLS and *Who am I?* (`ldapwhoami`).
Extensible matches match nothing. Add, modify, delete, rename and compare
answer *unwilling to perform*.

CI runs `ldapwhoami` and `ldapsearch` from OpenLDAP against the listener on
every change: StartTLS and LDAPS binds with app passwords, people, groups,
paging, a wrong password and a refused write.

## 1. Run the listener

The listener is its own process. It needs the API's environment (database,
session secret, master key, mail) and a certificate.

| Variable | Default | |
|---|---|---|
| `LDAP_PORT` | `389` | Plain LDAP with StartTLS. `off` turns it off. |
| `LDAPS_PORT` | `636` | LDAPS. Needs the certificate. `off` turns it off. |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | | PEM certificate chain and key. |
| `LDAP_HOST` | `0.0.0.0` | |
| `LDAP_BIND_RATE_LIMIT_MAX` | `600` | Binds a minute from one address. |
| `LDAP_BIND_RATE_LIMIT_TENANT_MAX` | ten times the above | Binds a minute for one tenant. |
| `LDAP_ALLOW_PLAINTEXT_BIND` | `false` | `true` accepts a password without TLS. Lab use only. |

**Docker Compose:** put `fullchain.pem` and `privkey.pem` in `./ldap-tls`, add
to `.env`:

```
LDAP_TLS_CERT_FILE=/tls/fullchain.pem
LDAP_TLS_KEY_FILE=/tls/privkey.pem
```

and start it with `docker compose --profile ldap up -d`.

To keep it running across updates, add `COMPOSE_PROFILES=ldap` to `.env`
instead of passing `--profile`. `docker compose up -d`, `syntra-ct-update` and
a console update then pull and restart the listener with the rest. Without
it, the listener stays on the version it was started with.

**Helm:** set `ldap.enabled: true`. It uses the first `ingress.tls` Secret
unless `ldap.tls.secretName` names another. Set `ldap.service.type` to
`LoadBalancer` or `NodePort` to reach it from outside the cluster, and
`ldap.allowFrom` to limit who can connect.

**Release layout or a checkout:** `pnpm start:ldap`.

Check it answers:

```
ldapsearch -H ldaps://idm.example.com -x -b "" -s base supportedLDAPVersion
```

## 2. Add the application

1. **Applications → Add application → By hand**. Name it, choose **Sign-in:
   LDAP**, and **Save**.
2. Open it. In the **LDAP** panel, check the **Base DN**, and the
   **Attributes** mapping to person fields. **Save LDAP settings**.
3. **Assignments**: add the people, groups or org units who may sign in.
4. Copy **Bind DN for people** and **Bind DN for service accounts** from the
   panel; the application needs them.

## 3. Make passwords

- **A person**: in the portal, **Security → App passwords**, choose the
  application, name it, choose **Expires** and **Create app password**. This needs a sign-in with
  a second factor from the last 10 minutes; if it has been longer, **Sign in
  again** asks for one. The password and the bind DN are shown once.
- **A service account** for the application's searches: **Accounts →** the
  service account **→ App passwords**, from a console session elevated in the
  last 10 minutes. Make the account a service account first.

**Expires** is **Never**, **In 30 days**, **In 90 days** or **In 1 year**,
chosen when the app password is made. It cannot be changed afterwards: make a
new one and revoke the old. Over the API, `expiresAt` takes any future date.

After its expiry an app password no longer binds. The application gets
*invalid credentials*, the same answer as for an unknown password; the
`ldap.bind` event records the reason `app_password_expired`. A connection
that bound with it is closed at its next search.

The portal list and every account's page in the console list the app
passwords, with when each was made, last used and expires, and **Revoke**.
One past its expiry shows **Expired** and the date.

## See who binds

An LDAP application's page in the console has two read-only lists. Both need
`audit.read`.

- **Recent binds**: the 10 newest `ldap.bind` events of the application, with
  time, login, address and result. **All binds in Activity** opens **Activity
  → All events** filtered to them. A bind the sign-in policy refused after the
  password was accepted is recorded as `ldap.bind_denied` on the account, and
  is in Activity only.
- **Blocked now**: the logins and addresses the bind throttle is refusing,
  with the time each block lifts. A login is blocked on this application
  only; an address is blocked on every LDAP application of the tenant. A
  block lifts by itself, and there is no unblock.

`GET /api/admin/applications/{id}/ldap/activity` returns both lists.

## Jenkins

Install the **LDAP** plugin. **Manage Jenkins → Security → Security Realm →
LDAP**:

| Field | Value |
|---|---|
| Server | `ldaps://idm.example.com:636` |
| root DN | `dc=acme,dc=syntra` |
| User search base | `ou=people` |
| User search filter | `uid={0}` |
| Group search base | `ou=groups` |
| Group membership | **Search for LDAP groups containing user**, filter `(member={0})` |
| Manager DN | `uid=svc-jenkins,ou=services,dc=acme,dc=syntra` |
| Manager Password | the service account's app password |
| Display Name LDAP attribute | `displayName` |
| Email Address LDAP attribute | `mail` |

**Test LDAP settings** with a person's login and app password. Jenkins binds
as the manager to find the person, then as the person to check the password.

If Jenkins does not trust the certificate, import it into the Java trust store
Jenkins runs with.

## Proxmox VE

**Datacenter → Permissions → Realms → Add → LDAP Server**:

| Field | Value |
|---|---|
| Realm | `syntra` |
| Base Domain Name | `ou=people,dc=acme,dc=syntra` |
| User Attribute Name | `uid` |
| Server | `idm.example.com` |
| Port | `636` |
| Mode | **LDAPS** (or **LDAP+StartTLS** on 389) |
| Verify Certificate | on |
| Bind User | `uid=svc-proxmox,ou=services,dc=acme,dc=syntra` |
| Password | the service account's app password |

For **Sync Options**: **Group DN** `ou=groups,dc=acme,dc=syntra`, **Group
Filter** `(objectClass=groupOfNames)`, **Group Name Attr.** `cn`, **E-Mail
attribute** `mail`. **Sync** imports people and groups; give the groups
permissions under **Datacenter → Permissions**. People sign in as
`jane@syntra` with their app password.

## When a bind is refused

The application sees *invalid credentials* for every refusal. The cause is in
**Activity** (event `ldap.bind`, with the reason) and in the listener's log:

| Log line | What to do |
|---|---|
| `ldap bind failed: wrong password or unknown login` | Check the login in the bind DN and the app password. |
| `ldap bind failed: app password expired` | Make a new app password and enter it in the application. |
| `ldap bind failed: person is not assigned to the application` | Assign them on the application. |
| `ldap bind failed: login is locked out` | The account is locked for portal sign-in too. Unlock it, or wait for the lock to lift. |
| `ldap bind failed: too many failed binds for this login or address` | Wait for the block to lift (1 minute, doubling on each repeat), or bind with an app password: those are not blocked. |
| `ldap bind failed: sign-in policy requires a second factor` | Exclude the application from that rule. |
| `ldap bind failed: DN names no LDAP application` | Check the base DN at the end of the bind DN. |
| `ldap bind failed: rate limit reached` | Wait a minute. `LDAP_BIND_RATE_LIMIT_MAX` sets the limit for one address, `LDAP_BIND_RATE_LIMIT_TENANT_MAX` for the tenant. |

A bind without TLS answers *confidentiality required*: use LDAPS or StartTLS.
An empty password answers *unwilling to perform*.

Revoking an app password stops new binds at once, and an open connection
that bound with it is closed at its next search. An app password that expires
ends the same way.
