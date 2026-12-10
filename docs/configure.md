# Configuring Syntra

Every variable Syntra reads, what it does, and what it defaults to; then the
directories it reads from, the systems it provisions into, the applications
it signs people in to, and the API an integration calls. Comments in
`.env.example` and `packages/core/src/config.ts` are the source of truth for
the variables; this page collects them in one place.

- [Required](#required) and [Optional](#optional) environment variables,
  including [outgoing mail](#outgoing-mail), [`TRUST_PROXY`](#trust_proxy-and-proxy-notes),
  [bootstrap](#bootstrap-variables) and [seed](#seed-variables)
- [Where the variables go](#where-the-variables-go) — `.env`, Compose, Helm,
  the release layout
- [First-run setup](#first-run-setup) — the first tenant and administrator,
  from the browser — and [insecure-default warnings](#insecure-default-warnings)
- [Key management](#key-management) — `MASTER_KEY`, Vault Transit, AWS KMS
- [Tenants and hostnames](#tenants-and-hostnames)
- [Connecting a directory source](#connecting-a-directory-source), and
  [Active Directory as a source](#active-directory-as-a-source)
- [Connectors: provisioning into target systems](#connectors-provisioning-into-target-systems)
  — [Active Directory](#active-directory), [Microsoft Entra ID](#microsoft-entra-id),
  [SCIM 2.0](#scim-20-targets), [REST API documents](#rest-api-connector-documents)
  including [Snipe-IT](#snipe-it) and [Mattermost](#mattermost), and
  [certification and rollout](#connector-certification-capabilities-and-rollout)
- [Access: signing in, second factors and policy](#access-signing-in-second-factors-and-policy),
  including [signing in to applications](#signing-in-to-applications) and
  [setting up a SAML application](#setting-up-a-saml-application)
- [New accounts' sign-in details](#new-accounts-sign-in-details)
- [Credentials and security notifications](#credentials-and-security-notifications)
- [Machine access](#machine-access) — service accounts and API tokens
- [Provisioning into Syntra with SCIM](#provisioning-into-syntra-with-scim)
- [The administration API](#the-administration-api)
- [Personal data](#personal-data)

## Required

These have no default. The API refuses to start without them.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | The Postgres connection string, as the `syntra_app` role. |
| `PUBLIC_URL` | The origin users type. The session cookie and the WebAuthn relying party are derived from it, so it has to be the address the browser actually sees, not an internal one. |
| `SESSION_SECRET` | At least 32 characters, and not the `.env.example` placeholder — the API refuses to start on the literal placeholder value so a copied `.env` nobody edited can't run with a secret that's in the repository. |
| `MASTER_KEY` | 32 random bytes, base64-encoded. Encrypts every stored credential and signs SAML. Losing it means re-entering every secret; back it up. Generate both this and `SESSION_SECRET` with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`, run twice. Required with the default `MASTER_KEY_PROVIDER=local`; optional when Vault Transit or AWS KMS holds the master key -- see [Key management](#key-management). |
| `SMTP_URL` | Where outgoing mail (password resets, MFA-added notifications, new accounts' sign-in links) is sent. Required with the default `MAIL_TRANSPORT=smtp`; not needed when mail goes through Microsoft 365 -- see [Outgoing mail](#outgoing-mail). |

The container path (`docker-compose.yml`) additionally requires:

| Variable | Meaning |
|---|---|
| `POSTGRES_PASSWORD` | The Postgres superuser password for the `postgres` container. |
| `SYNTRA_APP_PASSWORD` | The password for the `syntra_app` role that `DATABASE_URL` connects as inside the container. Read by `infra/initdb/01-app-role.sh`; not read anywhere outside `docker-compose.yml`. |

And reads two optional ones of its own:

| Variable | Default | Meaning |
|---|---|---|
| `SYNTRA_VERSION` | `latest` | Which published release to pull: the version part of a release tag (`1.4.0` for `v1.4.0`), not the tag itself. |
| `SYNTRA_DOMAIN` | — | Required by the `docker-compose.tls.yml` overlay only: the hostname Caddy obtains a certificate for. It must resolve to this host on ports 80 and 443. Set `PUBLIC_URL=https://$SYNTRA_DOMAIN` with it, or every absolute link Syntra builds still says `http`. |

## Optional

Everything below has a default, and an install that sets none of them is a
supported, working configuration.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | The port the API listens on. |
| `SHADOW_DATABASE_URL` | — | The database `prisma migrate dev` builds and tears down to diff against. Needed only for `pnpm --filter @syntra/db migrate:dev`, not for `pnpm db:migrate`. `syntra-update` passes it to the migration step when `shared/.env` sets it, and falls back to `DATABASE_URL`. |
| `SUPERUSER_DATABASE_URL` | — | Owns the `CREATE DATABASE` the test harness performs for each worker's shard — simulates an attacker with direct database access, the threat the audit hash chain exists to detect. The API never connects with it; it reads it only to [warn about a default password](#insecure-default-warnings). On the release layout, `syntra-update` and `syntra-backup` take the **role** from it to run `pg_dump`, because a dump taken as `syntra_app` sees no rows under row-level security; without it they fall back to a role named after the database. |
| `AUTH_RATE_LIMIT_MAX` | `10` | Authentication attempts per minute, per tenant per address. |
| `AUTH_RATE_LIMIT_TENANT_MAX` | 10× `AUTH_RATE_LIMIT_MAX` | Attempts per minute, per tenant, across every address at once — the ceiling that does not move when an attacker rents more addresses. |
| `RATE_LIMIT_STORE` | `postgres` | Where rate-limit counters live. `postgres` shares one counter per key across every API process, so the limits above apply to the deployment as a whole. `memory` keeps per-process counters, which is correct only with a single process; with N processes each limit is effectively N times larger. |
| `SYNTRA_ALLOW_RESET` | unset | Tests only. The exact name of the database `pnpm db:reset` may empty. Refuses anything that is not a scratch `syntra_test_*` database unless this names the database in `DATABASE_URL` exactly — typing the name out is the point, so nobody pastes a truthy flag into the wrong shell. |
| `SYNTRA_TEST_WORKERS` | cores − 1, capped at 8 | Tests only. How many vitest workers/scratch databases the suite provisions. Force it to 1 to bisect a suspected ordering dependency, or match whatever CI pins it to. |
| `GOVERN_BUDGET_MS` | `2500` (CI: `4500`) | Tests only. The transaction-budget check's ceiling in milliseconds, for a runner slower than the machine it was calibrated on. Anything under Prisma's 5000ms interactive-transaction ceiling keeps the check meaningful. |
| `OUTBOUND_ALLOW_PRIVATE` | `false` | Whether outbound fetches to an administrator-supplied address (SAML metadata import, upstream OIDC discovery, the HR feed's SFTP connector) may resolve to anything other than ordinary public unicast: loopback, link-local, private, unique-local, carrier-grade NAT, documentation and other reserved ranges. Only the exact value `true` opens it. Off by default as an SSRF guard; the SFTP integration test opens it on purpose because it connects to a container on a private address. Never set outside tests unless self-hosting an on-premises upstream identity provider genuinely needs it. Provisioning targets have their own per-target switch instead (`allowPrivateAddresses`, below). LDAP and Active Directory sources and targets reach private, unique-local and carrier-grade NAT addresses without it; they need it only for a directory on loopback (`localhost`) or a link-local address. See [Directory addresses](#directory-addresses). |
| `SYNTRA_DEMO` | unset | `1` (or `true`) turns on demo mode, for a public demo where every visitor is an administrator. Every outbound connection a visitor can configure is refused, whatever `OUTBOUND_ALLOW_PRIVATE` or a target's own switch says; mail still goes to `SMTP_URL`. Break-glass, updates, backups and restores, credential changes and new API tokens answer `403 demo-mode`. See [Demo mode](operate.md#demo-mode). |
| `NODE_EXTRA_CA_CERTS` | unset | Node's own variable, not Syntra's, and the only way to make Syntra trust a private certificate authority — an Active Directory enterprise CA for LDAPS, or the CA in front of Vault. **Node ignores the system CA store**: `update-ca-certificates` satisfies `openssl` and `curl` and does nothing for Node, so LDAPS fails with *unable to verify the first certificate* while `openssl s_client` against the same host verifies cleanly. Point it at the CA's PEM file. |
| `SFTP_INTEGRATION` | unset | Tests only. The HR feed's SFTP integration test is skipped unless this is exactly `1`, so `pnpm test` stays hermetic. Bring the fixture up first with `pnpm sftp:up && pnpm sftp:wait`. |
| `SFTP_PORT` | `2222` | Which port the SFTP integration test connects to, if 2222 is taken. |
| `SAMBA_LDAPS_URL` | `ldaps://localhost:1637` | Tests only, for the Samba/Active Directory provisioning integration tests and the browser suite's provisioning spec. Matches `infra/docker-compose.yml`'s samba service; override only to point at a domain controller of your own. |
| `SAMBA_BASE_DN` | `DC=syntra,DC=test` | See above. |
| `SAMBA_BIND_DN` | `CN=Administrator,CN=Users,DC=syntra,DC=test` | See above. |
| `SAMBA_BIND_PASSWORD` | `Syntra!Passw0rd` | See above, matches the samba service's `DOMAINPASS`. |
| `LOG_LEVEL` | `info` | Fastify's own logger level: `error`, `warn`, `info`, `debug`, `trace`, `silent`. Every level goes through the same redaction; `debug` does not relax it. See [Observability](operate.md#observability). |
| `POLICY_COUNTRY_HEADER` | unset | The header naming the caller's country, for the policy engine's country conditions — Cloudflare sends `cf-ipcountry`; most other proxies need configuring by hand. Unset leaves every country condition unevaluable, which is right for a deployment with no proxy that sets one: guessing a header name would let an untrusted client claim its own country. |
| `WEB_PORT` | `5173` | Development server only (`apps/web/vite.config.ts`). The port Vite listens on; it fails rather than moving to the next free port when this one is taken. |
| `WEB_HOST` | `127.0.0.1` | Development server only. The address Vite binds — IPv4 loopback on purpose, so the browser suite's `*.localhost` mapping reaches it. |
| `API_TARGET` | `http://127.0.0.1:3000` | Development server only. Where Vite proxies the API's paths; change it with `PORT` to run a second stack beside the first. |
| `WEB_ALLOWED_HOSTS` | unset | Development server only. Extra hostnames Vite will answer for, comma-separated, or `true` for any. Unset allows `localhost` and IP addresses only; see [Install](install.md#reaching-an-instance-by-more-than-one-name). |
| `WEB_ROOT` | unset | Where the built single-page application lives. Unset, the API serves itself alone — right for the test suite and `pnpm dev`, where Vite is the origin. Set it after `pnpm build` to serve the whole deployment from one process, one origin, one port; see [Install](install.md#running-the-built-application-as-one-process). |
| `GOVERN_CHECKPOINT_KEY` | unset | 32 bytes, base64-encoded. Signs Govern's audit checkpoints. A deployment with none configured is honest about it: `checkpointTrust` returns `unsigned_no_signer_configured` and the console says so, rather than claiming protection that isn't there. |
| `GOVERN_CHECKPOINT_KEY_ID` | `govern-checkpoint-1` | The id the checkpoint key above is known by. |
| `GOVERN_ANCHOR_DIR` | unset | A directory on a write-once volume where the weekly Govern anchor receipt is written. Neither this nor `GOVERN_ANCHOR_EMAIL` configured means the anchor job reports `not_configured` and the integrity screen states, in words, that nothing protects against the operator. |
| `GOVERN_ANCHOR_EMAIL` | unset | An address the weekly anchor receipt is mailed to, instead of or alongside `GOVERN_ANCHOR_DIR`. |
| `BREACHED_PASSWORDS_FILE` | unset | The Have I Been Pwned SHA-1 list, as one file ordered by hash, for tenants whose breached-password check uses the offline list. Unset, the console refuses that choice. See [Refusing breached passwords](#refusing-breached-passwords). |

### Outgoing mail

| Variable | Default | Meaning |
|---|---|---|
| `MAIL_TRANSPORT` | `smtp` | `smtp` sends through `SMTP_URL`. `graph` sends through Microsoft 365 with Microsoft Graph's `sendMail`, and then `SMTP_URL` is not needed. |
| `MAIL_FROM` | `Syntra <no-reply@syntra.local>` (SMTP); the sender mailbox (Graph) | The From header, as `Name <address>` or a bare address. With Graph, an address other than `MAIL_GRAPH_SENDER` needs Send As rights on it, or Graph refuses the message. |
| `MAIL_GRAPH_TENANT_ID` | — | Graph only, required. The directory (tenant) id, or a verified domain such as `contoso.onmicrosoft.com`. |
| `MAIL_GRAPH_CLIENT_ID` | — | Graph only, required. The application (client) id of the app registration. |
| `MAIL_GRAPH_CLIENT_SECRET` | — | Graph only, required. The app registration's client secret. Keep it with the other secrets, not in a values file or a ConfigMap; it is never logged or audited. |
| `MAIL_GRAPH_SENDER` | — | Graph only, required. The mailbox mail is sent as: its UPN or primary SMTP address. |

`SMTP_URL` takes credentials and TLS in the URL:
`smtps://user:password@mail.example.com:465`. The development default,
`smtp://localhost:1025`, is MailDev, which accepts everything and delivers
nothing. Two separate things decide whether a message is useful: **the address
it goes to** comes from the account, which for a directory-managed account is
the directory's `mail` attribute — `user@example.local` is an address no real
mail server accepts, and has to be fixed in the directory, because the next
sync rewrites it — and **the links inside it** come from `PUBLIC_URL`, which
must be the externally reachable name.

**A local test server on a real install is reported.** When `SMTP_URL` points
at loopback (`localhost`, `127.0.0.1`, `::1`), at port `1025`, or at a host
named `maildev`, `mailhog`, `mailpit` or `smtp4dev`, and `PUBLIC_URL` is not
itself loopback, Syntra treats the mail as going nowhere:

- the API logs `mail not delivered: Mail goes to smtp://localhost:1025, a local
  test server. Set SMTP_URL to a real mail server.` at start, with the server in
  `smtpServer`;
- **Activity → Attention** and the Overview's **Needs you** list the
  `mail_to_test_server` incident (*Mail goes to a test server*). It can be
  acknowledged, not resolved, and clears when `SMTP_URL` changes and the API
  restarts;
- the status page reports **Outbound mail** as *Degraded*, so the Overview
  header reads *Degraded*;
- **Settings → Email** shows the same sentence above the test button.

A test server is still what a development install with a loopback `PUBLIC_URL`
(`http://localhost:3000`) should use, and none of the above appears there.
`/health/ready` does not report it: readiness has no warning level, and an
install that cannot send mail can still serve sign-ins.

**Check delivery from the console** with **Settings → Email → Send test email**
(`POST /api/admin/mail/test`, `deployment.manage`). It sends one message to the
signed-in administrator's own address through the configured transport, SMTP or
Graph, and shows either `Test email sent to <address> through <server>.` or the
server's own error, for example `Email to anna@contoso.com was not sent through
smtp://mail.contoso.com:587: Invalid login: 535 5.7.8 Authentication failed`.
It waits up to 30 seconds, allows 5 sends a minute per address, and is audited
as `notify.test_email` with the server and, on failure, the error. The server is
shown as scheme, host and port; the credential in `SMTP_URL` never is.

With `MAIL_TRANSPORT=graph` the API refuses to start unless all four `MAIL_GRAPH_*`
variables are set, and names every missing one. The status page's mail check
fetches a token and sends nothing. The container path passes all of them
through from the environment; under Helm they are `mail.transport`,
`mail.from` and `mail.graph.{tenantId,clientId,sender}` in values, with the
client secret read from the Secret key named by
`secretKeys.mailGraphClientSecret`.

#### Sending through Microsoft 365

Syntra sends as **one mailbox** and nothing else. Do not add the Graph
`Mail.Send` application permission to the app registration, and do not grant
admin consent for it: that grant lets the application send as *every* mailbox
in the tenant, and Exchange Online's RBAC for Applications only adds to a
tenant-wide grant, it cannot narrow one. The access comes from Exchange
instead:

1. **Register an application** in Microsoft Entra ID with a client secret and
   **no Graph API permissions**. Note its application (client) id, and the
   **object id of its Enterprise application** (the service principal: Entra
   ID → Enterprise applications → the app → Object ID). That is not the object
   id shown on the app registration.
2. **Create a shared mailbox** for the sender, for example
   `syntra@contoso.com`. It needs no licence.
3. **Let the application send as that mailbox only**, in Exchange Online
   PowerShell (`Connect-ExchangeOnline`):

   ```powershell
   New-ServicePrincipal -AppId <clientId> -ObjectId <enterprise app object id> -DisplayName "Syntra Mail"
   New-ManagementScope -Name "Syntra sender" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'syntra@contoso.com'"
   New-ManagementRoleAssignment -App <clientId> -Role "Application Mail.Send" -CustomResourceScope "Syntra sender"
   ```

4. **Check it**:

   ```powershell
   Test-ServicePrincipalAuthorization -Identity <clientId> -Resource syntra@contoso.com
   ```

   `InScope` should be `True` for `Application Mail.Send`. Test another mailbox
   too; it should be `False`.

Then set `MAIL_TRANSPORT=graph`, `MAIL_GRAPH_TENANT_ID`, `MAIL_GRAPH_CLIENT_ID`,
`MAIL_GRAPH_CLIENT_SECRET` and `MAIL_GRAPH_SENDER=syntra@contoso.com`, and allow
outbound HTTPS to `login.microsoftonline.com` and `graph.microsoft.com`.

**A 403 from `sendMail`** (`ErrorAccessDenied`) almost always means the
management scope does not cover `MAIL_GRAPH_SENDER`: a typo in the filter, a
different primary SMTP address, or a scope created for a different mailbox.
RBAC for Applications changes **can take up to about two hours** to take
effect, so a correct setup can still answer 403 for a while after step 3.
A token error (`invalid_client`, `AADSTS7000215`) is the client secret: wrong,
expired, or copied as its id rather than its value.

Messages are sent with `saveToSentItems: false`. Some of them carry a one-time
link, and a Sent Items folder is one more place that would keep it.

### RADIUS listener

Read by `pnpm start:radius` only (its own process, off unless started). It
also needs the API's variables above. See
[Sign in to VPNs and network devices with RADIUS](guides/radius.md).

| Variable | Default | Meaning |
|---|---|---|
| `RADIUS_PORT` | `1812` | UDP port for Access-Request. |
| `RADIUS_HOST` | `0.0.0.0` | Address to listen on. |
| `RADIUS_HEALTH_PORT` | off | TCP port that accepts connections while the RADIUS socket is bound, for a container health check. |
| `RADIUS_RATE_LIMIT_MAX` | `600` | Requests a minute from one client address. |
| `RADIUS_RATE_LIMIT_TENANT_MAX` | 10× `RADIUS_RATE_LIMIT_MAX` | Requests a minute for one tenant. |

### TRUST_PROXY and proxy notes

`TRUST_PROXY` names which proxies may be believed about a request's source
address, which feeds both the policy engine's IP conditions and every
rate-limit key. Unset trusts no proxy, which is correct for a deployment
with none in front of it — behind any reverse proxy, every request otherwise
carries the proxy's own address, so the policy engine's source-IP condition
matches everyone or nobody and every per-IP rate limit collapses into one
global bucket.

Name the proxies to trust as addresses and CIDRs
(`10.0.0.0/8, 192.168.1.7`). **Never `true`** — that believes
`X-Forwarded-For` from any client, letting anyone choose their own source
address; the config loader refuses the literal value `true` by name rather
than accepting it.

**A hop count is refused too, and used to be accepted.** Fastify took a
number until 5.12.1, which fixed GHSA-3m5p-2c4r-xxw2 by making hop-count
trust fail closed — a count cannot check which proxy actually connected, so a
direct client could send enough hops to choose its own address. Upstream now
trusts *nothing* when given a number, so `TRUST_PROXY=1` would mean the same
as leaving it unset while reading as though a proxy were configured. The
config loader refuses it by name and names the address form to use instead.
If you are upgrading and had a hop count set, replace it with the addresses
your proxy connects from; the API will not start until you do, which is
deliberate — the alternative is a deployment that looks configured and is
not. The container path's own `docker-compose.yml` now trusts the private
ranges Docker allocates its bridge networks from, because nginx is the only
thing a client reaches, it connects from inside that network, and its address
there is assigned at run time rather than fixed.

**Name the address the proxy connects from, which is not always the proxy's
public one.** Behind a Cloudflare tunnel it is the host running the tunnel
connector (`TRUST_PROXY=192.0.2.200`); behind an ingress controller it is the
pod network's range (`api.trustProxy: 10.244.0.0/16` under Helm, which refuses
to render `true` or a hop count for the same reason the API refuses to start
on them). Get it wrong and nothing fails loudly: every request simply carries
the proxy's address, and source-address policy conditions and per-address rate
limits quietly stop meaning anything. A proxy that sets a country header can
feed the policy engine's country conditions through `POLICY_COUNTRY_HEADER`;
Cloudflare's is `cf-ipcountry`.

### BOOTSTRAP variables

Read once, by `pnpm --filter @syntra/db bootstrap` (`packages/db/src/bootstrap.ts`),
to create the first tenant and its first administrator in a production
deployment — the dev `pnpm seed` is demo data and is not this. All required
when bootstrapping; there is no default tenant. [First-run setup](#first-run-setup)
does the same from the browser, with no variables to set.

| Variable | Meaning |
|---|---|
| `BOOTSTRAP_TENANT_NAME` | The tenant's display name. |
| `BOOTSTRAP_TENANT_SLUG` | The tenant's slug — matches on any hostname whose leftmost label is this. |
| `BOOTSTRAP_TENANT_DOMAIN` | The tenant's primary domain. |
| `BOOTSTRAP_ADMIN_LOGIN` | The first administrator's login. Defaults to `admin`. |
| `BOOTSTRAP_ADMIN_EMAIL` | The first administrator's email address. |
| `BOOTSTRAP_ADMIN_PASSWORD` | The first administrator's password. At least 12 characters; bootstrap refuses a shorter one. |

Bootstrap refuses to run without a master key -- `MASTER_KEY`, or an external
provider configured as in [Key management](#key-management), which then seals
the first signing key -- unlike the dev seed which
merely warns — a production tenant with a SAML tile and no signing key is a
deployment an operator has to come back and fix by hand, and refusing up
front is cheaper than discovering it later as a `409 saml-no-key`.

`pnpm bootstrap` at the repository root runs the same script. It is safe to
run twice: a tenant whose slug already has an administrator is left alone and
the script says *Nothing to do*.

### SEED variables

Read once, by `pnpm seed` (`packages/db/src/seed.ts`), which creates **demo
data** — the `acme` tenant on `acme.localhost`, an administrator (`admin`), an
ordinary portal user (`jdoe`), a deactivated leaver (`sroe`) and an account
with no person behind it (`svc-backup`), for development and for the browser
suite. It is not the production bootstrap above and must not be used as one.

| Variable | Meaning |
|---|---|
| `SEED_ADMIN_PASSWORD` | The demo `admin` account's password. Required — the seed refuses to run without it, and refuses anything under 12 characters. |
| `SEED_USER_PASSWORD` | The demo `jdoe` account's password. Falls back to `SEED_ADMIN_PASSWORD` when unset. |
| `SEED_DEMO` | Exactly `1` adds lifecycle scenarios (a hire half-provisioned, a failed target, a write waiting for read-back, an overdue departure) and portal categories, against two **disabled** demo targets. Off by default because the browser suite counts rows on a plain seed. |

`SEED_ADMIN_PASSWORD` is required rather than defaulted for one reason: a seed
with a built-in password creates a well-known administrator on every machine it
ever runs on, including the one somebody puts on a network "just to have a look".

### Updating from the console

`RELEASE_REPO`, `RELEASE_TOKEN`, `RELEASE_ROOT` (default `/opt/syntra`) and
`PG_CONTAINER` configure the in-console updater. `RELEASE_REPO` turns it on;
`RELEASE_ROLLBACK=manual` (default `automatic`) tells the console the
updater does not put a failed update back, and refuses the console's
rollback; the Proxmox container updater sets it
([Syntra on Proxmox VE](https://github.com/ssan9876/syntra/blob/main/deploy/proxmox/README.md#from-the-console)).
`RELEASE_TOKEN` is needed only when that repository is private.
`SYNTRA_UPDATE_CHECKSUM_ONLY=1` lets `syntra-update` install a release
without checking its provenance (see
[Verifying a release](operate.md#verifying-a-release)). `PG_CONTAINER` names the
PostgreSQL container the pre-migration dump is taken through; `syntra-update`
falls back to `infra-postgres-1`, and `syntra-backup` refuses to run without
it. With `ops/postgres/docker-compose.yml` it is `syntra-postgres` unless that
file's own `.env` names another (see
[The database](install.md#the-database)). See [Operating Syntra](operate.md#upgrades) for what they do and how
upgrades work.

### Metrics

`METRICS_TOKEN` is the bearer token a Prometheus scraper presents at
`/metrics`. Sixteen characters minimum, and it should be random.

**Unset is the off switch, not a default.** With no token the route is never
registered and the path answers 404 rather than 403 — a route that answered 403
would confirm its own existence. See
[Operating Syntra](operate.md#metrics) for what is exposed, and why there are
no per-tenant labels.

### Tracing (OpenTelemetry)

Optional, and **off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set**. Off means
the SDK is never loaded and every instrumented call site checks one flag and
calls straight through. Correlation ids (below) work either way.

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | The OTLP/HTTP collector base URL, for example `http://otel-collector:4318`. Setting it turns tracing on; traces are sent to `<endpoint>/v1/traces`. Only the host is ever logged. |
| `OTEL_SDK_DISABLED` | unset | `true` keeps tracing off even with an endpoint set — the switch for turning it off without editing the endpoint out. |
| `OTEL_SERVICE_NAME` | `syntra-api` | The `service.name` resource attribute. |
| `OTEL_RESOURCE_ATTRIBUTES` | unset | Extra resource attributes, `key=value,key=value` — `deployment.environment=production`, say. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | Headers sent with every export, typically a vendor's API key: `x-honeycomb-team=…`. Treated as a secret; never logged. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | derived | Overrides the full traces URL when a collector does not use the standard `/v1/traces` path. |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | Standard sampling. `parentbased_traceidratio` with `0.1` keeps a tenth of traces, and follows the caller's decision when a request arrives with `traceparent`. |
| `SYNTRA_OTEL_DATABASE` | unset | `true` also records a span for every Prisma operation. Off by default because it multiplies span volume many times over. The spans carry parameterised SQL, never parameter values. pg-boss's own polling queries are not traced. |

What is instrumented, what a span may carry, and how to follow one import
through to a connector call is in
[Operating Syntra](operate.md#observability).

## Where the variables go

The API reads its environment once, at start, through `loadConfig`; a change
takes effect at the next restart and not before. Where the environment comes
from depends on how Syntra runs:

- **A checkout** (`pnpm dev`, `pnpm start`): the root `.env`, and
  `packages/db/.env` beside it. Prisma's CLI reads `.env` from its own working
  directory, which is `packages/db` when pnpm runs a migration, so
  `DATABASE_URL`, `SHADOW_DATABASE_URL` and `SUPERUSER_DATABASE_URL` have to be
  in both files and name the same database. `pnpm seed`, `pnpm bootstrap`,
  `pnpm rekey` and `pnpm db:reset` read both files, the package's own winning.
- **The release layout** (`ops/syntra-install`): `/opt/syntra/shared/.env`,
  which the systemd unit passes with `--env-file-if-exists` and every release
  shares. `RELEASE_*` and `PG_CONTAINER` live there too. See
  [Operating Syntra](operate.md#upgrades).
- **`docker-compose.yml`**: the shell environment, or a `.env` file beside the
  compose file. The compose file passes through only the variables it names —
  the required ones, `MASTER_KEY_PREVIOUS`, `MASTER_KEY_PROVIDER` with
  `VAULT_ADDR`, `VAULT_TRANSIT_KEY`, `VAULT_TRANSIT_PREVIOUS_KEY`,
  `VAULT_TRANSIT_MOUNT`, `VAULT_NAMESPACE`, `VAULT_TOKEN`, `VAULT_ROLE_ID`,
  `VAULT_SECRET_ID`, `AWS_KMS_KEY_ID`, `AWS_KMS_PREVIOUS_KEY_ID` and
  `AWS_REGION`, and every `MAIL_*` variable — and sets `TRUST_PROXY` itself.
  Anything else (`METRICS_TOKEN`, `LOG_LEVEL`, `POLICY_COUNTRY_HEADER`, the
  `GOVERN_*` keys, the `OTEL_*` variables, the remaining key-management
  settings) goes in a `docker-compose.override.yml` under `api.environment`.
- **Helm**: secrets from the Secret named by `existingSecret`, under the key
  names in `secretKeys` (`DATABASE_URL`, `SESSION_SECRET`, `MASTER_KEY`,
  `SMTP_URL`, `MAIL_GRAPH_CLIENT_SECRET`, `METRICS_TOKEN`,
  `GOVERN_CHECKPOINT_KEY`); `publicUrl`, `mail.*`, `api.trustProxy`,
  `api.authRateLimitMax`, `api.authRateLimitTenantMax`, `api.rateLimitStore`
  and `api.logLevel` from values; anything else through `api.env` or a Secret
  or ConfigMap named in `api.envFrom`. The chart refuses to render without
  `existingSecret` (or `secret.create=true`, for a disposable environment) and
  an absolute `publicUrl`. The chart's own
  [README](../deploy/helm/syntra/README.md) has every value.

## First-run setup

On a database with no tenant, the API prints a one-time link at startup:

```
First-run setup: open https://idm.contoso.com/setup?token=… within 1 hour. The link works once.
```

Find it with `docker compose logs api | grep "First-run setup"` (or
`journalctl -u syntra` on the release layout). The line goes to standard
output as plain text, outside the JSON log, because the logger removes tokens
from every line it writes.

The page asks for:

| Field | Becomes |
|---|---|
| **Organization name** | The tenant's display name. |
| **Slug** | The tenant's slug: one DNS label, lowercase letters, digits and hyphens. A hostname whose leftmost label is the slug reaches the tenant. |
| **Primary domain** | The tenant's primary domain, prefilled with `PUBLIC_URL`'s hostname. It is also the WebAuthn relying party, so set it to the name people will use. |
| **Admin email** | The first administrator's email address and login. |
| **Display name** | The first administrator's name. |
| **Password** | The first administrator's password: at least 12 characters, and not the email address or its local part. |

**Create organization** makes the tenant and its first administrator with the
built-in Owner role, exactly as the [bootstrap script](#bootstrap-variables)
does — it runs the same code — establishes the SAML signing key, records
`tenant.created` in the tenant's audit log, and opens the sign-in page on the
primary domain.

The link:

- works for 1 hour after the API starts. After that the page says *Setup link
  expired*; restart the API to print a new one.
- works once. Once a tenant exists, `/api/setup` answers `404` and nothing is
  printed at startup, however the tenant was made.
- is held in the API's memory, as a hash. A restart replaces it. With more than
  one API replica, each prints its own link, and a link works only on the
  replica that printed it; set up with one replica running.
- is checked on every call, and `/api/setup` is rate-limited per address at
  `AUTH_RATE_LIMIT_MAX` a minute.

The bootstrap script keeps working. Use it to set up without a browser, or
call the API directly: `GET /api/setup?token=…` and `POST /api/setup` are in
the published OpenAPI description.

## Insecure-default warnings

The API starts with each of these, logs a warning at startup, and raises an
incident on the console's **Overview** for administrators who hold
`deployment.manage` (the Owner role does):

| Incident | Raised when | Fix |
|---|---|---|
| **Database password is a default** (`database_default_password`) | `DATABASE_URL` or `SUPERUSER_DATABASE_URL` uses the password `syntra`, `syntra_app`, `postgres`, `password` or `changeme`, URL-encoded or not. | Change the role's password in PostgreSQL (`ALTER ROLE … PASSWORD …`), update the variable, restart the API. |
| **Site is not served over HTTPS** (`public_url_not_https`) | `PUBLIC_URL` is `http://` on a hostname other than `localhost`, `*.localhost` or a loopback address. | Put TLS in front of Syntra, set `PUBLIC_URL` to the `https://` address, restart the API. |

The log line and the incident carry the same text, for example
`DATABASE_URL uses the password "syntra_app". Change it and update DATABASE_URL.`
Only a password from the list above is ever named. Both incidents clear at the
first restart after the fix; neither affects `/health/ready`.

## Key management

Every stored credential (the `Secret` table) is sealed with its own random
data key, and that data key is sealed -- "wrapped" -- by the **master key**.
`MASTER_KEY_PROVIDER` chooses what holds the master key. The data keys and the
secret values never leave the process whichever you choose; only the wrapping
moves (`packages/core/src/vault/`).

| `MASTER_KEY_PROVIDER` | The master key lives in | Use it for |
|---|---|---|
| `local` (default) | `MASTER_KEY`, in the environment | Development, single-node installs, and every install until it moves to a KMS. |
| `vault-transit` | A HashiCorp Vault or OpenBao Transit key | Self-hosted and hybrid deployments that already run Vault. |
| `aws-kms` | An AWS KMS symmetric key | Deployments on AWS. |

The configuration is checked at startup: an unknown provider or a missing
variable stops the API with `Invalid configuration — <VARIABLE>: …`, naming
every missing variable at once. Whether the provider is *reachable* is a
different question, answered by the readiness probe (below), because a KMS
that is briefly down at boot should not stop password sign-in from starting;
the API logs whether the provider answered, once, at startup.

### Variables

| Variable | Default | Meaning |
|---|---|---|
| `MASTER_KEY_PROVIDER` | `local` | `local`, `vault-transit` or `aws-kms`. |
| `MASTER_KEY` | — | 32 random bytes, base64. **Required** with `local`. With an external provider it is optional and **decrypt-only**: it reads data keys not yet moved by `rekey`, and nothing new is ever wrapped with it. Remove it when `pnpm rekey --status` shows no `local` rows; the API logs a warning at every start until you do. |
| `MASTER_KEY_PREVIOUS` | — | The local key being rotated away from, decrypt-only. See [Changing the master key](#changing-the-master-key). |
| `MASTER_KEY_CACHE_TTL_SECONDS` | `300` | How long an unwrapped data key is kept in memory (0–3600; `0` turns the cache off). External providers only; see [Outages and revocation](#outages-and-revocation). |
| `MASTER_KEY_CACHE_MAX_ENTRIES` | `1000` | How many unwrapped data keys are kept, least recently used evicted first (0–100000). |
| `MASTER_KEY_PROVIDER_TIMEOUT_MS` | `5000` | Per-request deadline for the external provider (100–60000). |
| `VAULT_ADDR` | — | `vault-transit`: the server, e.g. `https://vault.internal:8200`. Trust a private CA with Node's own `NODE_EXTRA_CA_CERTS`. |
| `VAULT_TRANSIT_KEY` | — | `vault-transit`: the Transit key's name. |
| `VAULT_TRANSIT_PREVIOUS_KEY` | — | `vault-transit`: a *different* Transit key being moved away from, decrypt-only. Not needed for Transit's own key versions. |
| `VAULT_TRANSIT_MOUNT` | `transit` | `vault-transit`: where the Transit engine is mounted. |
| `VAULT_NAMESPACE` | — | `vault-transit`: Vault Enterprise / HCP namespace. |
| `VAULT_TOKEN` | — | `vault-transit`: a token. Exactly one of this or AppRole. |
| `VAULT_ROLE_ID`, `VAULT_SECRET_ID` | — | `vault-transit`: AppRole credentials, exchanged for a short-lived token that is renewed by logging in again. The recommended method. |
| `VAULT_APPROLE_MOUNT` | `approle` | `vault-transit`: where the AppRole auth method is mounted. |
| `AWS_KMS_KEY_ID` | — | `aws-kms`: key ARN (recommended), key id, alias name or alias ARN. |
| `AWS_KMS_PREVIOUS_KEY_ID` | — | `aws-kms`: a *different* KMS key being moved away from, decrypt-only. Not needed for KMS automatic rotation. |
| `AWS_KMS_ENCRYPTION_CONTEXT` | `tenant` | `aws-kms`: `tenant` binds each data key to its tenant id through the KMS encryption context; `none` binds nothing. Each row records which, so changing it never strands existing rows. |
| `AWS_KMS_ENDPOINT` | — | `aws-kms`: a VPC endpoint, or LocalStack for testing. |
| `AWS_REGION` and the AWS credential chain | SDK default | `aws-kms`: region and credentials come from the AWS SDK's own chain -- an instance or task role, IRSA / Pod Identity on EKS, or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`. Prefer a role; a long-lived access key in `.env` is a second master key. |

The container path (`docker-compose.yml`) passes the provider variables
through (AWS credentials beyond `AWS_REGION` belong in a compose override or,
better, a role). Under Helm, put them in a Secret or ConfigMap named in
`api.envFrom`; the `MASTER_KEY` key in `existingSecret` may then be empty.

### What each provider needs

**Vault / OpenBao Transit.** A Transit key of the default type
(`aes256-gcm96`) and a policy that allows exactly encrypt and decrypt on it --
not `read`, not `rotate`, not any other key. That least-privilege policy is
what the integration test runs with:

```hcl
path "transit/encrypt/syntra" { capabilities = ["update"] }
path "transit/decrypt/syntra" { capabilities = ["update"] }
```

```bash
vault secrets enable transit
vault write -f transit/keys/syntra
vault policy write syntra syntra.hcl
vault auth enable approle
vault write auth/approle/role/syntra token_policies=syntra token_ttl=1h
vault read auth/approle/role/syntra/role-id            # VAULT_ROLE_ID
vault write -f auth/approle/role/syntra/secret-id      # VAULT_SECRET_ID
```

Each data key is sent with `associated_data` = `syntra-tenant:<tenant id>`,
so a wrapped key copied into another tenant's row does not decrypt; the
integration test proves Transit enforces that against a real server. Each
stored ciphertext carries the key version that sealed it (`vault:v3:…`).

**AWS KMS.** A symmetric encryption key (`SYMMETRIC_DEFAULT`) with automatic
rotation on, and a key policy or IAM policy granting the API's role exactly
`kms:Encrypt`, `kms:Decrypt` and `kms:GenerateDataKey` on that key ARN, and
nothing on `*`. New data keys come from `GenerateDataKey` (one round trip per
write); reads are `Decrypt`, always naming the configured key so a ciphertext
sealed under any other key is refused. The encryption context is
`{"syntra:tenant": "<tenant id>"}`. (The readiness canary is wrapped without
one, so a policy condition requiring the context must use an `IfExists`
operator.)

**Azure Key Vault and GCP KMS** are not implemented. `MasterKeyProvider`
(`packages/core/src/vault/master-key.ts`) is the interface one would
implement; the rest -- cache, fallback, readiness, rekey -- is shared.

### Readiness

`/health/ready` has a `key-management` probe. It wraps a random canary under
the provider new keys are written with, unwraps it, compares it and zeroes it
-- bypassing the cache -- and fails when the provider is unreachable, the
credential is revoked, or the key is disabled. The detail names only the
provider and its error, and the unauthenticated wire answer is redacted to
"this check did not pass" like every other probe. A pass is remembered for 30
seconds, so an orchestrator polling every few seconds is not a KMS bill; a
failure is never remembered.

The `vault` probe still unseals a stored signing key, through the cache. The
two can disagree during an outage, and that is informative: `vault` passing
with `key-management` failing means cached keys are carrying the deployment
and the clock is running.

### Outages and revocation

With an external provider the process keeps unwrapped data keys in a bounded
cache (`MASTER_KEY_CACHE_TTL_SECONDS`, `MASTER_KEY_CACHE_MAX_ENTRIES`), keyed
by the wrapped bytes *and* the tenant, zeroed on eviction. That defines what a
KMS outage does:

| During an outage | What happens |
|---|---|
| Reading a secret whose data key was unwrapped within the TTL | Works, until that entry expires. |
| Reading any other secret | Fails at once with the provider's error. SSO signing, connector runs and webhook signing that need it fail, and scheduled work retries on its normal schedule. |
| Writing any secret (a target credential, a rotated webhook secret, a new signing key, a TOTP enrolment) | Fails at once. Nothing is written half-sealed. |
| `/health/ready` | `key-management` fails; the deployment reports not-ready and `SyntraNotReady` fires after five minutes. |
| Password sign-in, sessions, the console, the audit log | Unaffected: none of them needs the master key. |

When the provider answers again everything resumes without a restart.

**Revocation** is the KMS's: disable the key, schedule its deletion, remove
the role's grant, revoke the Vault token, or raise Transit's
`min_decryption_version`. It takes effect on the next call to the provider --
immediately for writes and uncached reads, within one TTL for cached data
keys. Restart every API replica when that is too long; a restart empties the
cache. `0` turns the cache off entirely, at the cost of a KMS round trip on
every secret read.

### Who logs what

**Key access is logged by the KMS, not by Syntra.** Every wrap, unwrap and
canary is an authenticated call the provider records: CloudTrail logs each
`Encrypt`, `Decrypt` and `GenerateDataKey` with the calling role and the
encryption context -- which names the tenant in clear -- and a Vault audit
device logs each Transit request with the token's accessor (Vault HMACs
request fields, the tenant AAD included, by default). That is the record for
"which process used the key, when, and for which tenant". CloudTrail records
these KMS calls as management events, kept in Event history for 90 days
without configuration (a trail keeps them longer); a Vault audit device has to
be enabled, and enabling one is part of adopting Transit.

**Syntra audits the administrative events around the keys**, in its
hash-chained audit log: `rekey` records one `vault.data_keys_rewrapped` event
per tenant with the provider it moved to and the before-and-after counts per
provider and key version, and every credential write already records its own
event (`notify.webhook_secret_rotated`, target and source updates,
`mfa.enrolled`, signing-key rotation). Syntra never logs a master key, a data
key or a canary, and does not duplicate the KMS's per-call log.

### Changing the master key

Changing the master key is a **rewrap**, not a re-entry: `pnpm rekey --yes`
(`packages/db/src/rekey.ts`) unwraps each data key with whichever configured
key recognises it and wraps it again under the provider `MASTER_KEY_PROVIDER`
names. Secret values are never decrypted. Every change has the same three
steps, and between them the deployment reads both old and new rows, because
the old key is configured *decrypt-only*:

| Changing | Step 1: configure, restart | Step 3: remove, restart |
|---|---|---|
| Local key to a new local key | `MASTER_KEY=<new>`, `MASTER_KEY_PREVIOUS=<old>` | `MASTER_KEY_PREVIOUS` |
| Local key to Vault Transit | `MASTER_KEY_PROVIDER=vault-transit` and its variables; keep `MASTER_KEY` | `MASTER_KEY` |
| Local key to AWS KMS | `MASTER_KEY_PROVIDER=aws-kms` and its variables; keep `MASTER_KEY` | `MASTER_KEY` |
| One Transit key to another | `VAULT_TRANSIT_KEY=<new>`, `VAULT_TRANSIT_PREVIOUS_KEY=<old>` | `VAULT_TRANSIT_PREVIOUS_KEY` |
| One KMS key to another | `AWS_KMS_KEY_ID=<new>`, `AWS_KMS_PREVIOUS_KEY_ID=<old>` | `AWS_KMS_PREVIOUS_KEY_ID` |

Moving directly between Vault and AWS is not supported: go through a local
key. A Transit key's own versions and KMS automatic rotation need no Syntra
change at all.

1. **Back up first**, and put a new local key in your secret store before it
   seals anything. Configure and restart as in step 1 of the table;
   `/health/ready` should show `key-management` passing.
2. `pnpm rekey --status` (it calls no KMS) shows what there is to move, per
   tenant and provider. `pnpm rekey --yes` checks the new provider with a
   canary, then moves every tenant's data keys, one transaction per tenant;
   a failure rolls back that tenant only. It is safe to run again. Under
   Compose: `docker compose exec api pnpm rekey --status`.
3. When `--status` shows only the new provider for every tenant, remove the
   old key (step 3 of the table) and restart every replica. Take a fresh
   backup: backups taken before the move still need the old key to restore,
   so keep it until they expire. See [Operating Syntra](operate.md#backups).

## Tenants and hostnames

Syntra picks the tenant from the `Host` header, and a tenant answers on three
things: its **primary domain**, any of its **additional domains**, and any
hostname whose leftmost label is its **slug** (so `acme.anything.example.com`
finds the tenant with slug `acme`). An unrecognised host is a 404 — there is
no default tenant.

Add a new name to **Also answers on** in tenant settings *before* the DNS
record propagates, so the cutover has no window where the old name has
stopped working and the new one has not started. An IP address is a valid
entry too.

Additional names are **not** the WebAuthn relying party — security keys are
bound to the primary domain — and they do not bypass the **development
server's** host check (`WEB_ALLOWED_HOSTS`, covered in
[Install](install.md#reaching-an-instance-by-more-than-one-name)). Neither
limit applies to the served build, which has no host check of its own: the
tenant lookup is the check.

Nothing derives an issuer, an entity ID, an audience or a redirect target
from the `Host` header — those come from the tenant's own `primaryDomain`
and from `PUBLIC_URL`. `assertProtocolHost` refuses a protocol request that
did not arrive on the host those identifiers name: SAML and OIDC reached by an
IP address or an additional name answer `421`, naming the host to use.

**Make the name people type the primary domain.** A tenant bootstrapped with
`example.com` and published as `idm.example.com` matches neither the primary
domain (compared exactly) nor, through the slug rule, a tenant called `idm`, so
it answers as an unknown tenant — which looks like a proxy or tunnel fault and
is not one. Adding the name under *Also answers on* makes the console reachable,
but the SAML entity ID, the SSO endpoints and the WebAuthn relying party are
built from the primary domain, so single sign-on and security keys want the
public name there.

## Email domains

Syntra only writes addresses in domains the organisation has **verified**.
That covers a business email typed into the console or the API (people,
onboarding, CSV import), an account name or address attribute (`mail`,
`email`, `userPrincipalName`, `proxyAddresses` and the like) that an account
profile generates, and the domain an Entra ID target completes
userPrincipalNames with. A verified domain also covers its subdomains:
verifying `contoso.com` allows `eu.contoso.com`.

To verify one, open **Settings, Domains**, add the domain, and publish the
record it shows as a TXT record at the domain's apex:

```
contoso.com.  3600  IN  TXT  "syntra-domain-verification=<token>"
```

Then press **Verify**. Once verified, a domain stays verified, and the record
can be removed. The token is per tenant, so one tenant publishing its record
proves nothing for another. The API is `GET/POST /api/admin/email-domains`,
`POST /api/admin/email-domains/:id/verify` and
`DELETE /api/admin/email-domains/:id`, all needing `tenant.manage`.

What happens to an address outside every verified domain:

| Where it comes from | What Syntra does |
|---|---|
| Typed in (person create or edit, onboarding) | Refused with `422 email-domain-not-verified`, naming the field |
| CSV import | That row is reported and skipped; the rest of the file imports |
| An account profile template with a literal domain, e.g. `%person.givenName%@contoso.com` | The profile save is refused |
| An Entra ID target's `userPrincipalDomain` (or a domain `tenantId`) | The target save is refused when the domain changes, and every run fails with the reason until the domain is verified |
| An address a person source brings in (LDAP, the HR feed, inbound SCIM) | Stored as the source says, but provisioning makes that person unprocessable (`email_domain_unverified`) on any target that would write it |
| An upstream identity provider creating an account (`createUsers`) | No account is created; the sign-in is refused with `jit_domain_not_verified` |
| An upstream identity provider changing an address (`refreshOnLogin`) | The stored address is kept, the sign-in goes on, and `federation.email_refresh_refused` is recorded |

**Before upgrading an instance that already provisions**, add and verify the
domains its targets and profiles use. Until then its runs fail or mark people
unprocessable, which raises incidents. The same goes for an upstream identity
provider that creates accounts: with no verified domain, it creates none.

## Connecting a directory source

`infra/docker-compose.yml` already runs an OpenLDAP container for
development (`ldap://localhost:1389`, seeded from `infra/ldap/seed.ldif`), so
there is a real directory to sync against without standing anything up
yourself. The same container serves StartTLS on that port and LDAPS on
`ldaps://localhost:1636`, with a self-signed certificate.

A source's `config` carries a `tlsMode` — `plain`, `starttls` or `ldaps`.
StartTLS completes before the bind, so the bind password never crosses the
wire in the clear; `plain` means it does, and the source's page (under
**Sources** in the console) says so in as many words. Left out, the mode is read from the URL scheme, so
a source saved before the field existed keeps the transport it had. Server
certificates are verified unless a source sets `rejectUnauthorized: false`,
which the same page flags. The mode and the scheme have to agree: an
`ldaps://` URL with any other mode is refused rather than quietly
reinterpreted.

### Directory addresses

LDAP and Active Directory connections (sources, write-back, Active Directory
targets and their connection tests) resolve the server's name, check every
address it resolves to, and connect to the checked address. TLS still
verifies the certificate against the name in the URL.

| Address | Allowed |
|---|---|
| Public, private (10/8, 172.16/12, 192.168/16), carrier-grade NAT (100.64/10), unique-local (fc00::/7) | Yes |
| Loopback (127/8, ::1), link-local (169.254/16, fe80::/10), cloud metadata (169.254.169.254, fd00:ec2::254, 100.100.100.200), other reserved ranges | Only with `OUTBOUND_ALLOW_PRIVATE=true` |

A refused connection fails with `<host> resolves to a private network address.
Set OUTBOUND_ALLOW_PRIVATE=true to allow it.` A name that resolves to an
allowed and a refused address is refused.

Sources are created and edited from **Sources** in the console (directory
sources and HR feeds share that page).
**New source** opens an editor for the connection, the search bases and
filters, the anchor attribute, the schedule and the deactivation threshold;
**Start from Active Directory / OpenLDAP** seeds the attribute mappings, the
anchor and the per-flavour filters, so the common case needs no typing.

**Test connection** works before anything is saved, and reports what it
found: the number of users, groups and organizational units in the configured
search bases, and the object classes and attributes the directory returned —
including the operational ones, since the anchor lives among those. The
editor also carries **Run now**, and a delete that states in words how many
users and groups it would deactivate before the button will do anything.

Editing a source and re-testing it reuses the stored bind password, but only
against the address the source is saved with: changing the URL, the transport
or the certificate setting means typing the password again. Otherwise anyone
who can configure a source could ask Syntra to send a stored credential to a
host of their choosing, which is a way of reading the vault rather than a way
of testing a connection. Every test is recorded in the audit log with where it
connected, refusals included.

The same operations are available over HTTP — `POST /api/admin/sources`,
`PATCH /api/admin/sources/:id`, `DELETE /api/admin/sources/:id`, `PUT
/api/admin/sources/:id/mappings`, and `POST /api/admin/sources/test` for a
configuration that has not been saved. Either way, the bind password goes into
the secrets vault, not into the source's stored `config` — the API only ever
accepts it, never returns it, and a `PATCH` carrying a new one replaces the
vault entry rather than adding beside it. The editor leaves the field blank on
an edit, and blank means unchanged; re-testing a connection after changing a
search base borrows the stored credential server-side rather than round-
tripping it to the browser.

A source can be saved **disabled**, which is worth knowing: a create with a
cron expression is scheduled the moment it commits, so saving disabled is how
you get the mappings in place before the first run fires.

A `PATCH` mentioning a schedule takes effect immediately, not at the next
restart; so does a create, and so does a delete. Each source has a schedule of
its own on the shared job queue, so rescheduling one leaves the rest alone.

The console sends the counts it displayed along with the confirmation, and the
server checks them inside the deleting transaction. A run that landed between
the page being read and the box being ticked therefore stops the delete rather
than quietly enlarging it, and the question is put again with the real
numbers.

**Deleting a source deactivates every account and group it owned**, gives them
a status reason naming the source, and detaches them — it never deletes a
directory object, in keeping with the rest of this subsystem. Because that
revokes real access it is refused with a 409 and the counts unless the request
says `?confirm=true`, the same shape as the run guard. A foreign key from
`User`, `Group` and `OrgUnit` to the source makes that the only way a source
can go: the database refuses to leave a row pointing at a source that no
longer exists.

A directory-managed account is labelled as such wherever it appears: **Users**
names the source that owns it and says the fields are read-only, because a
change made here is overwritten by the next run.

**Write-back** is the exception, and it is off for every source until turned
on: a master switch (*Allow Syntra to write to this directory*) and three
writes under it — deactivating a user disables the account in the directory,
self-service password changes write through, and *Deleting a user or org unit
removes it from this directory*. The directory is written first and Syntra's
row changes only if that succeeded. Deleting an account or an (empty) org unit
also needs the `directory.delete` permission and the name typed back; for a
directory-managed object it is refused (`409 delete-not-enabled`) unless the
delete switch is on, because removing only Syntra's row would let the next run
create it again. What each switch needs from the bind account is in
[Write-back to Active Directory](#write-back-to-active-directory).

A run always previews before it applies. `POST /api/admin/sources/:id/run`
reads the directory, correlates it against what Syntra already holds, and
writes a reviewable diff — creates, updates, deactivations, and membership
changes, grouped by type on the run's review screen (**Sources → Runs**) — without
touching anything yet. Only an explicit `POST /api/admin/sync-runs/:id/apply`,
from that same review screen, writes the changes.

The review screen applies all of it, part of it, or none of it. Unticking a
change leaves it out of this apply and still proposed, so the run comes back
partially applied and the rest can be applied afterwards; **Skip** records
that a change will not be applied at all, and is refused once the change has
stopped being proposed, so a run's account of what it did stays true.

A guard stands between the two. A run that read **no records** is refused
outright: an empty directory and an unreachable one look the same from here,
and the safe reading is the second. A run that would deactivate an outsized
share of the users, groups or group memberships this source owns — each
measured against its own population, so a filter that returns no groups
cannot hide behind the user count — is refused *pending confirmation*: the
review screen states the numbers, and an administrator has to tick the box
before Apply does anything. `autoApply` never satisfies that, because an
unattended schedule is precisely when nobody is watching.

Records the source returned but that could not be mapped are counted and
named on the run, and are never treated as absent. A missing attribute is our
failure to understand a record, not evidence that the person has left.

### Active Directory as a source

**Sources → New source → Start from Active Directory** fills in the mappings
(`sAMAccountName`, `mail`, `displayName`), the `objectGUID` anchor and an
AD-shaped user filter. What is left is the connection:

| Field | Example |
|---|---|
| Server URL | `ldaps://ad-dc.example.local:636` — the domain controller's **hostname**, not its address: the certificate is issued to the name, and verification fails against an IP |
| Transport | LDAPS, certificate verification **on** |
| Bind DN | `CN=svc-syntra,OU=Syntra,DC=example,DC=local` |
| User, group and OU search bases | `OU=Company,DC=example,DC=local` |

Reading needs nothing beyond what any authenticated account already has. The
bind account should **not** be a Domain Admin. Keep what Syntra reads and what
it writes in separate subtrees (`OU=Company` read by the source,
`OU=Syntra` written by a [provisioning target](#active-directory)), so a
provisioning mistake cannot overwrite the directory being synced from.

Three things break LDAPS from a Linux host with nothing wrong at either end:

- **Node does not trust the domain's CA** until `NODE_EXTRA_CA_CERTS` names it
  (see [Optional](#optional)). A domain controller serves LDAPS only once it
  holds a certificate — from an enterprise CA, which a real AD estate already
  has; `Restart-Service NTDS` after enrolment makes it bind.
- **`.local` does not resolve.** `systemd-resolved` treats `*.local` as
  multicast DNS and will not forward it to a unicast server, so `dig @dc`
  answers and `getent hosts` does not. Turn it off for the host
  (`MulticastDNS=no` and `LLMNR=no` in a `resolved.conf.d` drop-in).
- **A public resolver listed beside the DC breaks internal names at random.**
  `systemd-resolved` treats every server on a link as equivalent for every
  name and switches between them, so whenever it settles on the public one,
  every `example.local` lookup is NXDOMAIN. Name the domain controller alone;
  it forwards what it cannot answer.

**An account disabled in Active Directory is deactivated in Syntra.** Sync
reads `userAccountControl`; the next run deactivates the user with the reason
*Disabled in directory source, run &lt;id&gt;*, which ends their portal sign-in
and their single sign-on into everything Syntra fronts. A later run does not
reactivate an account the source still reports disabled.

**Moving an account out of the search base is how a leaver reaches Syntra
without write-back.** A record the source stops returning is proposed for
deactivation on the next run. That is why a provisioning target's archive
container must sit **outside** the source's search base, as a sibling:
nested inside it, archived accounts keep being read as present and active,
and nothing errors.

### Write-back to Active Directory

With write-back off, a directory-managed account has no Deactivate button: the
next run would read it back as active and undo the change. **Sources → the
source → Write-back** has four switches, all off until somebody turns them on:

| Switch | What it allows | What the bind account needs |
|---|---|---|
| Allow Syntra to write to this directory | the master switch; nothing below works without it | — |
| Deactivating a user disables their account here | the Deactivate button on a directory-managed user | write `userAccountControl` on the user objects in scope |
| Self-service password change writes through | a portal password change sets the domain password | **nothing extra** |
| Deleting a user or org unit removes it from this directory | Delete on a directory-managed account or empty org unit, with `directory.delete` and the name typed back; the one switch whose effect Syntra cannot undo | delete rights on the objects in scope |

**A password change binds as the user**, with the password they just typed,
and performs the standard LDAP change on their own object. The bind account is
not involved, so do not grant it *Reset Password* across the user OU: a
credential that can reset any password is an account-takeover primitive in a
vault, and nothing here needs it. (A *target* with
[password sync](#syncing-passwords-to-active-directory-and-entra-id) on is the
one place that right is required, and turning it on is that decision.) The
domain's policy applies on top of the
tenant's — minimum password age (one day by default), history and complexity
— and a refusal says the directory refused it. A domain controller that cannot
be reached refuses the change; it is never applied locally alone.

**Delegate the disable right on the OU the source reads**, which is not
necessarily the one a target writes to. The mistake is silent until the first
leaver. Scoped to one attribute on one object class:

```powershell
Import-Module ActiveDirectory
$sid      = (Get-ADUser -Identity "svc-syntra").SID
$uacGuid  = [Guid]"bf967a68-0de6-11d0-a285-00aa003049e2"   # userAccountControl
$userGuid = [Guid]"bf967aba-0de6-11d0-a285-00aa003049e2"   # the user class
foreach ($ouDn in @("OU=Company,DC=example,DC=local", "OU=Syntra,DC=example,DC=local")) {
  $ou  = [ADSI]"LDAP://$ouDn"
  $ace = New-Object System.DirectoryServices.ActiveDirectoryAccessRule(
    $sid, "WriteProperty", "Allow", $uacGuid, "Descendents", $userGuid)
  $ou.ObjectSecurity.AddAccessRule($ace)
  $ou.CommitChanges()
}
```

`GenericWrite` on the OU also works, and also lets the same credential rewrite
everybody's group memberships.

**Deactivate** on a directory-managed user sets the disable bit in AD first,
immediately (the target's `disableGraceDays` is for scheduled departures, not
for a person pressing a button); then marks the user inactive and revokes every
session and refresh token; then puts the linked person on the ordinary leaver
ladder. If AD refuses, nothing changes anywhere. **Reactivate** reverses it.

### HR feed over SFTP

An HR feed (`sftpDelimited`) reads one delimited file over SFTP. The
console's source editor sets the host, port, user, path and host key; the
other settings are set through `PATCH /api/admin/person-sources/:id` and kept
when the console saves.

| Setting | Default | Meaning |
|---|---|---|
| `delimiter`, `quoteChar` | `,` and `"` | One character each |
| `encoding` | `utf8` | `utf8` or `latin1` |
| `hasHeaderRow` | `true` | The first row names the columns |
| `maxBytes` | `52428800` (50 MiB) | A larger file fails the import |
| `maxRows` | `200000` | More rows fail the import |
| `connectTimeoutMs` | `20000` | How long the SSH handshake and login may take; at most 120000 |
| `timeoutMs` | `600000` (10 minutes) | How long one import may take, connection to last byte; at most 3600000 |

SSH keepalives go every 15 seconds, so a dead connection fails in about a
minute. An import past `timeoutMs` fails with `SFTP read from <host> did not
finish within <n> seconds.` and changes nothing.

### HR source over an HTTP API

An HR source of type `httpJson` reads people and contracts from an HR
system's JSON API instead of a file. Its rows go through the same column
mappings, import run, preview and apply as an SFTP feed: nothing is applied
before the run is reviewed, and the deactivation guard is the same.

Choose **Sources → New HR feed → Source type: HTTP API**. **Start from**
offers the shipped documents (`GET /api/admin/person-sources/source-documents`):

| Document | Credential | Replace before saving |
|---|---|---|
| BambooHR | An API key of a user who can see every employee | `{companyDomain}` in the base URL |
| Personio | The client secret of a Personio API credential with read access to employees and each attribute you map | `{clientId}`, in the **Client ID** field |

Both are **Untested**: written from the vendors' public API references and
tested against in-memory copies of those APIs, not against BambooHR or
Personio. The document's `notes` say what to check first; read the first
import run's preview before applying it.

The form edits the base URL and the client ID or user name; the rest of the
**source document** is JSON in the text box below them. A document looks like
this:

```json
{
  "name": "Example HR",
  "version": 1,
  "baseUrl": "https://hr.example.com/api",
  "auth": { "type": "bearer" },
  "people": {
    "list": {
      "path": "/employees",
      "itemsAt": "data",
      "paging": { "style": "cursor", "nextAt": "next", "kind": "url" }
    },
    "columns": {
      "employeeId": "id",
      "email": "work.email",
      "startDate": { "at": "employment.start", "as": "date" }
    },
    "emptyValues": ["0000-00-00"]
  }
}
```

- **`baseUrl`** must start with `https://`; a source with an `http://` address
  is not saved. `allowPrivateAddresses: true` lets it reach a private or
  loopback address, as for a [REST target](#rest-api-connector-documents).
- **`auth`**, **`headers`**, **`timeoutMs`** and **`failures`** are the same
  as in a REST target's connector document: `bearer`, `basic`, `header`,
  `query`, `oauth2` client credentials or `google_service_account`. `basic`
  also takes `"credentialAs": "username"` for an API that takes its key as the
  user name (BambooHR); the password sent is then `x`.
- **`people.list`** is one list request with the target documents' `paging`
  (`none`, `cursor`, `offset`, `page` or `link`), `itemsAt` and retries.
  `"method": "POST"` with a `body` is for an API that reads a report with its
  fields in the body; the same body goes with every page.
- **`people.columns`** names each value and where it is in one item, as a
  dotted path (`attributes.department.value.attributes.name`; a number is a
  list position). Those names are what **Map the columns** offers. `"as":
  "date"` keeps the `YYYY-MM-DD` at the start of a value, so
  `2024-03-01T00:00:00+01:00` reads as `2024-03-01`.
- **`people.emptyValues`** are values read as empty.
- **`maxRecords`** (next to `document` in the config, default `200000`): a
  source with more records fails the run. A run never reads part of a source.

One item is one person with one contract, as one row of a file is. An item
whose column holds an object or a list instead of a single value is reported
as a read failure for that person and left out of the diff; it is never read
as absent.

**Test connection** reads up to 25 records from the saved source and reports
the columns and which of them held no value. Save before testing: the test uses
the saved document and credential.

**The credential** is typed into its own field and sealed in the vault; it is
never part of the document and never returned by the API. Changing the base
URL's scheme, host or port, or the authentication (type, token URL, client ID,
user name, header or parameter name, Google subject and scopes), needs the
credential typed again (`400 credential-required`). The credential is removed from every error a run
or a test shows, including when it is sent in a query string or a header.

## Connectors: provisioning into target systems

A **target system** is somewhere Provision creates, updates, disables and
archives accounts and grants entitlements, for **people with contracts** —
not for synced logins. Business rules say who gets an account; the account
profile says what it looks like; every run previews a plan before it applies.
Targets are created under **Target systems → New target**, and each has five
connector types to choose from:

| Type | Console label | Talks to | Places accounts in containers | Support |
|---|---|---|---|---|
| `activeDirectory` | Active Directory | LDAP over LDAPS or StartTLS | yes (OUs) | supported |
| `entraId` | Microsoft Entra ID | Microsoft Graph v1.0 | no | preview, controlled rollout |
| `scim2` | SCIM 2.0 | any SCIM 2.0 service provider | no | supported |
| `httpJson` | REST API | whatever a connector document describes: shipped for Snipe-IT, Mattermost, GitLab, Google Workspace and Entra ID | only if the document describes `container` | preview, controlled rollout |
| `remote` | Connector service | a service you run, built with the [connector SDK](connector-sdk.md) | only if `placesAccountsInContainers` is set | preview, controlled rollout |

What every target has in common:

- **One credential**, typed once and sealed into the vault — the bind
  password, SCIM bearer token, API key, client secret or shared secret. It is never returned
  to the browser; an edit that leaves it blank keeps it. A connection test
  after changing the address, transport or certificate setting needs it typed
  again, for the same reason as a source's. Rotating it without an outage is
  [Rotating a connector credential](#rotating-a-connector-credential).
- **Encrypted transport, always.** There is no plaintext option: the database
  itself refuses an Active Directory target that is not LDAPS or StartTLS, and
  any other target whose endpoints are not `https://`. SCIM, REST and Entra
  targets refuse to reach a private address unless their configuration sets
  `allowPrivateAddresses: true`, which is for an on-premises system you mean
  to reach.
- **Test connection** before saving, which reports what the target let it see
  and, where the target publishes it, which rights the credential holds.
- **A first run confirmed by a person**, whatever the thresholds say, and a
  guard on every later run: see
  [Safety thresholds](operate.md#safety-thresholds).
- **A schedule and, optionally, automatic apply** (`schedule`, a UTC cron
  expression; `autoApply`), with renames, late re-enables and re-creates held
  for a person unless *Apply renames automatically* (`autoConfirmRenames`)
  covers the rename: see
  [Schedules and automatic apply](operate.md#schedules-and-automatic-apply) and
  [Held actions and renames](operate.md#held-actions-and-renames).
- **A leaver ladder** — revoke entitlements, disable, archive, delete — timed by
  `entitlementRevocationDelayDays`, `disableGraceDays`, `archiveAfterDays` and
  `deleteAfterDays` (*Delete accounts after N days inactive*). Active
  Directory and Entra ID delete, and so do a REST API target whose document
  declares `account.delete` and a connector service target with
  `deleteAccounts` on; see
  [Deleting leavers' accounts](operate.md#deleting-leavers-accounts).
- **Failures surface as incidents** under **Activity → Attention** and on the
  Overview's *Needs you*, where they can be acknowledged or resolved: see
  [What is broken: incidents](operate.md#what-is-broken-incidents).

Before the first run, the **Lifecycle → Provisioning setup** checklist and the account
profile's **Preview** (`POST /api/admin/targets/:id/profile/preview`) show the
name and container each person would get, and **Preview impact** on a
business rule shows exactly who it matches.

### Leaving one person out of a target

Business rules cannot keep one named person out of a target. A rule matches
contract fields and `person.status`, and rules only add: any enabled rule that
matches grants the account, and no rule takes one away. To keep one person out
— say the application's own bootstrap administrator, which the application
refuses to let anybody else manage — leave them out of that target instead of
inventing a cost centre for a `notEquals` clause.

On the target's page, **Left out → Add**, pick the person and say why; or on
the person's **Access explained** page, **Leave out of <target>** on that
target's account. The API is `GET`, `POST /api/admin/targets/:id/exclusions`
(`personId`, `reason`) and `DELETE /api/admin/targets/:id/exclusions/:personId`
(`reason` in the body); changes need `provision.manage`, reading needs
`provision.read`. Each change is audited as `provision.target.exclusion.add`
or `.remove` and is in the *Configuration changes* webhook group.

What it does, from the next run:

- **It wins over every business rule.** No account is created for the person
  on that target, whatever matches.
- **The account they have is left exactly as it is.** No update, enable,
  disable, archive, delete, rename, entitlement grant or revoke, and no move,
  adoption or password sync. Its row in Syntra stays, and so does the account.
  A plan applied after somebody is left out skips their actions with
  `Not attempted: <name> is left out of this target.`
- **A reservation is removed.** A `pending` account with no anchor names
  nothing at the target, so it is deleted when the person is left out and no
  create is retried.
- **No exceptions, drift findings or receipts wait on them.** A receipt for
  them on that target finishes as `Left out of this target.`
- **Their Syntra sign-in still follows their employment.** On a target paired
  with a directory source, their Syntra logins are still deactivated when they
  leave and reactivated when they return: a login is not an account on the
  target.
- **Safety thresholds are unchanged.** Only the person's own actions leave the
  plan. The denominators are the accounts the target returns and the people
  with an active contract, and leaving somebody out changes neither, so it can
  neither read as a mass leave nor hide one.

**Access explained** and the mover preview say why:
`Left out of this target by Jane Doe on 3 Oct 2026: <reason>.` Removing the
exclusion (**Remove**, or **Include again**, with a reason) hands the person
back to the rules on the next run, through the guard like any other change.

### Active Directory

| Key | Default | Meaning |
|---|---|---|
| `url` | required | `ldaps://dc.example.local:636`, or `ldap://…:389` with StartTLS. The hostname the certificate names, with no DN after it. `ldaps://` to port 389 is reset (`read ECONNRESET`), as is any TLS connection to a DC without a certificate: see [Prepare Active Directory](guides/prepare-active-directory.md#4-give-the-domain-controller-a-certificate). A loopback or link-local address needs `OUTBOUND_ALLOW_PRIVATE=true`: see [Directory addresses](#directory-addresses). |
| `tlsMode` | required | `ldaps` or `starttls`; it has to agree with the URL's scheme. `plain` does not exist here: Active Directory refuses a password write over an unencrypted connection. |
| `rejectUnauthorized` | `true` | Verify the server certificate. Trust a private CA with `NODE_EXTRA_CA_CERTS` rather than turning this off. |
| `bindDn` | required | The service account. |
| `baseDn` | required | Where accounts are created, e.g. `OU=Users,OU=Syntra,DC=example,DC=local`. |
| `entitlementSearchBase` | required | Where groups are enumerated as entitlements. |
| `archiveContainer` | required | Where `archive_account` moves a leaver. Outside every directory source's search base — see [above](#active-directory-as-a-source). |
| `provenanceAttribute` | `info` | Where a create records the tenant and the action that created the account; or a nominated `extensionAttribute`. |
| `accountFilter` / `groupFilter` | `(&(objectCategory=person)(objectClass=user))` / `(objectClass=group)` | |
| `primaryGroupExternalIds` | `[]` | Groups left out of the catalog entirely: a primary group is not in `member`, and a revoke of it would fail forever. |
| `pageSize`, `connectTimeoutMs`, `timeoutMs` | `1000`, `10000`, `60000` | |

**Rights.** Delegate **full control over the subtree Syntra writes to** — the
base DN, the archive container and, with mirroring on, the org-unit root —
and nothing else; the account is not a Domain Admin:

```powershell
dsacls "OU=Syntra,DC=example,DC=local" /I:T /G "EXAMPLE\svc-syntra:GA"
```

The connection test reads, without exercising, the four write rights the
connector needs: create a user under the base DN, move a user into the archive
container, modify `userAccountControl` on an existing account, and modify
`member` on an existing group. It reads Active Directory's constructed
`allowedChildClassesEffective` and `allowedAttributesEffective` rather than
creating a probe object, which would then have to be removed. A right
it could not confirm (an empty target has no account to read rights from) is
reported as unverified, not assumed. An archive container outside the
delegated subtree is refused at the first archive with
`INSUFF_ACCESS_RIGHTS`: delegate it too, or put it inside the subtree — it only
has to sit outside the *sync* search base.

**Account profile.** Use `%baseDn%` as the container template when the base
DN already ends in the users OU; the default template would give
`OU=Users,OU=Users,…`. The fallback container is required. Provision creates
an OU only for an org unit given a container on the target — by hand, or by
**Mirror org units as OUs**, which places every active org unit at a DN
derived from Syntra's tree under an *Org-unit root*, creates missing OUs
(at most `maxContainerCreatesPerRun`, default 5, per run) and moves a renamed
unit's OU with everything in it. A run that moves an OU is always held for a
person. The whole mechanism is in [Org units as OUs](operate.md#org-units-as-ous);
it is refused (`422 mirror-unsupported`) on a target that places accounts in no
container.

**New accounts' passwords.** A create sets a generated initial password (so
the connection must be encrypted) and, when the profile's *Require a new
password at first sign-in* is on, `pwdLastSet = 0`. How the person receives it
is [New accounts' sign-in details](#new-accounts-sign-in-details).

**Deleting leavers.** `deleteAfterDays` (default 30 on a new target, empty =
never) deletes a leaver's account that many days after departure, by
objectGUID, and only when the account is disabled and sits under the base DN or
the archive container; the bind needs the right to delete user objects there.
Turn the AD Recycle Bin on so a mistake can be restored for the deleted-object
lifetime. The retention sweep in `ops/windows/` remains an alternative for
targets that leave `deleteAfterDays` empty. Deleting a single account from the
console is a directory source's write-back switch, above, not a provisioning
target's.

### Microsoft Entra ID

The native connector, type `entraId`, calls Microsoft Graph v1.0 directly,
through the same outbound guard as every administrator-supplied URL. It does
what the shipped `entra-id` REST document cannot: an idempotent create, a
per-user membership read that is complete or says it is not, a refusal to
touch dynamic groups, and a read-back after every write. Code:
`packages/connectors/src/entra/`.

**Permissions.** Register an application with a client secret, and grant these
**application** permissions with admin consent, and no more:

- `User.ReadWrite.All`
- `GroupMember.ReadWrite.All`
- `Group.Read.All`

Optionally `Application.Read.All`, only so the
[credential inventory](#the-credential-inventory) can discover the client
secret's expiry; provisioning never needs it. Add
`RoleManagement.ReadWrite.Directory` only if rules name
[role-assignable groups](#entra-group-kinds). Graph does not publish an
application's effective permissions, so the connection test reports each right
as unverified, except *Change role-assignable group membership*, which it
reads from the access token's `roles` claim. It does tell a refused credential
(401) from missing consent (403). Record consent in the readiness check rather
than assuming it.

| Key | Default | Meaning |
|---|---|---|
| `tenantId` | required | The directory id (a GUID, which Microsoft recommends) or a verified domain. |
| `clientId` | required | The application (client) id. |
| `userPrincipalDomain` | — | The domain new users sign in with, e.g. `contoso.com`: lowercase, no `@`, scheme or path, and a [verified email domain](#email-domains). **Required when `tenantId` is the GUID** — see below. Console: *User principal name domain*. |
| client secret | vault | The target's one credential. |
| `graphBaseUrl` | `https://graph.microsoft.com/v1.0` | Page links are pinned to this origin. |
| `tokenUrl` | `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token` | |
| `correlationField` | `employeeId` | Where the create marker is written; or `extensionAttribute1`–`15`. |
| `managedAttributes` | all ten | A subset of `displayName`, `givenName`, `familyName` (`surname`), `mail`, `title` (`jobTitle`), `department`, `officeLocation`, `companyName`, `employeeType`, `usageLocation`. |
| `groupScope.securityEnabledOnly` | `true` | Microsoft 365 groups are not entitlements. |
| `groupScope.includeMailEnabled` | `false` | Mail-enabled security and distribution groups are left out unless set. Listed, they are not manageable. |
| `requireDirectMembership` | `false` | Grant a group directly even when the person holds it through a nested group. Console: *Require direct membership*. |
| `timeoutMs` | `30000` | |

**Capabilities.** `GET /api/admin/targets/:id/capabilities` serves the matrix
and the target page renders it:

| Capability | Status | Graph permission | What it does |
| --- | --- | --- | --- |
| readAccounts | available | `User.Read.All`, `GroupMember.Read.All` | Pages `/users`; reads direct and transitive memberships in `$batch`es of 20. A user whose membership read fails is returned marked as such, never dropped. |
| createAccount | available | `User.ReadWrite.All` | `POST /users` carrying the correlation marker; a retry finds the user by it instead of creating a second. |
| updateAccount | available | `User.ReadWrite.All` | `PATCH` of the requested attributes that are in `managedAttributes`. Never the UPN, `accountEnabled` or the marker. |
| enable / disable | available | `User.ReadWrite.All` | `PATCH accountEnabled`. |
| renameAccount | available | `User.ReadWrite.All` | `userPrincipalName` and `mailNickname`. |
| archiveAccount | available | `User.ReadWrite.All`, `GroupMember.ReadWrite.All` | Revokes each managed membership, then disables. No container, no delete. |
| grant / revoke entitlement | available | `GroupMember.ReadWrite.All` | Adds or removes a direct member. "Already a member" and "not a member" are success. A grant is refused before any request for a dynamic, on-premises synced, mail-enabled security or distribution group. |
| readBack | available | `User.Read.All`, `GroupMember.Read.All` | The user and its direct `memberOf`; incomplete when the membership read fails. |
| searchEntitlements | available | `Group.Read.All` | `$search` on `displayName`, falling back to `startswith`. |
| readCredentialExpiry | optional | `Application.Read.All` | The app registration's own `passwordCredentials`, for the credential inventory. |
| nestedGroups | available (fake Graph only) | `GroupMember.Read.All` | Read only: `transitiveMemberOf` per user, `transitiveMembers` per group. Groups are never nested or un-nested. |
| dynamicGroups | available (fake Graph only) | `Group.Read.All` | Read only: listed as not manageable; a membership in one is reported as held. |
| roleAssignableGroups | available (fake Graph only) | `GroupMember.ReadWrite.All`, `RoleManagement.ReadWrite.Directory` | Grants and revokes are refused in the plan when the token lacks the role permission. |
| deleteAccount | available (fake Graph only) | `User.ReadWrite.All` | `DELETE /users/{id}` for a disabled leaver `deleteAfterDays` after departure; Entra keeps the user 30 days. |

**The correlation marker.** Every create writes a marker derived from the id
of the action that proposed it into `correlationField`, and nothing ever
changes it afterwards. Before any `POST /users`, the connector searches for
that marker; a hit is the anchor and nothing is created. A search that fails
is a failure, not "not found", because "not found" is what leads to a second
account. (`employeeId` holds 16 characters, so a long action id is
represented by a 16-character digest of it; retries derive the same one.)

**User principal names.** A generated correlation key never contains `@`, so
the connector completes it: a key that already has one is used as it is;
otherwise `<key>@<userPrincipalDomain>`; otherwise `<key>@<tenantId>` when the
tenant id is a domain; otherwise the create is refused, naming
`userPrincipalDomain`. The account profile's Preview shows the full UPN each
person would get and reports when none can be formed. Changing
`userPrincipalDomain` never requires re-entering the secret.

**Existing users.** A user read from Graph holds a correlation key only when
its UPN is in the domain Syntra would create it in; the key is the local part
(`anna.novak@contoso.com` holds `anna.novak`). A run never takes an existing
user over: it binds a person only by object id, and an existing in-domain user
reserves its name, so the person is proposed the next free one
(`anna.novak2`). A create Graph refuses because the UPN is taken marks the
account `conflict`, and later runs leave that person alone. **Adopt** on the
person's account is the way out, and is a person's decision: it shows the
specific user it would bind
(`GET /api/admin/targets/:id/accounts/:personId/adoption-candidate`), then binds
it on a written reason (`POST …/adopt`) with one read and no write in Entra.
A user in another domain is not offered (`404 candidate-not-visible`).

**No containers.** Entra ID has no OUs. Runs skip the container check for this
target; the profile's container template and fallback are ignored (`/` is the
conventional value); moving an account or mapping an org unit to a container
is refused with `409 no-containers`; mirroring is refused with
`422 mirror-unsupported`.

<a id="entra-group-kinds"></a>**Group kinds.** Catalog refresh records each group's kind
(security, Microsoft 365, mail-enabled security, distribution), whether it is
dynamic, synced from on-premises Active Directory or role-assignable, and
whether it has groups as members. The rule editor and the person's access page
show it.

| Kind | Grant and revoke | In a run |
| --- | --- | --- |
| Assigned security, Microsoft 365 | Direct membership | Planned and applied. |
| Dynamic | Never | A grant a rule asks for is recorded `skipped`: *Cannot be granted here: dynamic membership group, whose members Entra sets from a rule.* The run does not fail. A membership is reported as held, never as drift, and never revoked. |
| On-premises synced | Never | As dynamic; change the members in Active Directory. |
| Mail-enabled security, distribution | Never | As dynamic; members are managed in Exchange Online. |
| Role-assignable | Needs `RoleManagement.ReadWrite.Directory` | Without it, the catalog row and the rule editor show the refusal, and each grant or revoke is recorded `refused` with that reason. The run ends `partially_applied`. |

**Nested groups.** Each run reads every user's transitive memberships and,
once per group, which groups sit inside it. A person who holds group G through
a nested group is not granted G directly, unless `requireDirectMembership` is
set. Holdings through nesting are never drift, never revoked and never
counted as missing. A revoke of G removes only the direct membership; when the
person still holds G through a nested group, the plan says *Direct membership
removed. Access remains through group "&lt;name&gt;".* Syntra never adds,
removes or changes the nesting itself. A user whose transitive read fails is
skipped for that run as an incomplete read. The person's access page lists
*Held through nested groups* per account, with the groups they come through,
as the last run read them.

Each run makes two extra `$batch` reads per 20 users (transitive memberships)
and one per 20 distinct groups held (nesting); catalog refresh makes one per
20 groups. The group kinds, nesting and role permission check are verified
against the fake Graph only, not against a real tenant.

**Errors.** Messages carry the HTTP status and Graph's `error.code`, never
Graph's message or a request body. 401 and 403 are `unauthorized` (credential
or consent), 404 `not_found`, 409 `conflict` — none retried. 429 is
`throttled` and retried after `Retry-After`, within the run's budget; 5xx and
connection failures are `transient` and retried up to `maxAttempts`. A token
endpoint failure reads *the token endpoint answered HTTP &lt;n&gt;
(AADSTS&lt;code&gt;)*.

**Rotating the client secret.** Add the new secret to the app registration;
type it into the target (or use the dual-secret
[rotation](#rotating-a-connector-credential)); saving clears the cached tokens
and tests the new secret, recording a readiness check that starts
*credential rotated:*. Check that check passed, then remove the old secret
from the app registration. The token cache is keyed on a digest of the secret,
so a rotated secret is never served a token the old one obtained.

**Moving a REST-document Entra target to the native connector.** The target
page converts an `httpJson` target pointed at Graph in place. It first shows a
revision-bound preview of the derived configuration and of what is kept —
accounts, entitlements, rules, run history, schedule, profile and the saved
credential — and applying it changes only the adapter type and configuration
(`provision.target.connector-migrate` in the audit log). Only the standard
Graph and Microsoft identity v2 endpoints are accepted. Test the connection and
run a lifecycle simulation before enabling writes again: earlier readiness
evidence is stale by design, because the configuration changed.

**Validating against a disposable tenant.** The automated tests prove protocol
handling against a fake Graph, not Graph itself. `pnpm entra:validate` checks a
real tenant read-only (token, paged users, groups, search, a read-back), with
`ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID` and `ENTRA_CLIENT_SECRET` set. `--write`,
refused unless `ENTRA_DISPOSABLE_TENANT=yes`, also creates a user
`${ENTRA_TEST_USER_PREFIX}<runid>@${ENTRA_TEST_DOMAIN}`, re-creates it under
the same action id (expecting the same anchor), updates it, grants and revokes
each group in `ENTRA_TEST_GROUP_IDS`, and disables it — never deleting it. The
evidence is written to `test-results/entra-evidence-<timestamp>.json`.

### Syncing passwords to Active Directory and Entra ID

**Target → Sync passwords from Syntra** (`syncPassword`, off by default) sets a
person's new Syntra password on their account at that target, every time it is
set in Syntra:

| Where the password is set | Must change at next sign-in on the target |
|---|---|
| Self-service change on **Security** | no |
| Forgot-password reset | no |
| Renewal of an expired password at sign-in | no |
| An administrator's **Set password** on the account | yes, except for a service account |

It reaches the accounts of the user's linked person (`User.personId`) that are
`active` or `disabled` at an enabled target with the setting on. A user with no
person, and a pending, archived or deleted account, is left alone.

**The order, and what a refusal does.** Active Directory targets are written
first, then Entra ID, one at a time, before Syntra's own hash. If the first
target written refuses the password under its own policy, nothing is changed
anywhere and the person is told which target refused it; a reset link stays
usable. Once one target holds the new password, Syntra commits, and any later
failure is shown to the person and recorded as `auth.password_sync_failed`. A
target that cannot be reached never blocks the change. Every write is audited
as `auth.password_synced` or `auth.password_sync_failed`, with the target and
the trigger and never the password. A target with external writes paused, or
on an adapter past its deprecation date, is skipped.

**What the credential needs.** Setting a password without the old one is a
reset, and the target's credential must hold the reset right:

- **Active Directory:** *Reset Password* on the user objects in the target's
  base DN, over LDAPS or StartTLS:

  ```powershell
  dsacls "OU=Syntra,DC=example,DC=local" /I:S /G "EXAMPLE\svc-syntra:CA;Reset Password;user"
  dsacls "OU=Syntra,DC=example,DC=local" /I:S /G "EXAMPLE\svc-syntra:WP;pwdLastSet;user"
  ```

  The domain's complexity and history rules apply; minimum password age does
  not, as for any reset.
- **Entra ID:** the application permission `User-PasswordProfile.ReadWrite.All`
  with admin consent. A user synced from on-premises AD
  (`onPremisesSyncEnabled`) is skipped: Graph refuses the write, and their
  password reaches Entra ID from AD through password hash sync. Turn sync on
  for the AD target instead. Graph refuses to reset an administrator's password
  unless the application also holds a role that may reset it.

A credential with reset rights can take over every account it covers, so keep
the scope to the OUs Syntra manages, and treat the vault and its master key
accordingly. When a user's directory source writes passwords back (above), a
target paired with that source is not written a second time.

### SCIM 2.0 targets

Type `scim2`, for any service provider that implements SCIM 2.0: users by
`/Users`, entitlements as group membership by `PATCH` on `/Groups`, read back
from the group. The credential is the bearer token the service provider issued.

| Key | Default | Meaning |
|---|---|---|
| `baseUrl` | required | The SCIM base, `https://…`. |
| `userResourcePath` / `groupResourcePath` | `/Users` / `/Groups` | Paths under the SCIM base URL, editable as User resource path and Group resource path. Preserve the provider's casing; use `/users` and `/groups` when required. |
| `pageSize` | `200` | |
| `connectTimeoutMs`, `timeoutMs` | `10000`, `60000` | |
| `allowPrivateAddresses` | `false` | |

A SCIM target places accounts in no container, so container settings are
ignored and mirroring is refused. This is Syntra pushing *out*; a system
pushing users *into* Syntra is [Provisioning into Syntra with SCIM](#provisioning-into-syntra-with-scim).

For FMX, map `oidc_subject` to `%person.syntraUserId%` in the account
profile. This is the immutable Syntra login user UUID used to link provisioning
with SSO. It is never an email address or the Person UUID. The placeholder
resolves only when the person has exactly one linked Syntra login; no login or
multiple logins makes the mapping unresolvable and prevents provisioning for
that person. Resolve the login link before enabling automatic provisioning.
A successful connector connection test alone does not validate this mapping.

Create groups in FMX first, discover them as Syntra target entitlements, then
assign those entitlements through provisioning rules. FMX's “Add newly
provisioned users automatically” option works independently of Syntra group
assignments.

#### Atlassian Cloud

Atlassian Cloud provisions users and groups through its SCIM-based user
provisioning API, so it is a SCIM 2.0 target, not a REST document.

Status: Untested. Set up from Atlassian's API reference; not yet run against a
real Atlassian organization.

1. In Atlassian Administration, set up user provisioning for your identity
   provider directory, and copy the **directory base URL** and the
   **API key**. Atlassian shows the key once.
2. **Target systems → New target → SCIM 2.0**. **Base URL**:
   `https://api.atlassian.com/scim/directory/<directory id>`. **Bearer token**:
   the API key. Keep the resource paths `/Users` and `/Groups`.
3. **Account profile**: correlation key `%person.businessEmail%`; attributes
   `emails` = `%person.businessEmail%` (Atlassian requires it),
   `name.givenName`, `name.familyName` and `displayName`.
4. Create the groups in Atlassian first; they are then discovered as
   entitlements.

What to check on the first run, because the API reference does not settle it:

- **Removing a group member.** Syntra sends
  `{"op": "remove", "path": "members[value eq \"<id>\"]"}`; Atlassian documents
  only adding members by `PATCH`.
- **Re-enabling.** Disabling sets `active` to `false`. Atlassian documents
  reactivation in Atlassian Administration, not through the API.
- **Large groups.** Group membership is read from `GET /Groups/{id}`; Atlassian
  allows 35,000 members in a group and does not say whether all are returned.
- **Existing Atlassian accounts.** A create for an email that already has a
  managed Atlassian account links to that account instead of making a new one.

#### Slack

Slack's SCIM API is on the Business+ and Enterprise plans.

Status: Untested. Set up from Slack's SCIM API reference; not yet run against
a real workspace.

1. Create a Slack app with the `admin` user scope and install it: a workspace
   Owner or Admin on Business+, an Org Owner on Enterprise. Copy the user
   OAuth token. It acts with its installer's rights, so that person must stay
   an Owner or Admin.
2. **Target systems → New target → SCIM 2.0**. **Base URL**:
   `https://api.slack.com/scim/v2`. **Bearer token**: the user OAuth token.
   Keep the resource paths `/Users` and `/Groups`.
3. **Account profile**: correlation key without an `@`, at most 21
   characters, e.g. `%person.givenName.initial%%person.familyName%`: Slack
   usernames take letters, digits, `.`, `_` and `-`, and Slack converts any
   other character to `_`. Attributes `emails` = `%person.businessEmail%`
   (Slack requires it), `name.givenName`, `name.familyName` and `displayName`.

Slack never deletes a user: disabling deactivates. An email address that
belongs to a deactivated Slack user cannot be used for a new one until it is
changed in Slack.

What to check on the first run:

- **Removing a group member.** Syntra sends
  `members[value eq "<id>"]`; Slack's example writes the id without quotes.
- **Long usernames.** Syntra does not shorten SCIM keys to 21 characters. A
  longer key is refused by Slack.
- **Create retries.** Slack's v2 API does not filter users, so the check before
  a create reads every user. On a large workspace this is slow.
- **Rate limits.** Concurrent writes to one user or group answer `429` with
  `Retry-After`; the run retries them.

**GitHub** has no shipped document. Organization membership cannot be
expressed as a REST document: an invitation becomes a membership only when the
person accepts it, removal is a `DELETE`, and the members list has no email to
correlate by. GitHub Enterprise Managed Users are provisioned by SCIM
(`https://api.github.com/scim/v2/enterprises/<enterprise>`); this target has
not been run against it, and GitHub requires `emails[].type`, which this
target does not send.

### REST API connector documents

Type `httpJson` runs a **connector document**: JSON describing a system's REST
API — its base URL, authentication, how to list, create, update, enable,
disable and read back an account, optionally entitlements and containers, and
how its refusals look. **Target systems → New target → REST API** offers the
shipped documents as starting points (`GET /api/admin/targets/connector-documents`):
Snipe-IT, Mattermost, GitLab, Google Workspace and Microsoft Entra ID. The one you pick is
**copied into the target's own configuration** and edited there, so editing
one target's never changes another's — or changes a plan between its preview
and its apply.

For any other system, choose **Another application**. **Configure connector**
edits the document as a form, in sections: Connection, Sign-in, Reading
accounts, Field mapping, Account changes, Groups and roles, and Errors.
**Fill from field mapping** writes the create and update bodies from the field
mapping. Each field is checked against the connector schema as you type
(`POST /api/admin/targets/connector-documents/validate`). **Edit as JSON**
shows the same document as text; keys the form has no control for are kept.

- **Authentication** is one of `bearer` (the credential sent as a bearer
  token), `basic` (a username in the document, the password in the vault),
  `header` (a named header and optional prefix, e.g. `X-Api-Key`), `query`
  (a named query parameter, e.g. `api_key`, for an API that accepts nothing
  else; URLs end up in proxy logs), or `oauth2` client credentials (an
  `https://` token URL, client id and scope in the document, the client secret
  in the vault). `oauth2` takes `clientAuth: "basic"` for a token endpoint
  that wants the client id and secret as HTTP Basic, and `tokenParams` for
  extra fields such as Auth0's `audience`. `google_service_account` signs in
  as a Google service account with domain-wide delegation: the document names
  the admin to impersonate (`subject`) and the `scopes`, and the vault holds
  the service account's JSON key file. See
  [Google Workspace](#google-workspace). The credential never appears in the
  document.
- **Paging** is `none`, `cursor` (a next-page URL or token in the body),
  `offset` (`limit`/`offset`), `page` (numbered pages; `firstPage` 0 or 1,
  ending at the first empty page, or at `totalAt`), or `link` (the `Link`
  header's `rel="next"`). A throttled (`429`) or failed (`5xx`) page is tried
  up to four times, waiting as long as `Retry-After` says, up to a minute. A
  read that still fails fails whole; no partial list is used.
- **Paths** are dotted property names; a number is a list position, so
  `emails.0.value` reads the first address.
- **Placeholders**: `{{anchor}}`, `{{correlationKey}}`, `{{actionId}}`,
  `{{entitlementId}}`, `{{initialPassword}}`, `{{reason}}`, `{{enabled}}` and
  `{{attr.name}}` (`{{attr.name[]}}` for every value). Add `|number` or
  `|boolean` to send a typed value: `"{{attr.departmentId|number}}"` sends
  `12`, not `"12"`. A value with nothing to put in it is left out of the
  request. Paths, query parameters and per-request `headers` take
  placeholders too; `{{initialPassword}}` renders only in a body.
- **Bodies** are JSON, or `"bodyFormat": "form"` for
  `application/x-www-form-urlencoded` (one flat object).
- **Accounts**: `enabledWhen` reads enabled state from a field that is not a
  boolean (`{"at": "delete_at", "equals": "0"}`); `exclude` leaves out bots and
  service users (`[{"at": "is_bot", "equals": "true"}]`); `find` looks one
  correlation key up before a create instead of reading every account; and
  `createsEnabled: true` says the target cannot create a disabled account, so
  a pre-hire create is followed by the document's `disable`; `followUps` are
  further writes after a create or update, each made only when the account
  has a value for its `when` attribute (Mattermost's sign-in method).
- **Lookups** turn a name into the target's id for it, for an API that takes
  a related record by id (Snipe-IT's `department_id`). Each entry under
  `lookups` names the `attribute` holding the name, a `list` to read (with
  `{{value}}` as the name, e.g. `"query": {"search": "{{value}}"}`), and where
  each item's `nameAt` and `idAt` are. The item whose name equals the value,
  ignoring case and surrounding spaces, gives `{{lookup.<name>}}` in
  `account.create`, `account.update` and `account.followUps`; use
  `{{lookup.department|number}}` for a numeric id. `create` (a `POST` with
  `anchorAt`) makes the item when none matches; without it, the write fails.
  Two items with the same name always fail it. `htmlEscaped: true` compares
  names a target sends HTML-escaped (`R&amp;D`). An attribute with no value
  sends no field. Lookups run when an action is applied, never for a preview.
- **Only what the document declares is possible.** A document with no create
  cannot create. `DELETE` is refused on every account operation except
  `account.delete`, below.
- **Deleting accounts**: `account.delete` declares how one account is deleted.

  ```json
  "delete": {
    "method": "DELETE",
    "path": "/users/{{anchor}}",
    "successStatuses": [204],
    "notFoundMeansDeleted": true
  }
  ```

  | Key | Default | Meaning |
  |---|---|---|
  | `method` | `DELETE` | `DELETE` or `POST` (for `POST /users/{{anchor}}/delete`). |
  | `path` | required | Must contain `{{anchor}}`. |
  | `query`, `headers` | none | As for other requests. No body. |
  | `successStatuses` | `[200, 204]` | 2xx statuses that mean deleted. |
  | `notFoundMeansDeleted` | `true` | A `failures.notFound` status counts as already deleted, once the account list confirms the account is gone. |

  The document also needs an enabled state (`enabledWhen`, or a field mapped
  to `active`, `enabled` or `accountEnabled`); without one the target does not
  advertise delete. Before the request Syntra reads the account and sends
  nothing when it is enabled, unreadable, excluded or already gone. Any other
  status, a timeout or a network error is a failure, never a delete. Runs
  delete only after *Delete accounts after N days inactive* is set on the
  target: it starts empty (never) for a REST API target, and it must be
  emptied before `account.delete` is taken out of the document. In the
  console: **Connector document → Account changes → Delete accounts**.
  Of the shipped documents only Microsoft Entra ID declares a delete.
- **Refusals**: HTTP status lists for unauthorized, not-found, conflict and
  throttled; optionally `failures.body` for an API that answers `200` and puts
  the refusal in the body (Snipe-IT does), and `failures.error` for one that
  answers `400` or `422` with the reason in the body (Mattermost does).
  `failures.error` names where the message is (`messageAt`) and which words
  make it a conflict or not-found; the run then shows the target's message,
  with the credential, the initial password and token-shaped strings removed.
- **Test connection** reads the first page and shows up to five accounts as
  the document maps them, how many were skipped, and the target's fields the
  document does not read. A schema error in the document is shown under the
  document with its path, e.g. `account.list.paging.style`.
- **A saved credential is reused by Test connection** only while the
  document's `baseUrl` host and its authentication (type, token URL, client
  id, header or parameter name, Google subject and scopes) are unchanged.
  Changing either needs the credential typed again.
- **Naming**: without a `naming` block a correlation key follows Active
  Directory's rule — letters, digits, `.` and `-`, 20 characters. A document
  may allow an email-shaped key instead (Snipe-IT's does).
- **A provenance field** records which action created an account, so a retried
  create adopts only its own account; without one the connector refuses to
  create.

**Microsoft Entra ID** as a document still works; the
[native connector](#microsoft-entra-id) is the better choice, and an existing
document target can be converted in place.

### Google Workspace

The shipped Google Workspace document provisions users, group memberships and
org units through the Admin SDK Directory API. It signs in as a service
account with domain-wide delegation (`google_service_account`): Syntra signs a
JWT with the service account's key, exchanges it at Google's token endpoint
for a token that acts as an admin, and refreshes it a minute before it
expires. There is no archive: suspension is what archiving means there.

Status: Untested. It has not been verified against a real tenant yet.

1. In the Google Cloud console, pick or create a project and enable the
   **Admin SDK API**.
2. Under **IAM & Admin → Service accounts**, create a service account. It
   needs no IAM roles.
3. On the service account, **Keys → Add key → Create new key → JSON**. Keep
   the downloaded file; Google does not show it again.
4. Copy the service account's **Unique ID** (its OAuth client ID; also
   `client_id` in the key file).
5. In the Google Admin console, **Security → Access and data control → API
   controls → Manage domain-wide delegation → Add new**. Enter the client ID
   and these scopes, comma-separated:
   - `https://www.googleapis.com/auth/admin.directory.user`
   - `https://www.googleapis.com/auth/admin.directory.group.member`
6. In Syntra, add a target from the **Google Workspace** document. In
   **Configure connector → Sign-in**, set **Admin to impersonate** to a
   Google Workspace admin who can manage users and groups
   (`auth.subject`). The document ships with `{adminEmail}`; a target is
   not saved until it is an email address.
7. Paste the whole JSON key file into **Service account key (JSON)** and run
   **Test connection**.

The token endpoint is the key file's `token_uri` and must be `https://`. The
JWT names the key's `client_email` as its issuer and is signed with its
`private_key`, which never leaves Syntra.
Errors name the service account and Google's error code:

| Message contains | Do |
| --- | --- |
| `(unauthorized_client)` | Authorize the client ID for both scopes (step 5). Changes can take a few minutes to apply. |
| `(invalid_grant)` | Check that the admin to impersonate is an active user and that the key was not deleted. |
| `is missing from the vault`, `is not valid JSON`, `has no "private_key"` | Save the whole JSON key file as the credential again. |

A refused token (`400`, `401`, `403`) fails the action and is not retried; a
`429` or `5xx` from the token endpoint is retried like any other throttled
or failed request.

### Snipe-IT

The shipped Snipe-IT document provisions Snipe-IT **user accounts** through
REST API v1:

| Operation | Request | Notes |
| --- | --- | --- |
| Read accounts | `GET /api/v1/users?sort=id&order=asc&limit=500&offset=N` | Offset paging, held to the response's `total`. |
| Create | `POST /api/v1/users` | `first_name`, `last_name`, `username`, `email`, `jobtitle`, `department_id`, `password` and `password_confirmation` (the run's initial password), `activated`, and Syntra's marker in `employee_num`. |
| Update | `PATCH /api/v1/users/{id}` | `first_name`, `last_name`, `email`, `jobtitle`, `department_id`. |
| Department | `GET /api/v1/departments?search=<name>`, then `POST /api/v1/departments` if none matches | Before a create or update of an account with a `department` attribute. The id found or made is sent as `department_id`. |
| Rename | `PATCH /api/v1/users/{id}` | `username`. |
| Disable / enable | `PATCH /api/v1/users/{id}` | `activated: false` / `true` — Snipe-IT's *This user can login*. |
| Read-back | `GET /api/v1/users/{id}` | |

No groups, permissions or entitlements; no delete and no archive (Snipe-IT
keeps a user's checkout history, so a leaver is deactivated); no locations,
companies or managers.

**Departments.** The department is matched by name, ignoring case: a person
whose `department` attribute is `Nursing` is put in Snipe-IT's *Nursing*
department, which Syntra creates if it does not exist. Two Snipe-IT
departments with the same name fail the write until one is renamed. A person
with no department sends none, and Snipe-IT keeps whatever it has. A target
created before this release keeps its stored document: in **Configure
connector**, pick **Snipe-IT** under **System** again to load the shipped
document, put your `baseUrl` back, and save. An account already provisioned
gets its department the next time Syntra updates it: a run compares a
person's attributes with the ones it last applied, not with what Snipe-IT
holds, so an account whose attributes have not changed is not written.

**Setting it up.**

1. Sign in to Snipe-IT as the account Syntra should act as. It needs to view,
   create and edit users, and to view and create departments; a permission
   group with those permissions is better than a superuser.
2. User menu → **Manage API Keys** → **Create New Token**, and copy it (it is
   shown once).
3. **Target systems → New target → REST API → Snipe-IT**, and paste the token
   as **Personal API key**. It is sent as `Authorization: Bearer <key>`.
4. **Edit the connector document** and replace `{instance}` in `baseUrl`:
   `https://assets.example.com/api/v1`.
5. If your Snipe-IT already uses employee numbers, point the provenance path
   and the create body's `employee_num` at a field you do not use, before the
   first create.

**Account profile.** Correlation key `%person.businessEmail%`; attributes
`givenName` = `%person.givenName%` (Snipe-IT refuses a user with no first
name), `familyName` = `%person.familyName%`, `mail` = `%person.businessEmail%`,
`title` = `%contract.jobTitle%`, `department` = `%contract.department%`; no
`displayName`. The generated initial
password is sent as both password fields, so it must satisfy the instance's
password policy (eight characters by default). **Use the email address as the
username when people sign in to Snipe-IT through SAML**: Snipe-IT matches the
assertion's NameID, which is the person's email address, against `username`,
and any other template gives accounts nobody can sign in to by SSO. Without
SSO, `%person.givenName.initial%%person.familyName%` works too.

When Snipe-IT's **SAML username attribute** setting names an attribute (the
catalog entry's is `username`), Snipe-IT matches that attribute instead of the
NameID. The catalog entry sends `username` as the person's business email, the
same value as the account name. An application created from the catalog before
this sent the Syntra login there, and every provisioned user was returned to
Snipe-IT's login form: change the application's `username` claim to
**Person → Business email**.

The document's `naming` block (`"allow": "email"`, `"maxLength": 191`) is what
permits that: the key is lowercased, accents folded, and letters, digits,
`.`, `-`, `_`, `+` and one `@` kept; a collision is suffixed before the `@`
(`jane.doe2@example.com`), and truncation never cuts the domain. **A Snipe-IT
target created before the block shipped has the old document embedded**, which
folds the `@` away (`jane.doeexample.com`): add the block under *Edit the
connector document* before switching to `%person.businessEmail%`. With renaming
on, that can propose renames, each waiting for confirmation.

**Refusals answered with 200.** Snipe-IT answers `200 OK` with
`"status":"error"` in the body when it refuses. The document declares that, so
such an answer is a `conflict` when a value is already taken, `not_found` when
the user is gone, otherwise `rejected`, and the run shows Snipe-IT's own
message with the API key, the initial password, addresses and token-shaped
strings removed. Snipe-IT throttles its API at 120 requests a minute by
default; a 429 is retried.

**Cloudflare in front.** Cloudflare refuses a request with no user agent with
*error 1010*, which looks like an authentication failure. The document sends
`User-Agent: Syntra-Provisioning/1`; keep it, or another explicit value your
rules allow.

**Single sign-on to Snipe-IT** is a separate registration: **Applications →
Add from the catalog → Snipe-IT**, with its hostname. It registers the entity
ID `https://<host>`, the ACS `https://<host>/saml/acs`, an email NameID, the
`username`, `email`, `firstname` and `lastname` attributes, single logout at
`https://<host>/saml/sls` in the HTTP-Redirect binding (the only one Snipe-IT's
SLS answers), and the launch address `https://<host>/login/saml`. Importing
Snipe-IT's own SP metadata instead picks up the binding as well.

The document's shapes follow Snipe-IT's API reference and are tested against an
in-memory Snipe-IT; run a lifecycle simulation and one real create and
deactivate against a test instance before enabling writes.

### Mattermost

The shipped Mattermost document provisions Mattermost **user accounts** and
**team membership** through REST API v4:

| Operation | Request | Notes |
| --- | --- | --- |
| Read accounts | `GET /api/v4/users?page=N&per_page=200` | Pages from 0, ending at the first empty page. Bots (`is_bot`) are left out. |
| Look up before a create | `GET /api/v4/users/username/{username}` | `404` means free. |
| Create | `POST /api/v4/users` | `username`, `email`, `first_name`, `last_name`, `position`, `password` (the run's initial password), and Syntra's marker in `props.syntra_action_id`. |
| Update | `PUT /api/v4/users/{id}/patch` | `first_name`, `last_name`, `email`, `position`. |
| Rename | `PUT /api/v4/users/{id}/patch` | `username`. |
| Disable / enable | `PUT /api/v4/users/{id}/active` | `active: false` / `true`. Enabled state is read from `delete_at` (`0` is active). |
| Sign-in method | `PUT /api/v4/users/{id}/auth` | After every create and update, when the account profile maps `authService`. `auth_service` and `auth_data`. |
| Read-back | `GET /api/v4/users/{id}` | |
| Teams | `GET /api/v4/teams`, `GET /api/v4/teams/{id}/members` | Each team is an entitlement. |
| Grant / revoke a team | `POST /api/v4/teams/{id}/members`, `DELETE /api/v4/teams/{id}/members/{user}` | Removes the membership only. |

No channels, no archive and no delete. A pre-hire account is created and then
deactivated, because Mattermost's create always makes an active user.

**Setting it up.**

1. **System Console → Integrations → Integration Management**: turn on
   **Enable Personal Access Tokens**.
2. Use a System Admin account, or a bot account given the System Admin role
   (**Integrations → Bot Accounts**). Syntra needs to read, create and edit
   users and manage team members.
3. On that account's **Profile → Security → Personal Access Tokens**, create a
   token and copy it (it is shown once).
4. **Target systems → New target → REST API → Mattermost**, and paste the
   token as **Personal access token**.
5. **Edit the connector document** and replace `{instance}` in `baseUrl`:
   `https://chat.example.com/api/v4`.
6. **Test connection**, and check the first accounts it read.

**Account profile.** Correlation key: Mattermost usernames are 3 to 22
characters, start with a letter, and use lowercase letters, digits, `.`, `-`
and `_`; the default naming rule (letters, digits, `.` and `-`, 20
characters) fits, e.g. `%person.givenName.initial%%person.familyName%`.
Attributes `givenName`, `familyName`, `mail` (required; Mattermost refuses a
user with no email) and `title`; `authService` and `authData` for single
sign-on (below). The initial password must meet the server's
password requirements (**System Console → Authentication → Password**).

**Refusals.** A username or email already in use is `400` with
`An account with that username already exists.`, reported as a conflict with
Mattermost's own message.

**People who already have an account.** Syntra never takes an existing
Mattermost user over on its own: the user's name is reserved, Syntra asks for
the next free one (`ssander2`), and Mattermost refuses it because the email is
taken. **Adopt** on the person's account then finds the existing user by the
person's business email (exactly one match, read from `mail`) and binds it
under its own name, so no rename follows. Two users with the same email are
refused; pick by hand. **Accounts in conflict → Find conflicts** on the target
lists every person in conflict and the Mattermost user each would adopt, from
one read; **Adopt N accounts** adopts those with a match, each with its own
audit event. A person whose match changed since the list was read is skipped.
Mattermost's API rate limit, when on, answers `429`;
reads wait and retry, writes are retried by the run.

**Single sign-on.** For SAML sign-in (a Mattermost Enterprise feature), map
two attributes in the account profile: `authService` to `saml`, and
`authData` to what Mattermost's SAML login matches users on: the value of
**Id Attribute** (System Console → Authentication → SAML 2.0), or
`%person.businessEmail%` when none is set. Every create and update then
switches the Mattermost user to SAML sign-in, so a person who already had an
email-and-password user signs in to it instead of getting "An account with
that username already exists". Repeating the switch changes nothing. Users
are switched on the next run after the mapping is saved, adopted users
included. A target created before this document carried the switch needs
**Edit the connector document** to add `account.followUps` from the shipped
document.

On the Syntra application, turn on **Sign the whole response, not only the
assertion**: Mattermost rejects a response whose only signature is on the
assertion, with "We received an invalid signature in the response from the
Identity Provider".

The document is tested against an in-memory Mattermost that follows the API
v4 reference. Run a lifecycle simulation and one real create, team grant and
deactivate against a test server before enabling writes.

### GitLab

The shipped GitLab document provisions **user accounts** and **direct group
membership** on a GitLab self-managed instance through REST API v4. GitLab.com
is not supported: creating and blocking users there is not open to customers.

Status: Untested. It has not been run against a real GitLab instance yet.

| Operation | Request | Notes |
| --- | --- | --- |
| Read accounts | `GET /api/v4/users?pagination=keyset&order_by=id&sort=asc&per_page=100&humans=true` | Keyset paging, following the `Link` header. Bots and internal users are left out. |
| Look up before a create | `GET /api/v4/users?username={username}` | An empty list means free. |
| Create | `POST /api/v4/users` | `username`, `name`, `email`, `password` (the run's initial password), `skip_confirmation: true`, and Syntra's marker in `note`. |
| Update | `PUT /api/v4/users/{id}` | `name`. |
| Rename | `PUT /api/v4/users/{id}` | `username`. |
| Disable / enable | `POST /api/v4/users/{id}/block`, `POST /api/v4/users/{id}/unblock` | Enabled state is read from `state`: only `active` is enabled. |
| Read-back | `GET /api/v4/users/{id}` | |
| Groups | `GET /api/v4/groups?all_available=true`, `GET /api/v4/groups/{id}/members` | Each group is an entitlement, named by its full path. Direct members only. |
| Grant / revoke a group | `POST /api/v4/groups/{id}/members`, `DELETE /api/v4/groups/{id}/members/{user}?skip_subresources=true` | Granted as Developer (`access_level` 30). Revoking keeps the user's direct memberships of subgroups and projects. |

No archive and no delete: a leaver is blocked.

**Setting it up.**

1. Sign in to GitLab as an administrator, or create an administrator account
   for Syntra.
2. Create a personal access token for that account in its user settings, with
   the `api` scope and an expiry date. Copy it (it is shown once).
3. **Target systems → New target → REST API → GitLab**, and paste the token as
   **API key**. It is sent as the `PRIVATE-TOKEN` header.
4. **Edit the connector document** and replace `{instance}` in `baseUrl` with
   the host of the instance's `external_url`: `https://gitlab.example.com/api/v4`.
   GitLab's page links point at that host, and a page link to any other host
   fails the read.
5. **Test connection**, and check the first accounts it read.

**Account profile.** Correlation key: GitLab usernames take letters, digits,
`_`, `-` and `.`, and no `@`; the default naming rule fits, e.g.
`%person.givenName.initial%%person.familyName%`. Attributes `displayName`
(required: GitLab refuses a user with no name) and `mail` (required). The
initial password must meet the instance's minimum password length and
complexity settings.

**Limits.**

- **Email is set when the user is created, never after.** GitLab changes a
  primary email only to an address already added to the user as a secondary
  one, so the update does not send `mail`.
- **One access level per target.** Every group is granted at Developer. For
  another role, change `access_level` in `entitlement.grant` (10 Guest, 20
  Reporter, 30 Developer, 40 Maintainer, 50 Owner). A member whose level was
  changed in GitLab still counts as a member and is not changed back.
- **`note` holds Syntra's marker.** A create writes its action id into the
  user's administrator note. If your administrators use notes, point
  `provenance.path` and the create body's `note` at a field you do not use
  before the first create.
- **Deactivated and LDAP-blocked users cannot be unblocked by the API.** GitLab
  answers `403`, and the enable fails as unauthorized. A user GitLab
  deactivated for being dormant reads as disabled, and is reactivated by
  signing in.
- **Revoking a group membership that is already gone** fails with `404`.
- **Rate limits** answer `429`; reads wait and retry, writes are retried by the
  run.

The document is tested against an in-memory GitLab written from GitLab's API
reference. Run a lifecycle simulation and one real create, group grant and
block against a test instance before enabling writes.

### Connector service targets

Type `remote`, for a system no built-in type or connector document can
express. You run a small HTTPS service, built with
[`@syntra/connector-sdk`](connector-sdk.md), that talks to the system; Syntra
calls it. Its code runs in its own process, never in Syntra's. The credential
is a **shared secret** of at least 32 characters that both ends sign requests
with; it is never sent.

| Key | Default | Meaning |
|---|---|---|
| `baseUrl` | required | The service URL, `https://…`. Console label: Service URL. |
| `placesAccountsInContainers` | `false` | Must match what the service declares. The connection test fails when it does not. |
| `pageSize` | `200` | Accounts, entitlements and containers per page, at most 1000. |
| `timeoutMs` | `30000` | Per request, 1000 to 120000. A write that times out is retried. |
| `allowPrivateAddresses` | `false` | |
| `naming` | `sam` | `{ "allow": "email" }` for logins that are email addresses, as for a REST document. |
| `deleteAccounts` | `false` | Runs may send `delete_account`. Console label: Delete accounts through this service. |

The console sets `baseUrl`, the secret and `deleteAccounts`; set the other
keys with `PATCH /api/admin/targets/{id}`. **Test connection** checks the
protocol version, the container setting and, with `deleteAccounts` on, that
the service declares `delete_account`, before it asks the service to test
itself. A delete is sent only when `deleteAccounts` is on, *Delete accounts
after N days inactive* is set (it starts empty), and the service's `describe`
lists `delete_account` at the time of the delete.

### Connector certification, capabilities and rollout

Syntra writes to a target only what the exact adapter release running it was
certified to write, only what the target's configuration advertises, and only
while that release is not past its deprecation date. Code:
`packages/connectors/src/metadata.ts` (the catalog) and
`packages/core/src/provision/adapter-rollout.ts` (enforcement).

**The catalog.** Every connector type has one or more adapter releases, each
with a version, a channel (`stable` or `canary`), a support state, a
deprecation date, and a certification — `passed`, `partial`, `failed` or
`not-run` — naming the writes it covers: `create_container`,
`move_container`, `create_account`, `update_account`, `rename_account`,
`enable_account`, `disable_account`, `archive_account`, `delete_account`,
`grant_entitlement`, `revoke_entitlement`. A certification speaks only for its own version; a
`failed` or `not-run` one certifies nothing. Shipped releases, all 1.0.0 on
the stable channel:

| Type | Certification | Certified writes |
| --- | --- | --- |
| `activeDirectory` | passed | everything, including creating and moving OUs |
| `scim2` | passed | every account and entitlement write; no containers |
| `httpJson` | passed | every account and entitlement write, and `delete_account` where the document declares it; no containers |
| `entraId` | partial | every account and entitlement write; no containers |
| `remote` | passed | every account and entitlement write, and `delete_account` with `deleteAccounts` on; no containers. Certifies Syntra's side of the protocol; certify your service with `certifyConnectorService` |

**Enforcement.** Every action a run plans is checked twice — is the target's
release certified for this write, and does its configuration advertise it (for
`httpJson`, does the document describe it)? An action that fails either is
**refused**, not dropped: it stays in the plan with status `refused` and a
reason (*this target's configuration does not advertise the ability to grant
entitlements*), is never attempted, does not count towards the guard, and
leaves the run `partially_applied`. The run page shows a banner with the
reasons. The check is repeated at apply time. Refusal is per action, so one
uncertified capability never holds up a leaver's disable on the same target.

**Canary, pin and rollback.** Each target has a channel (`stable`, the default,
runs the newest stable release; `canary` the newest canary, falling back to
stable) and an optional exact pin. When a change moves the target to a
different release, the one it left becomes the **rollback point**, and a
rollback pins the target back to it on the stable channel at once, so the next
canary cannot undo it. Neither changes configuration, profile, rules or
accounts — only which certified code runs them. A run previewed under one
release refuses to apply under another (`409 adapter-version-changed`): preview
again.

**Deprecation.** A deprecated or not fully certified release raises a readiness
warning on the target's **Adapter release** panel, the setup checklist and
`GET /api/admin/targets/:id/readiness`. From its deprecation date (a UTC day)
it **writes nothing**: previews are blocked and applies refused with
`409 adapter-writes-blocked`, until the target moves to a supported release or
an administrator records a **deprecation override** — a reason and an expiry at
most 30 days away, bound to that exact release.

| Method and path (under `/api/admin`) | Purpose |
| --- | --- |
| `GET /targets/:id/adapter` | Selection, effective release and why, every release, per-capability certification and refusal, warnings, the override |
| `PUT /targets/:id/adapter` | `{ channel, version \| null, reason }` |
| `POST /targets/:id/adapter/rollback` | `{ reason }` |
| `POST /targets/:id/adapter/deprecation-override` | `{ reason, expiresAt }` |
| `POST /targets/:id/adapter/deprecation-override/clear` | `{ reason }` |

Reads need `provision.read`; changes need `provision.manage` and a reason of
at least ten characters, and are audited in the **Configuration changes**
webhook group (`provision.target.adapter.select`, `.rollback`,
`.deprecation_override.grant`, `.deprecation_override.clear`).

**Rolling out a new adapter release**: implement it beside the current one and
register it in `IMPLEMENTATIONS` (`packages/connectors/src/registry.ts`); run
the certification runner
(`packages/connectors/src/testing/target-connector-certification.ts`) and the
adapter's fixtures, and publish it on the `canary` channel naming only what
passed; move a few targets to canary, preview, and watch their runs; promote it
to `stable`, rolling back any target that misbehaves; then give the old release
a deprecation date.

## Suggested rules (role mining)

**Governance → Suggested rules** reads the newest complete snapshot and lists
access that many people with the same contract attributes already hold but no
rule grants. Each suggestion is a rule you could write; nothing is created
until you press **Create rule** and save it in the ordinary editor.

**Running it.** **Run analysis** queues one run (`govern.manage`). To run it
after every scheduled snapshot as well, tick **Run after every scheduled
snapshot**. A run needs a complete snapshot; without one it fails with
`No complete snapshot`. One run per tenant at a time.

**What it looks at.** People with an active contract in force today, grouped by:

| Group | Suggests |
|---|---|
| Department, job title, location, employer or cost centre (one, or a pair when **Also look at pairs of attributes** is on) | a business rule on the target that holds the entitlement, or a membership rule on a local group |
| Org unit, including the units below it | an application assignment to that org unit |

A pair is only listed when neither of its single attributes already qualifies
for the same access, and an org unit only when no unit above it does.
Employment type and org unit are not fields in the business-rule condition
grammar, so org units only produce application assignments.

**Thresholds** (Governance → Suggested rules → Thresholds):

| Setting | Default | Meaning |
|---|---|---|
| Smallest group | 10 | Groups with fewer people are skipped. 3 to 10,000. |
| Share that already holds it (%) | 80 | Holders in the group, divided by the group's size. 50 to 100. |
| Holders without a rule, at least | 5 | Holders whose access a rule does not already explain. |

Access that a rule already grants to everyone in the group is not suggested.
Holdings whose state is `unknown` in the snapshot do not count as held.

**Each suggestion shows** the condition; the entitlements, group or
application; how many people match; how many already hold each resource,
split by how they got it (rule, request, direct grant, source, unexplained);
and who would gain access. **Who would gain access** lists the people in the
group who lack it, read against today's contracts and the run's snapshot.

**Not offered.** A suggestion has no **Create rule** when:

- giving the access to the people who lack it would put someone on both
  sides of an enabled segregation-of-duties rule (the rule and the number of
  people are shown), or
- a resource is privileged: marked so with
  `POST /api/admin/govern/classifications`, or held as privileged in the
  snapshot.

Write such a rule by hand if it is still wanted.

**Dismiss** asks for a reason. The same condition and resource are left out
of later runs until the dismissal is restored under **Dismissed**.

**Permissions.** Reading needs tenant-wide `govern.read` (an org-unit-scoped
holder is refused). Running, thresholds, dismissing and restoring need
`govern.manage`. **Create rule** also needs the editor's own permission:
`provision.manage` for a business rule, `directory.write` for a group
membership rule, `access.manage` for an application assignment.

**Audit events.** `govern.role_mining.run_start`,
`govern.role_mining.settings_update`, `govern.role_mining.suggestion_open`,
`govern.role_mining.suggestion_dismiss` (with the reason) and
`govern.role_mining.dismissal_restore`. Saving the rule writes the editor's
usual event.

**Limits.** A run keeps the top 200 suggestions, ranked by holders without a
rule, then by share. It runs in one transaction with a 10-minute statement
timeout and is sized for 50,000 people.

## Access: signing in, second factors and policy

**Every sign-in, every elevation and every application launch goes through one
`authorize()`** in `packages/core/src/auth/authorize.ts`. Nothing issues a
session without a decision from it, which is what stops a policy bypass hiding
inside one code path.

**The authentication policy is an ordered list of rules; the first that matches
decides**, and when none does the tenant default applies. Rules match on target
application, group, contract attribute, source address and time window, and a
contract condition matches if any of the person's currently active contracts
satisfies it — a nurse who also trains one day a week is matched by a rule
about either job.

**Second factors are TOTP and WebAuthn, with single-use recovery codes as the
fallback.** A user enrols their own at `/security`. An administrator can clear
somebody's factor when they lose a phone, over
`DELETE /api/admin/users/:id/factors/:type`, and the account detail page has a
button for each enrolled factor that calls it
(`apps/web/src/pages/admin/AccountDetailPage.tsx`).

**Wrong second factors are counted.** One sign-in accepts five wrong codes,
then answers *Sign-in stopped* and must be started again. Ten wrong factors in
a row for one user, across sign-ins, lock factor verification for 15 minutes;
each further ten doubles the lock, up to 24 hours (`auth.factor_lockout`). A
correct password does not lift it. A correct factor resets the count, and
**Unlock** on the account lifts it at once. This is always on, unlike the
password lockout.

**A policy that requires a factor the user does not hold offers enrolment
rather than refusing.** The password has already been accepted at that point;
the token they receive buys exactly one thing — enrolling a factor of the
required kind — and no session is issued until it succeeds. Without this, the
first tenant-wide `require_mfa` rule would lock out everyone who had not
already enrolled, and MFA would be a feature nobody could switch on. The trade
is that whoever holds a password can enrol their own factor, so every such
enrolment is audited with `underForcedEnrolment: true`. A tenant that issues
factors by hand sets `Tenant.selfEnrolmentEnabled` to false, and then a missing
factor really is a refusal.

**Before a policy rule is saved, the console reports how many users it matches**
and how many of them would be asked to enrol — the same courtesy Directory
Sync's deactivation threshold provides, for the same shape of mistake. Above
25,000 active users it answers from counts instead of walking the directory,
and names the conditions it could not apply.

**Whenever a second factor is added to an account, its owner is mailed.** Not
only under forced enrolment: a factor added with a stolen password is the worse
case precisely because it survives the password reset that would otherwise fix
things, and the owner is the only person who can tell a legitimate enrolment
from an attacker's.

**Security keys need `Tenant.primaryDomain` set.** WebAuthn pins the relying
party server-side; Syntra derives it from the tenant's own domain and refuses a
request that arrives on any other host. Taking it from the `Host` header
instead would let anyone who proxies Syntra under their own name choose what
their assertion is checked against, which is the entire property a security key
exists to provide. A tenant with no primary domain gets a message saying so,
and authenticator apps still work.

**Self-service password reset answers identically whether or not the account
exists.** A user with a second factor must present it, completion revokes every
session and refresh token — including the OpenID Connect refresh tokens and
grants relying parties hold, which is where the ones that actually exist live —
and an account whose password lives upstream is told by mail where to go
instead. Deactivating a user and a sync-driven leaver revoke the same set.

**`Tenant.adminMfaRequired` makes a second factor mandatory for reaching the
administration console.** It is off by default so an existing tenant's owner is
not locked out by the migration; turn it on from **Administration → Tenant
settings**, which is also where self-enrolment is switched off for an
organization that issues factors by hand. It is a floor the elevation endpoint
imposes on top of the policy, so it can only strengthen the outcome — a rule
that denies is still a denial. Requiring a factor *and* turning self-enrolment
off refuses every administrator who does not already hold one, so the screen
refuses to save that pair until the administrator making the change holds a
factor themselves.

### Refusing breached passwords

**Settings → Sign-in → Passwords → Check new passwords against leaked
passwords** refuses a new password that appears in the
[Have I Been Pwned](https://haveibeenpwned.com/Passwords) list of passwords
found in breaches. It is off by default, and set per tenant.

| Setting | Values | Default |
|---|---|---|
| Check new passwords against leaked passwords (`breachedPasswordCheck`) | `off`, `online`, `offline` | `off` |
| When the list cannot be reached (`breachedPasswordUnavailable`) | `allow`: accept the password and record it. `refuse`: refuse the password | `allow` |
| Also check at sign-in and require a change when leaked (`breachedPasswordSignInCheck`) | on, off | off |

The check runs wherever a person types a new password: the portal's password
change, a forgot-password reset, a password setup link (including the one in
the welcome email), renewal of an expired password at sign-in, and an
administrator's **Set password**. It does not run for first-run setup, `BOOTSTRAP_ADMIN_PASSWORD`, the seed, generated
initial passwords, break-glass credentials or LDAP app passwords.

A refused password gets `This password is in a list of leaked passwords. Choose
a different one.` in the portal, the console and the API (`weak-password`, with
`errors[].message` = `breached`), and an `auth.password_refused_breached` audit
event naming the account and how the password was being set.

**Online** asks `https://api.pwnedpasswords.com/range/<prefix>`. Only the first
five hexadecimal characters of the password's SHA-1 are sent (k-anonymity),
with the `Add-Padding` header so every answer is the same size. The request
goes through the outbound guard with a 3-second idle timeout and a 5-second
deadline. The server needs outbound HTTPS to `api.pwnedpasswords.com`. In
[demo mode](operate.md#demo-mode) the request is refused, so the list counts as
unreachable.

**Offline** reads a file on the server, for an install with no internet
access. Syntra never loads the file into memory: it does a binary search, about
35 small reads per password.

1. On a machine with internet access and the .NET SDK, download the SHA-1 list
   as one file ordered by hash, with the
   [official downloader](https://github.com/HaveIBeenPwned/PwnedPasswordsDownloader):

   ```sh
   dotnet tool install --global haveibeenpwned-downloader
   haveibeenpwned-downloader pwnedpasswords
   ```

   This writes `pwnedpasswords.txt`, tens of gigabytes, one
   `<40 hex characters>:<count>` line per password, sorted by hash. Do not pass
   `-n` (NTLM hashes) or `-s false` (one file per range): Syntra reads the
   single SHA-1 file only.
2. Copy the file to the server, readable by the user Syntra runs as.
3. Set `BREACHED_PASSWORDS_FILE` to its path and restart Syntra.
4. Choose **Offline list on this server** and save. The console refuses the
   choice with `No offline list is installed` while the variable is unset.

To update the list, download it again and replace the file. Write the new file
beside the old one and rename it into place; no restart is needed.

**When the list cannot be reached** (network down, timeout, an error from the
service, demo mode, the file missing or not in the expected format): with
`allow`, the password is accepted and `auth.password_breach_check_unavailable`
is recorded with the cause. With `refuse`, the person is told `The password
could not be checked against leaked passwords. Try again later.` and no
password can be set until the list is reachable again. Sign-in is never
refused or delayed by this setting, but a person who must choose a new password
at sign-in (expired, or flagged by the sign-in check below) cannot finish
signing in until the list is reachable.

**The sign-in check** runs after a successful password sign-in, in the
background. A leaked password sets the same must-change flag an administrator's
**Set password** sets, so the person chooses a new password at their next
sign-in; `auth.password_breached_at_sign_in` records it. Service accounts,
accounts whose password is held upstream or written back to a directory, and
LDAP binds are not checked. If the list cannot be reached, the sign-in check is
skipped and a `breached-password check failed` line is logged.

Syntra never logs or stores the password, its SHA-1 or the five-character
prefix, and the audit events carry none of them. The three events are in the
**Credentials** webhook group.

Switching the check off, switching the sign-in check off, or changing `refuse`
to `allow` counts as relaxing the authentication policy for
[separation of duties](#separation-of-duties-for-privileged-changes).

Both lists are tested against stand-ins: the online check against a fake range
API, the offline check against generated files in the published format.
**Untested** against the live service and the full download.

### Session lifetimes

**Each tenant sets its own idle and absolute session lifetimes**, per scope,
under **Settings → Sign-in → Sessions** (`PUT /api/admin/tenant`,
`tenant.manage`, audited as `tenant.settings_updated` with the resulting
values). The defaults are the values that used to be hardcoded, so a tenant
that never opens the form behaves exactly as before.

| Setting | Default | Allowed |
| --- | --- | --- |
| `portalSessionIdleMinutes` | 60 | 5 – 1,440 (24 hours) |
| `portalSessionAbsoluteMinutes` | 720 (12 hours) | 60 – 43,200 (30 days) |
| `adminSessionIdleMinutes` | 15 | 5 – 60 |
| `adminSessionAbsoluteMinutes` | 120 (2 hours) | 15 – 720 (12 hours) |

The idle clock moves only for requests a person makes. The console's
own checks do not count: the once-a-minute banners and work badge, and the
pages that follow a running backup, update, restore, export, sync,
provisioning or import run. A console left open in a tab still signs out after
its idle timeout. These checks also stop while the tab is hidden. Activity is
recorded at most once a minute.

Two relations hold as well: an idle timeout may not exceed the absolute
lifetime of its scope, and a console session may not outlive a portal one. The
bounds are the platform's, not the tenant's — an elevation is meant to be a
fresh authentication, so it cannot be made to survive overnight, and a portal
credential older than a month is one nobody remembers issuing. They are
enforced by the request schema (`SESSION_POLICY_BOUNDS` in
`packages/contracts/src/tenant.ts`) and again by database CHECK constraints.

**Lifetimes are evaluated against the current policy on every request, not
only at sign-in.** Shortening one ends every session already past the new
limit at its next request, which is what an administrator tightening the
policy after an incident needs. Lengthening one does not extend a session
already issued — its cookie was written with the old expiry — so the new
value applies to sessions established afterwards. The session inventory on an
account shows the expiry that will actually apply.

### Revoking every session

**Settings → Sessions ends sessions across the whole tenant at once**
(`POST /api/admin/sessions/revoke`): every session, or only console sessions,
optionally sparing the session making the request. It needs `tenant.manage`, a
reason of at least ten characters, and **step-up**: the caller's console
session must have been established in the last ten minutes. Elevation re-runs
the password and every factor the tenant demands, so a fresh elevation is a
fresh strong authentication; a console left open after lunch cannot sign the
organization out. A refusal answers `step-up-required` and the screen offers to
elevate again. Bearer tokens are refused outright.

Every affected person goes through the same revocation as a single-user
revoke: their sessions, refresh tokens and OIDC grants end together and every
relying party with a back-channel logout URI is told. For "every session", that
includes people who hold only a refresh token or grant, since those outlive the
session that minted them. Each person gets a `session.revoked` event with
trigger `mass_revoke`; the run gets one `session.mass_revoked` event carrying
the scope, reason and counts. The work is done in batches, one transaction per
batch — a partial failure is recorded as `session.mass_revoked` with outcome
`failure` and the counts that committed, and pressing the button again
finishes the job.

### Phishing-resistant console access

**`Tenant.adminWebauthnRequired` requires a security key (WebAuthn) for the
console.** An authenticator-app code, an emailed code or a recovery code can be
relayed through a convincing fake sign-in page; a WebAuthn assertion is bound to
the origin the browser is really on, so a relayed one fails. With the setting
on:

- `authorize()` demands WebAuthn for every administrative-scope decision,
  whatever the policy rules or the admin-MFA floor say. It only strengthens: a
  rule that denies still denies. It is enforced inside the chokepoint, so no
  caller can forget to ask for it.
- **No enrolment is offered during elevation.** Forced enrolment would let
  whoever relayed the password register their own key. An administrator
  without a key is refused (`security-key-required`) and registers one from the
  Security page of their portal session, which is its own audited, mailed act.
- **Existing console sessions a key did not establish stop working** at their
  next request.
- The portal is unaffected, and so are API tokens — a machine presents no
  factor at all, and tokens are issued from a console session, which under this
  setting a key established.

**Lockout prevention.** Turning it on is refused unless the administrator doing
it holds a registered security key *and* is using a console session that key
established — proving, in the same request, that the rule can be satisfied on
this domain. It is also refused with no primary domain, and while it is on the
primary domain cannot be cleared or moved (moving it invalidates every key,
including every administrator's). It can always be turned off. Both changes are
audited as `tenant.admin_webauthn_required` / `tenant.admin_webauthn_relaxed`,
alongside `tenant.settings_updated`.

**Break-glass.** If every administrator loses their key, the sanctioned way
back in is a designated emergency account and its sealed recovery credential —
see [Break-glass (emergency access)](#break-glass-emergency-access) below. It is
the one path past this requirement, and it is announced, delayed, time-bound and
reviewed. Keep at least two administrators with registered keys *and* one
designated emergency account, so that neither the break-glass path nor the
operator fallback below is routinely needed.

If no emergency account was designated beforehand, recovery is an operator
action against the database, done under change control and followed by a
review of the audit log:

```sql
-- Turn the requirement off for one tenant. The next elevation falls back to the
-- tenant's ordinary policy and admin-MFA floor.
UPDATE "Tenant" SET "adminWebauthnRequired" = false WHERE slug = '<tenant-slug>';
```

### Separation of duties for privileged changes

**A tenant can hold classes of privileged administrative change for a second
administrator** (Settings → Change control, `PUT /api/admin/change-control/policy`,
`tenant.manage`). A held change is not applied: it is stored as a *change
request*, and a different administrator applies it. This is about
*administration* — one administrator should not be able to request, approve,
execute and close the same privileged change. Govern's SoD rules are a
different control, about *business access* two entitlements one person should
not hold together.

Classes implemented end to end:

| Class | What is held | Approver needs |
| --- | --- | --- |
| **Privileged role grants** (`role_grant`) | Assigning a role that carries a privileged permission (`rbac.manage`, `tenant.manage`, `token.manage`, `policy.manage`, `secrets.write`, `deployment.manage`, `access.manage`), and adding a privileged permission to an existing role — otherwise assigning a harmless role and then widening it would walk round the hold | `rbac.manage` |
| **Admin-scoped API tokens** (`admin_token`) | Minting a token whose scopes include a privileged permission, or whose empty scope list means "the account's full authority" on an account that holds one | `token.manage` |
| **Authentication policy relaxation** (`auth_policy`) | A `PUT /api/admin/tenant` that *weakens* any sign-in setting: admin MFA or the console security key switched off, emailed codes switched on, a shorter minimum password or shallower history, lockout switched off / a higher threshold / a shorter window or lock, password expiry off or longer, any session lifetime longer. Tightening is never held | `tenant.manage` |
| **Webhook endpoints** (`webhook_endpoint`) | Creating an endpoint, or changing where one sends, what it receives, or whether it is enabled | `tenant.manage` |
| **SSO and federation configuration** (`federation_config`) | Creating an application with SAML or OpenID Connect sign-in (`POST /api/admin/applications/setup`), an application's SAML settings, typed or imported from metadata, and its OpenID Connect settings; creating or changing an upstream identity provider, and replacing its group mappings. A new or rotated OpenID Connect client secret is shown to the approver, once. An upstream client secret sent with a held change is sealed in the vault until the request is decided, never stored on the request, and deleted when the request is applied, rejected, withdrawn, expired or stale. Claim mappings, bookmarks and deleting a provider are not held | `access.manage` |
| **Target system credentials** (`target_credentials`) | A `PATCH /api/admin/targets/{id}` that carries `bindPassword` (a new credential), `config` or `type` (where the credential is sent), with every other field in the same request; and making a staged rotation for a target live (`POST /api/admin/credentials/rotations/{id}/cutover`). The update is checked first, so the requester gets the refusal the direct save would give. A new credential is sealed in the vault, never stored on the request, and deleted when the request closes. On approval the credential is tried against the target and the result recorded as a readiness check. Not held: creating a target, staging, testing, completing, rolling back or cancelling a rotation | `provision.manage` |
| **Directory source and HR source credentials** (`source_credentials`) | A `PATCH /api/admin/sources/{id}` that carries `bindPassword` or `config`, a `PATCH /api/admin/person-sources/{id}` that carries `credential` or `config`, with every other field in the same request; and making a staged rotation for either live (`POST /api/admin/credentials/rotations/{id}/cutover`). Checked, sealed and deleted as for a target. Not held: creating a source, accepting an SFTP host key for the first time, and the other rotation steps | `sync.manage` |

Another class adopts the same mechanism by adding a class and a handler
(`packages/core/src/privileged/change-control.ts`).

**The rules**, the same idioms as tenant deletion and the tenant write stop:

- **The requester never decides.** They may *withdraw* a pending request,
  which applies nothing; they cannot approve, reject or apply it. The database
  refuses a decider who is the requester (`PrivilegedChangeRequest_four_eyes`).
- **Approval needs step-up**: a console session elevated in the last ten
  minutes (`STEP_UP_MAX_AGE_MS`), recorded as evidence and checked again by a
  database constraint.
- **Approval is execution.** The stored change is applied in the approver's
  transaction, by the same code the direct route runs, under the approver's
  authority (the tenant-settings lockout guards are judged against the
  approver). There is no approved-but-unapplied state for a third party to run
  later. For a token or a new webhook endpoint the secret is returned to the
  **approver**, once, and stored nowhere — hand it over through your usual
  secure channel.
- **Revision-bound.** The request stores a SHA-256 over the current state of
  what it changes (the role and the grantee's holdings; the token's account and
  its roles; the endpoint; the tenant settings; the policy itself). If that has
  moved since, approval is refused as `stale` and the request is invalidated.
- **Expiry.** A request not decided within 72 hours expires; a minute sweep
  closes it with an audit event.
- **Switching a class off is itself held**, so the first move of a lone
  administrator cannot be to turn the control off. Switching one on applies at
  once.
- **Machine tokens** cannot reach the change-control routes at all; a token
  whose own call is held creates a request like anyone else.

**How a requester supplies the reason.** A held route answers the first
attempt `409 change-approval-required` (carrying `changeClass` and `summary`)
and writes nothing. The same request sent again with a reason of at least ten
characters in the `X-Syntra-Change-Reason` header (URI-encoded) answers `202`
with `{ status: "pending_approval", changeRequestId, links: { self }, changeRequest }`
and a `Location` header naming the change request. The console does this for
every form: it asks for the reason in a dialog and resends. The requester
follows the request at `GET /api/admin/change-requests/{id}` and lists its own
(the last 100, optionally `?status=`) at `GET /api/admin/change-requests`; both
take a token. The [`syntra` CLI](cli.md#held-changes) does this with `--reason`
and `--wait`.

Every step is audited and is a security event in the **Privileged access**
webhook group: `change_request.created`, `.approved`, `.rejected`,
`.withdrawn`, `.expired`, `.approve_refused`, and
`change_control.policy_updated`. The applied change also writes its own usual
event (`rbac.role_assigned`, `api_token.issued`, …) carrying the
`changeRequestId` that authorised it.

### Break-glass (emergency access)

With the console security-key requirement on, losing every administrator's
key means nobody can reach the console — by design, because any path that
skips the key is the path an attacker uses. Break-glass is that path made
deliberate: narrow, slow, loud, time-bound and reviewed (Settings → Break-glass;
`packages/core/src/privileged/break-glass.ts`).

**Designation.** A `tenant.manage` administrator designates an emergency
account (never their own; only an account with a password Syntra holds, since
an upstream provider may be what is down), from a session stepped up in the
last ten minutes. Designation returns a **sealed recovery credential** once —
256 random bits, stored only as a SHA-256 digest. Print it, seal it and keep it
offline, ideally split between two custodians; it can be rotated (the old one
stops at once) and the designation removed, both refused while an activation
is open. Give the account whatever role it will need in an emergency
(normally an owner role) in advance.

**Outside an activation the account is inert.** `authorize()` refuses it an
administrative session outright (`auth.break_glass_refused`), whatever roles
it holds, and refuses any machine token acting as it at all times.

**Activation.**

1. Somebody holding the credential requests activation without a session at
   `/break-glass` in the web app (`POST /api/auth/break-glass/activate`: login,
   credential, a reason of at least 20 characters, 15–240 minutes). Every way
   of not being an emergency account — unknown login, undesignated account,
   wrong credential — is one `invalid-credentials` answer, rate limited like the
   password endpoints; the audit log records which.
2. **Immediately**, every active `tenant.manage` holder is emailed
   (`break-glass-requested`: account, reason, source address, when it takes
   effect) and `break_glass.activation_requested` goes to every endpoint
   subscribed to the Privileged access group.
3. It takes effect after the tenant's **activation delay** (15 minutes to
   24 hours, default 60; `PUT /api/admin/break-glass/settings`, stepped up).
   During the delay **any administrator can cancel it**. A *different*
   administrator with a working console may instead **approve it early**
   (four-eyes, stepped up) — the fast path when only some keys are lost.
   Either way `break_glass.activated` is recorded and holders are emailed
   (`break-glass-activated`).
4. The account then signs in and elevates **through `authorize()` as usual** —
   password, policy rules and the admin-MFA floor all still apply. The only
   thing lifted is the security-key requirement, for that account alone. The
   session records the activation and is live only while it is.
5. It **ends automatically** at its expiry (`break_glass.expired`), or earlier
   when any administrator — or the account itself — ends it
   (`break_glass.ended`). Its sessions stop at their next request.
6. A **post-event review** is then owed. Only a different administrator can
   complete it, stepped up, with written findings of at least 20 characters;
   the event records how many audited actions the account took in the window
   (`break_glass.reviewed`). The database refuses the emergency account as its
   own approver or reviewer.

Every console page shows a **banner** to every administrator while an
activation is pending or active and while a review is outstanding.

**Threat model.**

| Attacker holds | What they get |
| --- | --- |
| The account's password only | Nothing: no activation, no console |
| The sealed credential only | An activation request that every `tenant.manage` holder and every Privileged access webhook hears about at once, that waits out the delay and can be cancelled by anyone, and that still needs the password (and whatever the policy demands) to use |
| Both | At worst a console session everybody was told about when it was asked for, that could have been cancelled for the whole delay, that ends on its own within four hours, and that somebody else must review |
| An insider administrator | Cannot designate themselves, approve their own activation or review their own use (database constraints); every designation, rotation and delay change is a security event |

What it does *not* defend against: an attacker who holds the credential and
password **and** suppresses every notification channel (mail and webhook
receivers) for the whole delay. Choose the delay against how quickly your
administrators and on-call receivers would notice, and keep the credential
where stealing it is itself noticed. If *no* administrator can reach the
console and nobody objects, the delay path is designed to succeed — that is
the recovery it exists for.

### Signing in to applications

Syntra is a SAML 2.0 identity provider and an OpenID Connect provider, and it
can delegate authentication upstream to a SAML identity provider or an OIDC
one. Every one of those paths — a service provider's `AuthnRequest`, a relying
party's authorization request, and a login that came back from an upstream
provider — reaches the same `authorize()` call in `packages/core` that a local
sign-in does, and none of them issues an assertion or a token without an
`allow` from it. Policy, second factors and the audit trail apply the same way
whichever door somebody came in by.

**An application in the catalog is a bookmark, a SAML service provider or an
OIDC relying party.** A bookmark carries a launch URL. How a SAML application
is launched depends on its **Allow sign-in started from Syntra** setting
(`allowIdpInitiated`):

- **On:** the launch address is *derived* from the tenant's own protocol
  identity and never stored — the portal sends the browser to
  `/saml/start/:id`, which re-enters `authorize()` on its own rather than
  inheriting the launch's decision.
- **Off (the default, and what the catalog creates):** `/saml/start` would
  refuse the unsolicited sign-in with `409 saml-idp-initiated-disabled`, so
  the tile instead opens the application's own **launch address** and the
  application starts *SP-initiated* sign-in, sending an `AuthnRequest` back to
  `/saml/sso`. The launch address must therefore be the application's **SSO
  start page** — Snipe-IT's is `https://<host>/login/saml` — not a home page
  with a password form. With none recorded the launch answers
  `409 not-launchable`, telling the administrator to set the launch address or
  allow sign-in started from Syntra, and the refusal is audited as a failed
  `application.launch` with `reason: no-launch-address`. The SAML panel on the application's page
  shows and edits the launch address beside that switch and warns when it is
  empty. The `application.launch` audit event records which way it went
  (`samlFlow: sp-initiated | idp-initiated`).

An OIDC application is launched by sending the browser to the relying party's
own start address, because OpenID Connect has no identity-provider-initiated
flow: only the relying party knows its own `state`, `nonce` and PKCE verifier.

**Assigning an application to an org unit reaches the people in it, and
everybody in the units below.** A login's unit for access is its own
`User.orgUnitId` when that is set, and otherwise the unit of the **person it
is linked to** — the same `Person.orgUnitId` that decides where Provision
places their account. Most installs place people and never set a unit on the
login, and before this fallback an application assigned to a unit reached
nobody. A login's own unit still wins, so a contractor's login can be kept in
*Contractors* while their person sits in the team they work for. A login with
no person (a service account) inherits nothing, and neither does one whose
person is deactivated. The account list and the account page show the unit
access resolves through, as *IT (from the linked person)* when it is
inherited. The same rule feeds the Govern access paths, Automate's
`user.orgUnit` audience field and org-unit-scoped review campaigns (which,
unlike access, keep an inactive person's unit so a leaver's holdings are
still reviewed).

**Nothing derives an issuer, an entity ID, an audience or a redirect target
from the `Host` header.** A tenant is resolved from that header, so
`acme.attacker.example` resolves the tenant `acme`; an identifier built from it
would let an attacker choose the value a relying party checks against, which is
the whole content of an identifier. They come from the tenant's own
`primaryDomain` and from `PUBLIC_URL`, and `assertProtocolHost` refuses a
protocol request that did not arrive on the host those identifiers name.

**Requiring signed `AuthnRequest`s is the default for a newly registered
service provider**, and the API will not leave it on with no certificate to
check against. An unsigned authentication request is something anyone can
send: hand a signed-in user a link carrying one and Syntra would mint an
assertion for them and post it to the service provider's real endpoint.
Turning it off is a posture an administrator may choose per application, and
it has to be chosen — importing metadata that publishes no signing
certificate is refused rather than quietly writing the weaker setting.

**Metadata import takes the single logout endpoint in the binding the service
provider publishes.** The first `SingleLogoutService` in a binding Syntra can
answer in (HTTP-Redirect or HTTP-POST) is stored with its binding, and the
LogoutResponse goes back in that binding — Snipe-IT, for one, serves
`/saml/sls` as HTTP-Redirect only and ignores a POST. A SOAP
`SingleLogoutService` is stored as the SOAP single logout URL, used to send
logouts from the delivery queue ([SAML single logout](#saml-single-logout)).
Catalog entries carry the binding too.

**Redirect URIs and assertion consumer service URLs are matched byte for
byte.** There is no wildcard, no prefix and no normalization anywhere in the
comparison, and the registration form refuses a URL that is not a plain
http(s) address — no fragment, no embedded credentials, and nothing in the
host that is not a host. A pattern like `https://*.example.test/cb` is
refused at the form rather than accepted and then silently never matched.

**An in-flight sign-in is bound to the browser that started it.** Both halves
of the protocol surface park a single-use row while somebody authenticates —
`SamlAuthnRequest` while a service provider's user signs in here,
`FederationRequest` while a user of ours signs in at an upstream — and both
hand the browser an opaque identifier to come back with. Bound to nothing, that
identifier is a bearer credential: whoever can make Syntra park a row can take
the identifier out of their own redirect and give it to somebody else. On the
identity-provider side that mints an assertion for the victim; on the consuming
side the *victim* is signed in **as the attacker**, and every check on the
upstream's answer passes, because it genuinely is the attacker's answer to the
attacker's own request. A nonce in a cookie of its own — `syntra_saml_bind` and
`syntra_federation_bind`, scoped to their own paths — is set when the row is
parked, and only its SHA-256 is stored, so a row is not a credential even to
something that can read the table. A callback that does not present the nonce
is refused exactly as an expired one is, and it does not spend the row.

**Rolling a SAML signing key is an operator's decision**, and there is no
console button for it: `rotateKey(tenantId, provider, 'saml')` is the call,
and the tenant's metadata must be re-published to the service providers
afterwards. SAML keys are minted with a three-year lifetime and are not
rotated automatically, unlike OIDC signing keys, which rotate monthly on the
job scheduler with the outgoing key published beside the incoming one for a
week. A service provider typically has the identity provider's certificate
pasted into its own configuration rather than re-reading metadata, so an
automatic SAML rotation would silently break every integration that pinned
it, one week later.

**The console has screens for protocol configuration, claims, upstream
identity providers and sign-in routing.** `ApplicationSso.tsx` covers SAML and
OIDC configuration and metadata import, against
`/api/admin/applications/:id/saml` and `/applications/:id/oidc`;
`ApplicationClaims.tsx` covers claim mappings, against
`/applications/:id/claims`. Routing (`federate`) rules are under
**Access → Identity providers**, see
[Sign-in routing rules](#sign-in-routing-rules). The policy screen writes
tenant-wide rules and does not offer the application scope.

#### Upstream identity providers

**Access → Identity providers** lists the upstream SAML and OIDC providers of
the tenant (`access.read`) and adds, changes, tests and deletes them
(`access.manage`), against `/api/admin/upstreams`. A provider's page has:

- **Provider**: name, slug (set once, at creation), protocol, **Enabled for
  sign-in**, the OIDC issuer URL, client ID, client secret and scopes, or the
  SAML entity ID, sign-in and sign-out URLs, binding, signing certificates and
  **Require signed assertions**, then the attribute names and the account
  settings below. The client secret is write-only: the box is always empty,
  says when one is stored, and leaving it empty keeps it. Saving replaces the
  whole record (`POST /api/admin/upstreams`, keyed on the slug).
- **At the provider**: the addresses to register there, derived from the
  tenant's protocol identity: the OIDC redirect URI
  (`<base>/federation/oidc/callback`), or the SAML entity ID, ACS URL and
  metadata URL (`<base>/federation/saml/metadata?upstream=<slug>`).
- **Test** (`POST /api/admin/upstreams/:id/test`): for OIDC, reads the
  discovery document through the outbound guard (refused in demo mode;
  private addresses only with `OUTBOUND_ALLOW_PRIVATE`) and checks the endpoints, the signing keys,
  the token signing algorithms (HS256 alone fails) and whether a client secret
  is stored. For SAML, reads the certificates on file and their expiry;
  nothing is fetched. It tests the saved settings and signs nobody in.
  Audited as `access.upstream_tested`.
- **Group mapping**, below.
- **Delete**, typed confirmation. Removes the provider, its account links, its
  group mappings, the memberships they gave and its client secret; the
  accounts stay, and one whose password lived at the provider needs a
  password or another provider to sign in again. Refused
  (`409 upstream-in-use`) while a sign-in rule sends sign-ins to it, and
  (`409 upstream-counts-changed`) when the number of linked accounts or
  memberships has moved since the page was read.

#### Sign-in routing rules

A routing rule sends a sign-in to an upstream identity provider. **Access →
Identity providers → Sign-in routing** lists the rules in order
(`policy.read`) and adds, edits, enables, disables, moves and removes them
(`policy.manage`). To add one:

1. Add the identity provider and test it.
2. **Add rule**. Give it a **Name** and choose the **Identity provider**.
3. Set the conditions. **Login domains**: the part of the login after the
   last `@`, matched whole (`contoso.com` does not match
   `jo@mail.contoso.com`). **Source addresses**: addresses or CIDR ranges.
   **Applications**: the rule matches only a sign-in that was started for
   one of the ticked applications (the list needs `access.read`). **Days**,
   **From**, **Until** and **Timezone**: the days and the hours the rule
   matches in; an empty timezone is UTC, and **From** and **Until** go
   together. A rule with no condition matches every sign-in.
4. **Save rule**.

The first enabled rule that matches decides. A sign-in no rule matches stays
on Syntra's sign-in page. **Move up** and **Move down** change the order
among the routing rules; the order of the authentication policy's other rules
is kept. A rule that points at a disabled provider refuses the sign-ins it
matches (`409 federation-misconfigured`).

A routing rule is a policy rule with `outcome: "federate"`
(`/api/admin/policy/rules`, `upstreamIdpId`, `loginDomains`, `ipRanges`,
`applicationIds`, `daysOfWeek`, `startMinute`, `endMinute`, `timezone`).
Group, contract and factor conditions are refused on a routing rule.

**How an upstream sign-in finds its account.** The subject (`sub`, or the
SAML NameID) is the identity; the email and login are attributes. In order:

1. A link (`UpstreamLink`) from this provider's subject: that account.
2. No link, and an account has exactly the login the provider asserted:
   linked only when **Link an existing account with the same login**
   (`allowLoginAdoption`) is on, never for an account with a password or a
   role, and never for an account this provider already linked to another
   subject. Off by default.
3. No link and no such account: created only when **Create an account at
   first sign-in** (`createUsers`, just-in-time accounts) is on. Off by
   default. Even then the account is created only when the provider sent an
   email address that is in a **verified** email domain of the tenant
   (**Settings → Domains**) or a subdomain of one, did not mark it
   `email_verified: false`, the login (when it contains `@`) is in a verified
   domain too, and no account (active or not), no person
   (`businessEmail`) and no login differing only in letter case already has
   it. Otherwise the sign-in is refused with `403 federation-no-account`, and
   `federation.provision_refused` records the reason: `jit_email_missing`,
   `jit_email_unverified`, `jit_domain_not_verified` (with `emailDomain`) or
   `jit_identity_in_use`. The page in front of the person names an unverified
   domain; an address somebody already has reads the same as no account at
   all.

A provider registered while `createUsers` defaulted to on keeps that value,
and creates accounts only in verified domains.

An account created at first sign-in has its password at the provider, so it
gets no [welcome email](#a-new-syntra-login) (`not_local`).

None of this grants a session. The account then goes through `authorize()`
like every other sign-in, and a deactivated account is refused there.

**Group mapping.** A group the provider asserts grants nothing by its name.
On the provider's page an administrator maps a value of the **Groups
attribute** (a group name or id, compared whole and case-sensitively) to a
Syntra group (`PUT /api/admin/upstreams/:id/group-mappings`, the whole set).
At each sign-in through that provider, before `authorize()`:

- the person is added to each mapped group the provider asserts, as a
  membership marked as given by that provider (`origin: upstream`);
- a membership that provider gave is removed when it no longer asserts any
  value mapped to that group, including when it sends no groups at all;
- every other membership is left alone: one an administrator added, one a
  group rule added, one another provider gave. A person already in the group
  stays in it on those terms.

A deactivated group, and a deactivated account, gain nothing from a sign-in;
withdrawals still apply. A group synced from a directory source cannot be
mapped (`409 group-source-owned`). Removing a mapping removes the memberships
it gave at once, unless the group is still mapped under another value. On the
group's page such a member shows **Identity provider: <name>** and cannot be
removed by hand (`409 upstream-member`); adding them by hand makes the
membership direct, and the provider no longer removes it. Every change is
audited: `access.upstream_group_mappings_changed` on the provider,
`federation.group_member_added` and `federation.group_member_removed` per
person and group at sign-in, and `federation.group_members_removed` per group
when a mapping or the provider goes.

**A mapping is a grant.** A provider that can be made to assert a mapped
value gives that group, and whatever the group reaches, to whoever it signs
in. Map only groups the provider's own administrators control.

**An address from an upstream is checked before it is written.** The address
of an account an upstream creates (`createUsers`), and an address
`refreshOnLogin` would write over the stored one, must pass all of these:

- one plain address (`jane@contoso.com`, not two, not `Jane <jane@contoso.com>`);
- not sent with `email_verified: false` (OIDC, when `emailAttribute` is `email`);
- in a verified [email domain](#email-domains) of the tenant, or a subdomain of one;
- not already held by another account, of any status and from any source, as
  its email or its login, nor by a person as their business email, compared
  without regard to letter case.

A login that contains `@` must be in a verified domain too, and no other
account may have it in any letter case.

When an account would be created, the sign-in is refused and
`federation.provision_refused` records the reason (`jit_email_missing`,
`jit_email_unverified`, `jit_domain_not_verified`, `jit_identity_in_use`).
When a refreshed address fails, the sign-in goes on with the stored address
and `federation.email_refresh_refused` records the reason
(`email_not_plain`, `email_unverified`, `no_verified_domains`,
`email_domain_not_verified`, `email_in_use`). A tenant with no verified domain
accepts no new address from an upstream. The display name is still refreshed;
the login never is, and neither is the email of an account linked to a person,
which carries the person's business email.

**An `id_token` signed with HS256 from an upstream is refused, and the reason
is only in the log.** `openid-client` does not verify an `id_token`'s
signature by default; Syntra turns that on, which means the signature must
verify against a key the provider publishes in its JWKS. A symmetric
algorithm publishes no key, so a provider configured for HS256 fails the
exchange with `federation.exchange_refused` and a message in the server log
— the administrator sees a failed sign-in and nothing pointing at the
algorithm.

**One grant is an exemption, deliberately.** The OAuth 2.0 *client
credentials* grant issues an access token with no `authorize()` decision
behind it, because there is no person for a decision to be about: it
authenticates a client, and a policy that matches on group membership,
contract attributes and enrolled factors has nothing to say about one. The
alternative would be to invent a service-account user — a user-shaped
principal no policy meaningfully governs, appearing in the directory,
resolvable by assignment, and counted in other subsystems' guard
denominators — which is worse than naming the exemption and bounding it. It
is bounded by four things:

- It is **off unless an administrator turns it on for that client**
  (`OidcClient.clientCredentialsEnabled`, its own field, default false). The
  API refuses `client_credentials` as a grant type outright, so that flag is
  the only way it can be on.
- Every issuance is audited as **`oidc.client_credentials_authorized`**, so
  "what was issued without a policy decision" is one query. The event is
  written only after the client has authenticated, so it cannot be filled with
  issuances that never happened by a caller who cannot issue anything.
- The client **must authenticate with a secret**. RFC 6749 section 4.4 asks for
  a confidential client, this exemption's whole justification is that the
  client secret is the control standing in for a policy decision, and a client
  registered with `token_endpoint_auth_method: none` has neither. Refused at
  registration and again at the token endpoint.
- The token is **scope-separated**: it may not carry `openid`, `profile`,
  `email` or `offline_access`, and UserInfo refuses it. Registration refuses
  those scopes too, so the configuration cannot exist in the first place. It
  cannot be presented anywhere a user token is accepted.
- It carries **no subject**, so nothing downstream can mistake it for a person.

If you are auditing this deployment, `oidc.client_credentials_authorized` is
the event to read, and `clientCredentialsEnabled` is the column to list.

#### Device sign-in (device authorization grant)

The OAuth 2.0 device authorization grant (RFC 8628) signs in a command-line
tool, a TV or another device with no browser of its own: the device shows a
short code, and the person types it into Syntra in a browser on another
device.

**Off unless you turn it on for the client.** Tick **Device sign-in (device
authorization grant)** on the application's **OpenID Connect** panel, or send
`"deviceGrantEnabled": true` to `PUT /api/admin/applications/:id/oidc`.
A client can have it and the authorization code flow both, or only it: a
device-only client has no redirect URIs, and the console then saves it with
`grantTypes: ["refresh_token"]`. A machine client (client credentials) cannot
have it. The discovery document lists `device_authorization_endpoint` and the
`urn:ietf:params:oauth:grant-type:device_code` grant only while at least one
client of the tenant has it on.

What the device does:

1. `POST https://<primary domain>/oidc/device/auth` with its client
   authentication and `scope` (`openid`, plus `offline_access` for a refresh
   token). A public client (`token_endpoint_auth_method: none`) sends
   `client_id`. The answer carries `device_code`, `user_code`
   (`BCDF-GHJK`), `verification_uri`, `verification_uri_complete`,
   `expires_in` (600) and `interval` (5).
2. Shows `user_code` and `verification_uri`
   (`https://<primary domain>/oidc/device`), or a QR code of
   `verification_uri_complete`.
3. Polls `POST /oidc/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` and the
   `device_code`, authenticated the same way, every `interval` seconds. The
   answer is `authorization_pending` until the person decides, then the
   tokens, or `access_denied` or `expired_token`.

What the person does: `/oidc/device` sends the browser to the portal's
**Sign in a device** page (`/device`), behind normal sign-in. The code is
looked up, and `authorize()` runs for the application it belongs to: the
person must be assigned to it, and the sign-in policy applies, including a
second factor or a password renewal it asks for. Then a confirm screen names
the application and shows the code, and nothing is approved until the person
presses **Approve** (or **Deny**). `verification_uri_complete` fills the code
in and still stops at that screen. A person who is not assigned, or whom a
rule denies, is refused and the device keeps waiting.

Limits:

- A user code is 8 letters from a 20-letter alphabet (no vowels, no digits;
  about 34 bits), lives 10 minutes and is used once: approved or denied, it
  is spent. The device code is a random 43-character value (about 256 bits).
- Typing codes is rate-limited per address and per signed-in person
  (`AUTH_RATE_LIMIT_MAX` a minute) and per tenant
  (`AUTH_RATE_LIMIT_TENANT_MAX`).
- A device that polls the same code faster than every 5 seconds is answered
  `slow_down`. Polls are counted apart from other token requests, at six
  times the per-address allowance, so a waiting device does not use up the
  allowance of authorization code exchanges from the same address.
- An approval writes an `authorize()` decision that the token endpoint spends,
  exactly as for an authorization code (`oidc.decision_missing` if there is
  none). It lives as long as the device code.

The tokens are those of the authorization code flow: the client's access and
refresh token lifetimes, rotation on every refresh, and the same revocation.
Ending the person's sessions, a password reset or a deactivation revokes them
and queues a back-channel logout for the client. Device codes are
`OidcArtifact` rows and the retention job removes them after they expire.

Audited as `oidc.device_approved` (with where the device asked from),
`oidc.device_denied` and `oidc.device_refused` (not assigned or denied by a
rule). Requesting a code is not audited: a public client authenticates with
nothing, so anybody could write that event.

### Setting up a SAML application

**Applications → Add from the catalog** registers a known application with
its endpoints, claims and launch address filled in from a hostname or tenant
name you supply (`GET /api/admin/catalog`,
`POST /api/admin/applications/from-catalog`). The catalog is deliberately
short — SAML for Slack, Zoom, Miro, Figma, Lucid, Rocket.Chat, Google
Workspace, Salesforce, Nextcloud, Box, Snipe-IT, PagerDuty, Sentry, Jenkins and
AWS IAM Identity Center, OpenID Connect for Grafana and GitLab —
and each entry links to the vendor's own page, which stays authoritative.
Where a service provider publishes SP metadata, importing it is better than an
entry, and the console offers that first. An application made from the catalog
has sign-in started from Syntra off.

For anything else, create the application with type `saml` (a bookmark is
refused) and use the **SAML** panel on its page, or the same settings over
`PUT /api/admin/applications/:id/saml`:

```json
{
  "spEntityId": "https://app.example.com",
  "acsUrls": ["https://app.example.com/saml/acs"],
  "defaultAcsUrl": "https://app.example.com/saml/acs",
  "nameIdFormat": "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
  "wantAuthnRequestsSigned": true,
  "spCertificates": ["-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"],
  "sloUrl": "https://app.example.com/saml/sls",
  "sloBinding": "HTTP-Redirect",
  "sloSoapUrl": null,
  "sloPropagate": true,
  "allowIdpInitiated": false
}
```

`sloSoapUrl` and `sloPropagate` are optional: left out, an update keeps what is
stored. See [SAML single logout](#saml-single-logout).

or import the provider's metadata (`POST /api/admin/applications/:id/saml/import`),
which also takes the single logout binding, as above. `wantAuthnRequestsSigned`
needs the service provider's signing certificate registered; set it `false`
only for a provider that does not sign. Syntra signs the Assertion; set
`signResponse` (**Sign the whole response, not only the assertion**) for a
provider that also wants the Response signed — Mattermost refuses one without
it as "an invalid signature". The portal tile's **launch address** is
the application's `launchUrl` (`PUT /api/admin/applications/:id`): the
provider's SSO start page, used whenever `allowIdpInitiated` is off.

Give the service provider Syntra's side, all on the tenant's primary domain:

| Field | Value |
|---|---|
| IdP metadata | `https://<primary domain>/saml/metadata/<application id>` |
| IdP entity ID | `https://<primary domain>/saml/idp` |
| SSO URL | `https://<primary domain>/saml/sso` |
| SLO URL | `https://<primary domain>/saml/slo` |

**An assertion carries no attributes until you map them.** Registering the
provider is not enough: with no claim mappings the `AttributeStatement` is
empty, the provider finds nothing to match on, and the sign-in fails with
nothing in either side's log. Map them on the application's **Claims** panel
(`POST /api/admin/applications/:id/claims`), and take the names from the
provider's documentation, not from Syntra: Snipe-IT reads an attribute called
`username`, another application wants `uid` or a full
`http://schemas.xmlsoap.org/…` URI. `username` from `login`, `email` from
`email` and `displayname` from `displayName` covers most.

**The account has to exist on both sides under the same name.** Most providers
match the assertion against a user they already hold, often by username rather
than the NameID. When Syntra knows somebody as `a.brennan` and the application
as `abrennan`, the assertion validates, no user matches, and the browser lands
back on the application's login page. Fix it at the source of the name — the
directory, or the provisioning target's correlation key template.

**Testing it.** Some providers, Snipe-IT among them, do not sign anybody in at
the ACS: they validate the assertion, keep it in their session and redirect to
their own login route, which is what establishes the session. A test that
stops at the ACS sees a redirect to `/login` and reads it as a rejection when
the handshake worked. Assertions are single-use, so each attempt needs a fresh
one.

### Retiring and deleting an application

The application page ends with a **Danger zone** (shown to holders of
`access.manage`) holding the two ways to take an application away, in the
order to reach for them.

**Retire** sets `status: inactive` (`PUT /api/admin/applications/:id`). The
tile leaves the portal and sign-in stops, because resolution only considers
active applications; the SAML/OIDC configuration, claim mappings and
assignments are all kept, and **Reactivate** brings it back as it was. The
list labels it *Retired*.

**Delete application** is permanent, and exists for what retiring cannot do:
free the application's SAML entity ID, OIDC `client_id` and slug so the same
application can be registered again. (An entity ID is unique per tenant, so
re-registering a retired one is refused with `409 entity-id-taken`.) A dialog
says what will happen and asks for the application's name typed back, exactly
and case-sensitively; the server compares it too.

`DELETE /api/admin/applications/:id` with `{ "confirm": "<name>" }`:

- needs `access.manage` **and** a console session elevated within the step-up
  window (`403 step-up-required`; the console offers to elevate). An API
  token cannot elevate: it deletes only when its account holds
  `access.delete` **and** the token's scopes name it (an empty scope list
  does not count), and is refused with `403 forbidden` otherwise. The name
  is typed back either way;
- `400 confirm-mismatch` when the name does not match; `404` for an
  application that is not there, including a second delete;
- `409 application-in-use` while a catalog **product grants** the application
  or a **live access grant** (scheduled, pending or active) holds it. Take it
  out of the product and end those grants first: a product granting a missing
  application would fail at fulfilment, after somebody approved it.

In one transaction it removes the application with its SAML configuration, its
OIDC client (the client secret is only ever stored as a hash on that row, so
it goes with it; queued back-channel logout deliveries for the client go too),
claim mappings, assignments and logo. It **revokes what was issued to it**:
OIDC access and refresh tokens, codes and grants (deleted, so the provider
no longer finds them), Syntra refresh tokens for the client (kept, revoked),
unspent authorization decisions, SAML single-logout sessions, parked SAML
requests, and sign-ins still in flight towards it (second factor or upstream).
Resource owners, delegations, privileged-resource classifications and
business-function (separation of duties) entries naming the application are
removed. **Users lose single sign-on to it immediately.** A service provider's
own session, established before the delete, lasts until that provider ends it;
Syntra sends no logout to a provider it no longer knows.

It does **not** touch the tenant's signing keys, users, groups or org units,
Govern snapshots, reviews and decisions (they record that people held the
application), or authentication policy rules. A rule's `applicationIds`
keeps the deleted id on purpose: an empty list means *every* application, so
removing the only id would widen a "deny for this app" rule to all of them;
a dangling id matches nothing. The audit event counts such rules.

Audited as `application.deleted` with the name, slug, protocol, entity ID and
client ID, catalog entry, assignment and claim-mapping counts, and what was
revoked — never a secret. Refusals for a real application (step-up, name
mismatch, in use) are audited as `application.deleted` with `outcome: failure`
and the reason; the typed text is not recorded.

### Audit events

The names are `<area>.<past-tense event>`; the source of truth is every
`recordEvent` call under `apps/api/src/routes` and `packages/core/src`, and
`grep -rn "action: '"` over those two trees will always be more current than a
list. This slice adds:

| Event | What it means |
| --- | --- |
| `auth.login` | Primary authentication, success or failure, with the reason on a failure. A Windows sign-in carries `method: kerberos` and the ticket's principal, never ticket bytes |
| `auth.policy_denied` | A rule refused the sign-in, naming the rule |
| `auth.mfa_challenged` | A factor was demanded, naming what and why |
| `auth.mfa_verified` / `auth.mfa_failed` | The factor was presented, and taken or not |
| `auth.enrolment_required` | No acceptable factor held; enrolment was offered instead |
| `auth.forced_enrolment_completed` | A factor was enrolled *during* a sign-in — see the trade above |
| `auth.mfa_unavailable` | A factor was required and there was no way to obtain one. A dead end somebody has to fix |
| `auth.elevate` | An administrative session was issued |
| `mfa.enrolled` | A factor was added, carrying `underForcedEnrolment` |
| `mfa.enrol_failed` | An authenticator or key was rejected during enrolment |
| `mfa.removed` | A factor was removed, carrying how many recovery codes went with it |
| `mfa.recovery_codes_issued` | A fresh set was minted; the old set stopped working |
| `notify.delivery_failed` | **A notification could not be sent.** The factor-added mail is one of only two things making "a stolen password can enrol a factor" an acceptable trade, so this is the event that says a control has stopped working. Alert on it |
| `notify.test_email` | An administrator pressed **Send test email**. `success` or `failure`, with the server and, on failure, its error |
| `application.launch` | Somebody entered an application through the portal, carrying whether it was a bookmark, a SAML application or an OIDC one, and for SAML whether the launch was SP- or IdP-initiated (`samlFlow`). A Proxy application's sign-in through its reverse proxy is recorded too, with `type: proxy` and `flow: forward-auth` |
| `access.proxy_configured` | A Proxy (forward-auth) application's settings were saved, carrying the external URL, the header names, the sign-in length and whether the proxy secret was replaced (`secretRotated`); never the secret |
| `saml.assertion_issued` | An assertion was issued to a service provider, naming it, the ACS URL it went to and the factor behind the session |
| `saml.acs_refused` | A request named an assertion consumer service URL that is not on the application's allowlist. **Somebody is probing, or a service provider changed its address without telling anyone** |
| `saml.signature_refused` | An `AuthnRequest` or `LogoutRequest` failed signature verification, or arrived for an application that requires signatures and has no certificate registered. **A service provider whose signing has broken and somebody probing signatures look the same here; both are worth a look** |
| `saml.logout` | A service provider ended a session through single logout |
| `saml.logout_delivered` | Another SAML application confirmed a propagated logout (`channel`: `back` for SOAP, `front` for the browser) |
| `saml.logout_failed` | A propagated logout was not confirmed: refused, no LogoutResponse, out of time or out of retries, with the `error` |
| `saml.logout_skipped` | A browser-only application was not told because the sign-out had no browser (administrator revoke, deactivation, password reset). See [SAML single logout](#saml-single-logout) |
| `oidc.interaction_resolved` | `authorize()` allowed an OIDC authorization request |
| `oidc.decision_missing` | **A token was requested for an authorization code with no `authorize()` decision behind it.** The second chokepoint control fired. This should never happen in normal operation — alert on it |
| `oidc.client_credentials_authorized` | A machine token was authorized. The one path with no policy decision behind it — see above |
| `oidc.device_approved` | A person approved a device sign-in, carrying the client, the scope, the factor and the device's address and user agent |
| `oidc.device_denied` | A person denied a device sign-in |
| `oidc.device_refused` | `authorize()` refused a device sign-in (`reason: not-assigned` or `policy-deny`). The device was not signed in |
| `oidc.logout` | An application ended a Syntra session through RP-initiated logout |
| `federation.user_provisioned` | An upstream login created a local account (just-in-time), carrying the groups the upstream asserted |
| `federation.user_linked` | An upstream login was matched to a local account that already existed, and refreshed it. **The first one for a given account is where a login was adopted by an upstream** |
| `federation.group_member_added` / `federation.group_member_removed` | An upstream sign-in added a person to a mapped group, or removed a membership that provider had given, naming the person, the group and the provider |
| `federation.group_members_removed` | Memberships a provider had given were removed because a group mapping or the provider was removed, one event per group with the people |
| `federation.provision_refused` | An upstream authenticated somebody Syntra has no account for, or sent too little to identify them, or an address or login that failed the checks above (`reason`, and `emailDomain` when there is one) |
| `federation.email_refresh_refused` | `refreshOnLogin` kept an account's stored email because the asserted one failed the checks above. The sign-in went on. `reason`, `emailDomain`, `upstream`, `subject` |
| `federation.assertion_refused` | An upstream assertion failed verification |
| `federation.exchange_refused` | An upstream token exchange failed, including an `id_token` whose signature could not be verified against the provider's published keys |
| `access.saml_configured` / `access.saml_metadata_imported` / `access.oidc_configured` | An application's protocol configuration changed, carrying the allowlist that changed with it |
| `application.deleted` | An application was deleted, or a delete was refused (`outcome: failure`, with the reason). Carries its name, protocol, entity ID / client ID, assignment count and what was revoked — never a secret. See [Retiring and deleting an application](#retiring-and-deleting-an-application) |
| `access.claim_mapping_changed` | A claim or attribute released to an application was added or removed |
| `access.upstream_configured` | An upstream identity provider was registered or changed. **Never the client secret, and never its vault name** |
| `access.upstream_group_mappings_changed` | The group mapping of an upstream identity provider changed, with the mappings added and removed |
| `access.upstream_tested` | An administrator tested an upstream identity provider, with the checks that failed |
| `access.upstream_deleted` | An upstream identity provider was deleted, with how many account links and memberships went with it |
| `kerberos.settings_changed` / `kerberos.keytab_uploaded` / `kerberos.keytab_removed` | [Windows sign-in](guides/kerberos.md) settings or its service keytab changed. The upload carries each key's principal, version and enctype, **never the key** |
| `policy.rule_added` / `policy.rule_updated` / `policy.rule_deleted` / `policy.rules_reordered` / `policy.default_set` | The policy changed, and who changed it |
| `tenant.created` | The tenant was made, by [first-run setup](#first-run-setup) (`via: setup`, with the address it came from) or the bootstrap script (`via: bootstrap`). The first event in every tenant's chain |
| `tenant.settings_updated` | Admin MFA, self-enrolment, the password floor or the session lifetimes changed |
| `tenant.admin_webauthn_required` / `tenant.admin_webauthn_relaxed` | The security-key requirement for the console was switched on or off. **Alert on the second** |
| `change_request.created` / `.approved` / `.rejected` / `.withdrawn` / `.expired` / `.approve_refused` | A privileged change was held for a second administrator, and what became of it |
| `change_control.policy_updated` | The classes of change held for a second administrator changed |
| `break_glass.activation_requested` / `.activated` / `.ended` / `.expired` / `.reviewed` | Emergency console access was asked for, took effect, ended and was reviewed. **Alert on the first** |
| `break_glass.account_designated` / `.account_revoked` / `.credential_rotated` / `.delay_updated` / `.activation_refused` / `.activation_cancelled` | Emergency accounts and their credentials changed, or an activation was refused or cancelled |
| `auth.break_glass_refused` | An emergency account tried to reach the console outside an activation, or a token acting as one was presented |
| `session.revoked` | One person's sessions ended, with the trigger (`admin`, `self`, `logout`, `password_reset`, `password_change`, `deactivation`, `mass_revoke`) |
| `session.mass_revoked` | Sessions ended across the tenant, with scope, reason and counts; outcome `failure` means a partial run |
| `auth.password_refused_breached` | A new password was refused because it is in the breach list, with how it was being set (`via`: `change`, `admin_set`, `renewal`, `reset`) and the list used (`mode`). Never the password, its hash or a part of the hash |
| `auth.password_breach_check_unavailable` | The breach list could not be read while a password was being set, with the `cause` and whether the password was accepted (`passwordAccepted`). **Repeated events mean the check is not running** |
| `auth.password_breached_at_sign_in` | A password in the breach list was used to sign in, and the account must choose a new one at its next sign-in |
| `auth.password_reset_requested` / `auth.password_reset_factor_failed` / `auth.password_reset_completed` | A self-service reset was asked for, refused at the factor, or applied |

The forced-enrolment trade above is defensible *because* the enrolment is
visible after the fact, so **wire these into your alerting.** An audit row
nobody reads does not discharge the obligation.

### Getting them out

A webhook endpoint can subscribe to five security groups, alongside the six
Automate and Govern ones:

| Group | What arrives |
|---|---|
| **Sign-in security** | Lockouts, failed second factors, policy denials, refused protocol signatures, and administrative elevation |
| **Credentials** | Second factors enrolled or removed, recovery codes issued, passwords changed or renewed, sessions and tokens revoked; connector and upstream credentials replaced (`credential.changed`), each step of a credential rotation, credential expiry warnings and expiries, an SFTP host key pinned, a signing key rolled over |
| **Data exports** | A bulk export of tenant data requested, downloaded or revoked (`export.request`, `export.download`, `export.revoke`) |
| **Configuration changes** | Policy rules, roles, tenant settings, protocol and upstream configuration, webhook endpoints, and deployment updates |
| **Emergency write stops** | A tenant-wide or per-target external-write stop placed, resumed by a second administrator, or expired on its own (`provision.{tenant,target}.external_writes.{pause,resume,expire}`) |
| **Privileged access** | A privileged change held for, approved, rejected, withdrawn or expired before a second administrator, the change-control policy changed, and every break-glass step — designation, credential rotation, delay change, activation requested / refused / cancelled / active / ended / expired, review completed, and a refused elevation by an inactive emergency account (`change_request.*`, `change_control.policy_updated`, `break_glass.*`, `auth.break_glass_refused`) |

An endpoint subscribed to **Configuration changes** is told when webhook
endpoints change, **including its own** — somebody quietly repointing an
integration is exactly the change an integration should announce.

For finer control, an endpoint may name a single action (`auth.lockout`) or a
prefix (`policy.*`) instead of a group.

**The body is a projection, not the audit row.** It carries seven fields and
no others:

```json
{
  "action": "auth.lockout",
  "outcome": "failure",
  "occurredAt": "2026-08-29T02:11:04.512Z",
  "sequence": 4412,
  "actorUserId": null,
  "targetType": "User",
  "targetId": "…"
}
```

There is **no `payload` and no `sourceIp`**. An audit payload is written for an
authenticated reader inside the console — before-and-after values, statuses,
reasons — and a webhook goes to a URL an administrator typed, over the
internet, to a receiver Syntra cannot vouch for. Forwarding it would make every
future audit call a disclosure decision taken months earlier by somebody with
no idea their field would leave the building.

A receiver that needs the detail has `sequence` and can read the audit log
through the API, authenticated, which is where that decision belongs.

**`auth.login` is in no group, deliberately.** It fires on every successful
sign-in as well as every failed one, so a subscription containing it would
deliver a webhook per sign-in — a thousand on a Monday morning for a
thousand-user tenant, each with its own retry ladder. `auth.lockout` is the
aggregated signal, and it is the one worth waking somebody for. A receiver
that genuinely wants every attempt should poll the audit log, which is indexed
for it.

### What this slice does not do

**A policy change does not reach sessions that are already live.** Turning on a
`require_mfa` rule takes effect at the next sign-in, elevation or application
launch; every session issued before it stays usable until it expires — by
default twelve hours, or one idle hour, for a portal session and two hours, or
fifteen idle minutes, for an administrative one (see
[Session lifetimes](#session-lifetimes)). That is a deliberate trade against re-evaluating
policy on every request, and it is why an administrator who turns a rule on can
still take it away again from the same session. If you need a rule to bite
immediately, revoke the sessions as well: **Sessions** on the account in the
console lists everything that account currently holds — where from, which
browser, when it was established and when it was last used — with a revoke on
each row and a **Sign out everywhere** above them. Over the API that is
`GET`, `DELETE` and `POST /api/admin/users/:id/sessions[/revoke]`, and a person
can end their own from **Where you are signed in** on their security page.

**Deactivation is the exception, and it is immediate** — see
[Operate](operate.md#deactivate-never-delete).

### SAML single logout

When a Syntra session ends, every other SAML application that session signed
into is sent a signed LogoutRequest, if it has a single logout endpoint and
**Sign out of this application when the Syntra session ends** is on (the
default). An application with no endpoint is sent nothing, as before.

| The application has | How it is told |
|---|---|
| **SOAP single logout URL** (`sloSoapUrl`) | Back-channel: the delivery queue posts the LogoutRequest over SOAP, on the webhook retry ladder, through the same address guard as webhooks (`OUTBOUND_ALLOW_PRIVATE`, refused in demo mode). The answer must be a LogoutResponse to that request, from that entity ID, with status Success; a signed answer is checked against the application's certificates. |
| Only a **Single logout URL** (`sloUrl`, HTTP-Redirect or HTTP-POST) | Front-channel: the browser that is signing out visits each application in turn at `/saml/logout/<id>`, at most 8 applications and 2 minutes per sign-out. The LogoutResponse must answer the request sent (InResponseTo), come from that entity ID, name `/saml/slo` as its Destination if it names one, say Success, and carry a valid signature when the application requires signed requests or sends one. |

Which sign-outs propagate:

| Sign-out | SOAP applications | Browser applications |
|---|---|---|
| A service provider's LogoutRequest to `/saml/slo` | Told | Told, then the asking service provider gets its LogoutResponse |
| **Sign out** in the portal or console | Told | Told |
| Administrator revoke, deactivation, password reset or change, mass revoke | Told | Skipped and recorded: no browser |
| Session expiry | Not told | Not told |

Session expiry does not send a logout for either protocol: nothing runs when a
session lapses. OIDC back-channel logout has the same gap.

Every LogoutResponse Syntra sends is signed with the tenant's SAML key, the
one assertions are signed with: an enveloped signature on HTTP-POST, the
query-string signature on HTTP-Redirect. When an application could not be
signed out, the asking service provider gets top-level Success with the
second-level code PartialLogout, and the browser stops on a page that names the
applications, with a **Continue** button. A sign-out that started at Syntra
ends on the same list, or on the sign-in page when there is nothing to list.

Each outcome is an audit event (`saml.logout_delivered`, `saml.logout_failed`,
`saml.logout_skipped`) and a row under **Logout deliveries** on the
application's SSO settings (`GET /api/admin/applications/:id/logout-deliveries`),
next to its OIDC back-channel deliveries.

Limits:

- A service provider that never sends the browser back keeps it there. The
  remaining applications are recorded as failed when the 2 minutes run out.
- An incoming LogoutRequest is checked against the application's certificates
  whenever it carries a signature, not only when signed requests are required.
- **An offboarding procedure must not rely on single logout.** Deactivate the
  account: a user's status is re-read on every request.

### What the federation half does not do

Each of these is a deliberate absence rather than an oversight, and each is
worth reading before this is put in front of users.

**OIDC relying parties are told, if they asked to be.** Set a **Back-channel
logout endpoint** on the application's SSO settings and Syntra POSTs a signed
logout token there whenever that person's session ends — an administrator
revoking it, the person signing out, a password reset or change, a
deactivation, or a sync-driven leaver. The token is signed with the same key
the id tokens are, so it verifies against the JWKS the relying party already
fetches, and `backchannel_logout_supported` is advertised in discovery.

A client with no endpoint configured is not told, which is the default. A
delivery that fails is retried on the same ladder webhooks use — 30 seconds, 2
minutes, 10 minutes, 1 hour, 6 hours — and a delivery that runs out of attempts
stays in the table with the status and error it stopped on. **A failed logout
is a row somebody can look at, not a silent gap**, which is the reason this is
back-channel rather than a chain of browser redirects.

**There is no single logout on the consuming side either.** Signing out of
Syntra does not sign the person out of the upstream identity provider that
authenticated them, so the next sign-in may complete without a prompt. That is
the upstream's session, not Syntra's, and Syntra never had a handle on it.

**Token revocation and introspection are Syntra's own routes.** Both are
registered in the plugin that owns client authentication rather than falling
through to `oidc-provider`, because `oidc-provider` is handed a *placeholder*
client secret it never learns the real value of — that is what makes `/token`
safe, and it is why every endpoint the library authenticates for itself would
refuse a client presenting its correct one. Client authentication on these two
is constant-time against the stored SHA-256 hash, exactly as `/token` does it.

Two behaviours are worth knowing before you integrate:

- **Revocation always answers `200`** — whether the token existed, had already
  been revoked, or belongs to another client. RFC 7009 requires it, and it is
  also the only answer that does not turn the endpoint into an oracle for
  guessing other clients' tokens. Revoking a refresh token takes its whole
  grant, so the access tokens issued under it die with it.
- **A client may introspect only its own tokens.** Anything else — unknown,
  expired, revoked, or issued to a different client — is `{"active": false}`,
  with no way to tell those cases apart. A client holding one token must not be
  able to learn the subject and scope of another.

Everything else `oidc-provider` owns still cannot see a real client secret, and
that is still correct.

**A refused request signature is audited.** A service provider whose
`AuthnRequest` or `LogoutRequest` fails signature verification, or arrives
unsigned for an application that requires signatures and has no certificate,
gets a 400 or a 409 naming the setting and the application, and the refusal is
recorded as `saml.signature_refused` (in the **Sign-in security** webhook
group), so a service provider that has stopped signing correctly shows up in
the audit log as well as the API logs.

**Signed metadata, SAML back-channel (SOAP) logout and a consent screen are
all out.** The identity-provider metadata document is
unsigned — it is served over TLS from the tenant's own host, which
`assertProtocolHost` enforces. Assignment is the consent decision, so there is
no per-launch consent screen. Expired OIDC artifacts are refused on read and
deleted by the nightly lifecycle retention job (`oidcArtifactsRemoved`).

## New accounts' sign-in details

### A new Syntra login

A Syntra login is created with no password. With **Settings → Sign-in →
Passwords → Email new people a password setup link at their personal email**
on (`welcomeEmailEnabled`, off by default), Syntra emails the new login a
**welcome email** when it is created in the console, through
`POST /api/admin/users` or by onboarding:

- It goes to the linked person's **personal email**, never the account's work
  address, which may not exist on the first day.
- It names the username, carries a one-time link to choose the first password
  (`<site>/reset-password?token=…`, on the tenant's primary domain) and the
  sign-in address. The link expires after **72 hours** and is spent only when a
  password is saved, so a mail scanner opening it does nothing. The password
  goes through the same policy as any other.
- Minting it ends any earlier setup or reset link for the account.

No email is sent to a service account, an inactive or federated account, an
account that already has a password, or one with no person or whose person has
no personal email. The create response's `welcome` member says what happened,
the console shows it, and a skip is audited as `user.welcome_skipped` (a send
as `user.welcome_sent`, with neither the address nor the link).

**Send welcome email** on an account's page
(`POST /api/admin/users/:id/welcome`, `directory.write`, refused to API tokens)
sends one now, whatever the setting, and waits for the mail server's answer.
Accounts created by directory sync, SCIM or upstream sign-in are not sent one
automatically.

### Target accounts

When Provision creates an account, its initial password is sealed into the
vault. If the account profile's **Delivery** is the person's personal email or
their manager, that address is sent a **one-time link**, never the password:

- The link (`<PUBLIC_URL>/credential/<token>`) works for 72 hours. Opening it
  shows the system and the username and nothing else, so a mail scanner such
  as Safe Links that opens every link cannot spend it. The password appears
  only when somebody presses **Show password**, and only once.
- Only a hash of the link is stored, and not the address it was sent to.
- **Vault only** sends nothing, as before.
- The message says the person will be asked to choose a new password at first
  sign-in only when that is true: Entra ID always asks, Active Directory asks
  when the profile's **Require a new password at first sign-in** is on (the
  default; it sets `pwdLastSet = 0`), and other targets are told nothing.

**Send login info**, on a person's access page beside each account, sends a
new link to the profile's recipient, the personal email, the manager or you,
and withdraws every link nobody has opened
(`POST /api/admin/targets/:id/accounts/:personId/send-login-info`; the links
already sent are listed by `GET …/credential-pickups`). It needs
`provision.manage` and a console session elevated in the last ten minutes, is
refused to API tokens, and answers 409 when Syntra holds no initial password
for the account. Every
link sent, opened or refused is in the audit log
(`provision.credential.sealed` on create, `provision.credential.link_sent` on
a resend, `provision.credential.picked_up` for each reveal), never with the
password, the link or the address.

## Credentials and security notifications

**Settings → Credentials** is one inventory of every credential this tenant's
Syntra holds, issues or depends on, soonest to expire first. **Settings →
Security alerts** is the security notification policy. Both are also API
routes: `GET /api/admin/credentials` and `/api/admin/security-notifications`.

### The credential inventory

| Credential | Expiry comes from | Last rotated | Rotation |
|---|---|---|---|
| Provisioning target credential (AD bind password, SCIM token, HTTP credential, Entra client secret) | Entra: **discovered** from Microsoft Graph when the app registration may read itself (below); otherwise **declared** by an administrator, or unknown | when the vault entry was last written | dual-secret workflow |
| Directory source bind password | declared, or unknown | vault entry written | dual-secret workflow |
| HR feed (SFTP) password or private key | declared, or unknown | vault entry written | dual-secret workflow |
| Pinned SFTP host key | never expires | last `person_source.host_key_accepted` | re-pin on the source |
| Upstream identity provider client secret | declared, or unknown | vault entry written | `POST /api/admin/upstreams` |
| Upstream identity provider signing certificates | the certificate | the certificate's `notBefore` | re-import metadata |
| Service-provider signing and encryption certificates Syntra trusts | the certificate | the certificate's `notBefore` | the application's SAML settings |
| Syntra's SAML and OIDC signing keys | the key's `notAfter` (an outgoing key's overlap end is shown, never alerted) | the key's creation | OIDC monthly and automatic; SAML by an operator |
| API tokens (revoked ones, and ones expired over 30 days ago, are left out) | the token's `expiresAt`, or never | issue time | issue, install, revoke |
| Webhook signing secrets | never expires | vault entry written | `POST /api/admin/webhooks/:id/secret` |
| OIDC client secrets Syntra issued | never expires | not recorded | the application's OIDC settings |

No entry carries a secret, a vault name, or a digest of either; certificates
are identified by their public SHA-256 fingerprint. Each entry can be given an
**owner** (who is mailed about it), a **note**, and — for the four credentials
whose issuer does not tell Syntra — a **declared expiry**. A declared expiry is
refused for anything that carries its own. Deployment secrets
(`SESSION_SECRET`, the master key, `METRICS_TOKEN`, SMTP) are not tenant data
and are not listed; they are replaced in the environment and take effect at a
restart (the master key through [a rewrap](#changing-the-master-key)).

**Entra expiry discovery is optional and never required.** Granting the app
registration `Application.Read.All` (the `readCredentialExpiry` entry in the
capability matrix) lets the daily scan read the registration's own
`passwordCredentials` and match the secret Syntra holds by its three-character
hint. Without it Graph answers 403, the entry says so, the expiry stays
declared or unknown, and the scan does not ask again for a week (**Scan now**
asks immediately). Nothing about provisioning changes either way.

### Expiry alerts

A scan runs daily at 06:20 UTC for each tenant, and on **Scan now**
(`POST /api/admin/credentials/scan`). For each credential with an expiry it
raises the most urgent threshold crossed — the defaults are 30, 14, 7 and 1
days, and **Security alerts** changes them — and then the expiry itself. Each
is raised **once per expiry date**: the record keeps the expiry and the
threshold last alerted, a second replica's concurrent scan cannot raise it
again, and a new expiry (a rotation, a new declaration) starts the ladder over.

Each alert is an audit event (`credential.expiring` or `credential.expired`,
in the **Credentials** webhook group) and a mail to the credential's owner. The
`tenant.manage` holders are mailed too when **Credential expiry** is switched on
under Security alerts, or when the credential has no active owner — somebody is
always told. An expired credential is also a critical entry on **Activity →
Needs attention** until it is rotated or removed.

### Rotating a connector credential

Targets, directory sources and HR feeds have a dual-secret rotation, from the
**Rotate** action on the inventory or `POST /api/admin/credentials/rotations`.
It needs `provision.manage` for a target and `sync.manage` for a source.

1. **Create the new secret at the issuer without deleting the old one.**
2. **Stage** it. It is sealed beside the live one and nothing uses it.
3. **Test** it. The connector's own connection test runs with the staged
   secret against the saved configuration; pass or fail is recorded.
4. **Cut over**, only after a passed test under a day old, and only if the
   connection settings have not changed since. The staged secret becomes live,
   the old one is kept sealed, and cached access tokens are dropped.
5. **Complete**: the live secret is tested again and, only if it passes, the
   old one is erased and a readiness check is recorded. Then revoke the old
   secret at the issuer. Or **roll back**, which puts the old secret back.

Every step is a `credential.rotation_*` audit event and an entry in the
rotation's evidence (who, when, the test result and the configuration
fingerprint it ran against). One rotation per system may be open at a time.
Replacing a credential in place from the connector screen still works and is
now announced as `credential.changed`.

### The security notification policy

These are the customer-visible security events. Every one of them is audited
and delivered to any webhook endpoint subscribed to its group; the **Email**
column is what **Security alerts** can additionally send, by mail, to every
active holder of `tenant.manage`. All categories are off by default. A mail
carries the event's name, outcome, time and audit sequence — never the audit
payload — and is never held for a daily digest.

| Category | Events | Webhook group | Email |
|---|---|---|---|
| Credential changes | `credential.changed`, `credential.rotation_cut_over`, `credential.rotation_completed`, `credential.rotation_rolled_back`, `api_token.issued`, `api_token.revoked`, `notify.webhook_secret_rotated`, `person_source.host_key_accepted`, `signing_key.rotated` (mailed for SAML only; the OIDC key rolls monthly) | Credentials | opt-in |
| Privileged role grants | `rbac.role_assigned`, mailed only when the role carries `tenant.manage`, `rbac.manage`, `secrets.write`, `token.manage`, `deployment.manage`, `policy.manage`, `access.manage`, `provision.manage`, `sync.manage`, `directory.delete` or `govern.accept_risk` | Configuration changes | opt-in |
| Data exports | `export.request` (download and revocation reach webhooks only) | Data exports | opt-in |
| Emergency write stops | `provision.{tenant,target}.external_writes.{pause,resume,expire}` | Emergency write stops | opt-in |
| Suspicious authentication | `auth.lockout`, `auth.factor_lockout`, `auth.lockout_cleared`, `mfa.removed` (mailed only when an administrator removed it), `oidc.decision_missing` | Sign-in security, Credentials | opt-in |
| Credential expiry | `credential.expiring`, `credential.expired` | Credentials | owner always; administrators opt-in, or when there is no owner |

**Break-glass use.** Designated emergency accounts are described under
[Break-glass (emergency access)](#break-glass-emergency-access). Every step —
designation, activation requested, activated, ended, reviewed — is a
`break_glass.*` event in the **Privileged access** webhook group, and every
`tenant.manage` holder is mailed when an activation is requested and when it
takes effect, whatever this policy says. Subscribe an endpoint to Privileged
access and alert on `break_glass.activation_requested`.

Changing the policy is audited as `tenant.security_notifications_updated` in
the Configuration changes group.

## Machine access

A program that needs to call Syntra's API holds an **API token**, issued
against a service account.

A service account is an ordinary user with nobody behind it — no linked person.
Everything that applies to an account applies to it: roles, the audit log,
deactivation, and Govern's recertification campaigns. That is deliberate.
Machine access is the access most worth reviewing and least often reviewed, and
giving it its own concept would have put it outside every control that already
exists.

### Marking an account as a service account

An account is marked **Service account** on its own page (**Account type →
Mark as service account**), by `PATCH /api/admin/users/:id` with
`{"kind": "service"}`, or at creation (**Person → No person — service
account**, or `"kind": "service"` on `POST /api/admin/users`). It needs
`directory.write`, and the change is audited as `user.kindChanged` with the
before and after. An account linked to a person cannot be one, and a service
account cannot be linked to a person: both are refused with `409`. Service
accounts are also left out of the list of accounts with no person behind them
(*Accounts with no person*, reached from **Users**;
`GET /api/admin/users/unlinked`), which is a backlog of
logins waiting to be matched to people; an integration's login is not one.
For the same reason a Govern snapshot does not report a service account as a
coverage gap (`subject_unresolvable`); its roles, groups and applications are
still holdings, reviewed under the account itself.

**An integration's login that was given a person by mistake** is unlinked
first: **Unlink** beside the person on the account's page, or
`POST /api/admin/persons/:id/unlink-user` with `{"userId": "…"}`. It needs
`identity.write`, is audited as `person.unlinkUser`, and answers
`409 not-linked` when the account is not linked to that person (a stale page).
The account keeps its password, tokens and status; what changes is that the
person's leaver no longer disables it and it no longer reaches applications
through the person's org unit. Then mark it as a service account.

Exactly two things differ, both about the password, because nobody signs in as
an integration to change one:

- **An administrator setting its password does not flag it must-change.** For a
  person's account the set password is a handover credential two people know,
  so they must choose their own at next sign-in; for a service account the
  administrator setting it is the one meant to know it. The audit event
  `user.setPassword` records `mustChange: false` and `accountKind: service`.
- **A pending password renewal does not refuse its API tokens.** A person's
  tokens are refused (`401`) while their password must change or has expired,
  exactly as before. A service account's are not — which is what used to stop an
  integration dead the moment somebody set its password.

Everything else applies unchanged: deactivation, lockout, policy (including
IP rules and the second-factor refusal below), break-glass, and interactive
sign-in, which still meets scheduled password expiry if the tenant has it on.

### Issuing one

**Users → the account → API tokens**, in the console, or
`POST /api/admin/users/:id/tokens`. It needs `token.manage`, which is separate
from `directory.write` on purpose: issuing a credential that *acts as* an
account is a different authority from editing that account's display name.

The token is shown **once**. There is no route that reads it back and no column
it could be read back from — a lost token is replaced, not recovered.

It looks like this:

```
syntra_pat_4f3c9a1e…
```

and is presented as `Authorization: Bearer syntra_pat_…`. The prefix is there
so a leaked token is recognisable — in a log, in a paste, to a secret scanner
watching a repository — as a Syntra credential rather than an opaque blob
nobody investigates.

### What it can do

**The intersection of the account's roles and the token's own scopes, and
never the union.**

- Scopes narrow. A token scoped `directory.read` on an account that also holds
  `directory.write` cannot write.
- Scopes cannot widen. A token scoped `directory.write` on an account that
  holds only `directory.read` cannot write either.
- An empty scope list means the account's own authority. The console always
  writes an explicit list.

Two consequences worth planning around. **Revoking the service account's role
revokes every token it ever issued**, at once — which is what makes offboarding
an integration a single act. And a token minted for one job cannot quietly do
everything the account can, so one over-broad account does not become many
over-broad credentials.

### What it cannot do, whatever it holds

- **Authenticate or elevate** (`/api/auth/…`). A token is already
  authenticated, and one that could elevate would be one that could mint a
  session.
- **Set a person's password.** Handing a program the ability to set a human's
  credential is a different authority from managing the directory.
- **Reach the portal.** A machine has no applications to launch.
- **Issue or revoke tokens.** A credential that can mint credentials is a
  credential whose revocation does not end its authority: revoke the first, the
  second keeps working, and nobody has a reason to look for it.

All four answer `403`, never `401`. The credential was fine; the route is not
one a machine may use, and a `401` would send an integrator to check a token
that is perfectly good.

### Policy applies to machines

A token goes through the same `authorize()` as everybody else, so an IP rule
confines it to the host that should be presenting it — which is the one control
that limits the damage of a stolen token.

**A rule that requires a second factor REFUSES a token.** This is the surprise
worth knowing before you meet it. A bearer token cannot answer a challenge, so
the rule is honoured the only way it can be: the request is denied, the audit
log records `auth.token_denied` with the rule's name, and the integration will
keep failing for as long as that rule matches it. Allowing it instead would
mean an operator believing a second factor was enforced on a caller that never
presented one.

A deactivated service account's tokens stop at the next request, not at their
expiry.

### Expiry, and finding the ones nobody uses

The console suggests ninety days. A token that never expires is allowed —
an integration nobody is staffed to rotate is worse broken than long-lived —
but it is a choice somebody makes, and the list marks it.

Every token records when it was **last used**, written at most once a minute.
That column is what makes a dormant integration findable, and a credential
nobody can tell is unused is a credential nobody ever revokes.

## Provisioning into Syntra with SCIM

Syntra is a SCIM 2.0 target at `/scim/v2`. An identity provider — Entra, Okta,
Workday — pushes users and groups into it, rather than Syntra polling them.

This is the **push** counterpart to the pull connectors above, not a
replacement for them. LDAP sync and the HR feed still read on a schedule; SCIM
lets a system that already knows the moment something changed tell you.

### Setting it up

1. **Create a SCIM source.** It is a directory source like any other, and it is
   what will own everything the IdP pushes. One per tenant, made with
   `POST /api/admin/sources/scim` and `{"name": "Entra ID"}` (needs
   `sync.manage`); the console has no form for it yet. Until it exists, every
   SCIM write answers `409 No SCIM source is configured`.
2. **Create a service account** — a user with nobody behind it — and give it a
   role holding `directory.write`.
3. **Issue an API token** for it (see [Machine access](#machine-access)).
4. In the IdP, set the base URL to `https://<your-host>/scim/v2` and the secret
   token to the value from step 3.

**Test with a read-only token first.** A token scoped to `directory.read` can
list and read and nothing else, which proves the connection, the URL and the
credential before anything can be changed by a rule you have not finished
writing.

### What to expect

**`DELETE` deactivates.** SCIM says remove; this directory has no Delete
anywhere, because deactivation revokes real access, grants nothing, and keeps
the trail of who had what and why it changed. The client gets its `204`, the
account stops working immediately, and the record survives. `active: false` on
a `PUT` or `PATCH` does the same thing, and is what Entra and Okta actually
send when they deprovision.

`ServiceProviderConfig` says this, so a client's administrator can read it
before an audit rather than during one.

**Passwords are ignored.** SCIM allows a `password` attribute; Syntra accepts
it and drops it. Password rules — the tenant floor, ageing, renewal, upstream
write-back — live in one place, and a provisioning protocol is not the place to
route around them. `changePassword` is advertised as unsupported.

**What SCIM creates, SCIM owns.** A pushed account carries the SCIM source's
id, so editing it by hand in the console is refused with the same message any
source-owned account gives. It also cuts the other way: a `POST` whose
`userName` already belongs to an LDAP-anchored account is a `409 uniqueness`,
not a takeover. The account belongs to the system that anchored it.

**A Person is created only when the payload has both names.** An IdP that knows
a login and an address makes an account and nothing else — filling the person
register with half-records that no HR feed will ever reconcile against would be
worse than leaving the account standing alone, which is what a service account
does anyway.

### Filters

`filter` on `/Users` and `/Groups` takes the RFC 7644 grammar: `eq`, `ne`,
`co`, `sw`, `ew`, `pr`, `gt`, `ge`, `lt`, `le`, `and`, `or`, `not ( … )`,
parentheses, and value paths such as `emails[type eq "work"].value`. It works
on the attributes Syntra stores:

| Resource | Attribute | Operators |
|---|---|---|
| User | `userName`, `displayName` | `eq` `ne` `co` `sw` `ew` `pr`, ignoring case |
| User | `externalId` | `eq` `ne` `co` `sw` `ew` `pr`, case-sensitive |
| User | `id` | `eq` `ne` `pr` |
| User | `active` | `eq` `ne` with `true` or `false` |
| User | `emails.value`, `emails[…]` | `eq` `ne` `co` `sw` `ew` `pr`; `type` is always `work` and `primary` always `true` |
| User | `meta.created`, `meta.lastModified` | `eq` `ne` `gt` `ge` `lt` `le` with a date-time such as `"2026-01-31T09:00:00Z"` |
| Group | `displayName` | `eq` `ne` `co` `sw` `ew` `pr`, ignoring case |
| Group | `externalId` | `eq` `ne` `co` `sw` `ew` `pr`, case-sensitive |
| Group | `id` | `eq` `ne` `pr` |
| Group | `members.value`, `members.display`, `members[…]` | `value`: `eq` `ne`; `display`: as `displayName` |

Any other attribute (`title`, `name.familyName`, the enterprise extension) and
`gt` `ge` `lt` `le` on text answer `400 invalidFilter` with the supported list.
`%` and `_` in a value are matched as themselves. A filter is at most 1,000
characters, 8 levels of nesting and 32 comparisons.

### Sorting, paging and attributes

- `sortBy` and `sortOrder` (`ascending` or `descending`). Users sort by `id`,
  `userName`, `externalId`, `displayName`, `emails.value`, `meta.created` and
  `meta.lastModified`; groups by `id`, `displayName` and `externalId`. A
  resource with no value sorts last ascending. With no `sortBy`, users come in
  creation order and groups by name.
- `startIndex` is **1-based**. A value below 1 is read as 1, as the RFC says.
  `count` is capped at 200, which `ServiceProviderConfig` publishes.
- `attributes` and `excludedAttributes` select top-level attributes.
  `excludedAttributes=members` reads a group without its members.

### PATCH

`add`, `replace` and `remove`, with a `path` or with a path-less object value
whose keys are paths, as Entra sends (`"name.givenName"`,
`"emails[type eq \"work\"].value"`). Operation names are read in any case.

- `active` takes `true`, `false`, or the strings `"True"` and `"False"`.
  `remove` of `active` is refused: replace it with `false` to deactivate.
- One email address is stored: set it with `emails` or
  `emails[type eq "work"].value`, clear it with `remove`. On a login linked to
  a Person the address is the Person's, and the change is ignored.
- `members`: `add`; `remove` with the members as the value or as
  `members[value eq "<id>"]`; `replace` sets exactly the members given. An id
  that is not a user in this tenant is `400 invalidValue`.
- `name.*` and `password` are accepted and not stored. `id`, `schemas` and
  `meta` inside a path-less value are ignored; as a `path` they are
  `400 mutability`.
- Anything else, the enterprise extension included, is `400 invalidPath`. A
  PATCH runs in one transaction: a refused operation changes nothing.

### ETags

Every user and group carries `meta.version`, a weak ETag, also sent as the
`ETag` header. A group's version covers its members.

- `If-Match` on `PUT`, `PATCH` and `DELETE`: `412` when the resource has
  changed since that version. `*` matches any version.
- `If-None-Match` on `GET /Users/<id>` and `GET /Groups/<id>`: `304` while the
  version is unchanged.
- A write without `If-Match` is unconditional.

### Bulk

`POST /scim/v2/Bulk` takes up to **100 operations** and **1 MiB**; over either
is `413`. Each operation is a `POST`, `PUT`, `PATCH` or `DELETE` on `/Users` or
`/Groups`.

- A `POST` needs a `bulkId`. Other operations refer to what it created as
  `bulkId:<id>`, in a path or in data, in any order. A reference to a `bulkId`
  no `POST` in the request defines fails with `400`; one whose `POST` failed,
  or a circular reference, fails with `409`.
- `version` on an operation is sent as `If-Match`.
- `failOnErrors: n` stops after `n` failed operations. Operations not run are
  not listed in the response.
- Each operation runs as its own request with the caller's token: the same
  permission check, ownership rule, rate limit and audit event as when sent
  alone. Operations are not atomic: each commits or fails on its own.
- A malformed operation refuses the whole request with `400` before any
  operation runs. The token needs `directory.write`.

### Not supported

- `/Me` answers `501`. A SCIM token belongs to a service account, not to a
  person.
- The enterprise extension, password changes, and `name` after the account
  exists.
- A welcome email. An account created over SCIM, alone or in a bulk request,
  is not sent one; see [A new Syntra login](#a-new-syntra-login).

`ServiceProviderConfig`, `ResourceTypes` and `Schemas` report what is listed
here.

## The administration API

The console is a client of Syntra's own HTTP API, and that API is published so
integrations can call it too. Its contract is an OpenAPI 3.1 description of
every `/api/admin/…` operation, [`apps/api/openapi.json`](../apps/api/openapi.json)
— generated, committed and checked in CI — and a running deployment serves the
same document at **`GET /api/openapi.json`**, with no session, on any hostname,
and with nothing from any tenant in it.

From a shell, the [`syntra` command-line client](cli.md) calls this API with a
token: lists, provisioning and sync runs, Stop writes, and held changes.
`GET /api/admin/whoami` answers the account, tenant, token and effective
permissions of the credential that calls it.

**Covered:** everything under `/api/admin` — directory, people, lifecycle,
provisioning, governance, access, tenant settings and the rest — including the
routes a token is refused at, published with session-only security so an
integrator can see that they exist. **Not covered, deliberately:** SCIM
(`/scim/v2`, which follows RFC 7643 and 7644), the protocols (`/oidc`, `/saml`,
`/federation`, each described by its own discovery or metadata document), and
sign-in and the portal (`/api/auth`, `/api/portal`), which are for people.

### Authenticating

An integration presents an [API token](#machine-access) issued to a service
account, as `Authorization: Bearer syntra_pat_…`. It can do what the account's
roles allow, narrowed to the token's scopes. The description names two schemes,
`bearerToken` and `sessionCookie` (the console's own), and each operation
carries extensions that answer "can my token call this?" without trial and
error:

| Extension | Meaning |
| --- | --- |
| `x-syntra-permission` | The permissions the operation checks. **All** of them are required. Read from the route's own guards when the document is generated, so it cannot disagree with the server. |
| `x-syntra-token-allowed` | `false` where a bearer token is refused whatever it holds — setting a password or minting a password link, issuing tokens, the tenant-wide session revoke, tenant deletion, change control, break-glass, a privacy case's erasure, *Send login info*, and hard-deleting a person — with `403 token-not-accepted`. Deleting an application takes a token whose scopes name `access.delete`. |
| `x-syntra-paginated` | The operation takes `page` and `pageSize` and returns the paging envelope below. |
| `x-syntra-rate-limit` | A per-route limit, where the route has one. |
| `x-syntra-deprecation` | `since`, `sunset` and, when there is one, `replacement`. |
| `x-syntra-held-for-approval` | The write can be held for a second administrator (Change control): `202` with `HeldChange`, or `409 change-approval-required` without an `X-Syntra-Change-Reason` header. |
| `x-syntra-returned-once` | On a response field: a secret this answer carries and no read returns again. Store it. |

### Versioning and deprecation

The contract's version is `info.version` (1.4.0 today), semantically versioned,
and it is the version of the **API**, not of the product. **Within major version
1 only additive changes ship**: a new operation, a new optional request field or
query parameter, a new response field, a new enum value in a response, a new
problem `type`, a looser input limit. Removing or renaming an operation, a path,
a field or an `operationId` (generated clients name methods after it), making an
optional input required, narrowing an input, changing a success status or the
meaning of a field — those wait for a new major version, served beside version
1 under a new prefix. The prefix carries no version today (`/api/admin`), and
existing paths are never repurposed. **A client should ignore response fields
and tolerate enum values it does not know.**

Anything removed or changed incompatibly is deprecated first, with **at least
six months' notice** — a sunset closer than that fails the test suite. The
operation is marked `deprecated: true` with `x-syntra-deprecation`, and every
response from it carries `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and, with
a replacement, `Link: <…>; rel="successor-version"`, so a client that never
rereads the document still hears. Log or alert on any response carrying
`Deprecation`. Nothing is deprecated today.

### Errors

Every error is an RFC 9457 problem, `application/problem+json`:

```json
{
  "type": "https://syntra.dev/problems/forbidden",
  "title": "Forbidden",
  "status": 403,
  "detail": "Requires directory.write"
}
```

**Branch on `type`**, which is stable; `title` and `detail` are prose and may
be reworded. Some problems carry extension members a client can act on: a
schema failure is always `validation-failed` with an `errors` array of
`{ path, message }`. Request bodies and query strings are **strict** — an
unknown field is a `400`, not something silently ignored — and where a route
asks for `confirm`, only the exact value `true` counts.

| Status | `type` | When |
| --- | --- | --- |
| 400 | `validation-failed` | The body, query or path failed its schema. |
| 400 | `bad-request` | Malformed before validation, such as invalid JSON. |
| 401 | `unauthenticated` | No valid session or token. |
| 403 | `forbidden` | The account lacks the permission, or the token's scopes do not include it. |
| 403 | `token-not-accepted` | The route refuses tokens whatever they hold. |
| 404 | `not-found` | No such resource **in this tenant**; another tenant's id looks exactly like one that never existed. |
| 503 | `unavailable` | The database did not answer within the transaction budget. The transaction was rolled back, so retry after a short delay. |
| 500 | `internal-error` | A bug. The response carries no detail; the server log has it. |

Operations add their own types, mostly `409`s — a stale preview,
`approval-required`, `four-eyes-required`, `change-approval-required`,
`step-up-required`, `run-not-appliable`, `adapter-version-changed` — and their
descriptions name the ones a client is likely to meet.

### Idempotency, rate limits and paging

There is **no general `Idempotency-Key` header.** `GET` changes nothing; `PUT`
replaces and can be repeated; a `DELETE` repeated answers `404`, which a retry
should treat as success. `POST` is not idempotent in general, and where a
duplicate would do harm the operation takes a key of its own:
`POST /api/admin/lifecycle-operations/onboard` takes `idempotencyKey` (a repeat
with the same input answers `200` with what the first created; the same key
with different input is `409 idempotency-key-reused`), and
`POST /api/admin/persons/:id/provision-receipts` takes a `requestKey` UUID.
Preview-then-apply operations — sync and provisioning runs, movers,
offboarding — are guarded by a **revision** instead: applying a preview whose
data has moved is refused with a `409`; preview again.

Two operations have per-route limits: `POST /api/admin/policy/rules/impact`
and `POST /api/admin/targets/test`, each `AUTH_RATE_LIMIT_MAX` a minute (10 by
default) per tenant and client address. `GET /api/openapi.json` allows 60 a
minute per address. Other administration operations have no per-route limit;
the database's transaction budget is the real ceiling, and exceeding it is a
`503`. An exceeded limit answers `429` with `Retry-After` and
`x-ratelimit-*` headers, and a problem `type` of the generic `bad-request`, so
**branch on the status**. With `RATE_LIMIT_STORE=postgres`, the default, the
counters are shared by every API replica; with `memory` each replica counts
its own.

A list that can grow without bound is paged: `page` (1-based, default 1) and
`pageSize` (default 50, at most 200 — more is refused, not clamped), often `q`
for a search, and the answer `{ "rows": [...], "total": 1234, "page": 2,
"pageSize": 50 }`, where `total` counts what matches. Stop when
`page * pageSize >= total`.

### Generating a client

Point any OpenAPI 3.1 generator at the committed file or at a deployment's
`/api/openapi.json`, and pin the file you generated from:

```sh
npx openapi-typescript https://syntra.example.com/api/openapi.json -o syntra-api.d.ts
npx @openapitools/openapi-generator-cli generate -i apps/api/openapi.json -g python -o ./syntra-client
curl -fsS "https://syntra.example.com/api/admin/users?pageSize=100" -H "Authorization: Bearer $SYNTRA_TOKEN"
```

Request bodies, query strings and path parameters are fully described.
Response bodies are described for 424 of the 425 operations that answer with
JSON. `GET /exports/{id}/download` is published as "a JSON object": its content
type depends on the kind of export. 41 of the described bodies are taken from
the type the handler returns and no API test reads them yet. Within a described
body, stored JSON and free-form data such as a connector document are published
as "any value". A status or type field lists its allowed values where the code
defines a closed set; permissions and change-control classes are strings.
Describing a body, or a member of one, is a minor-version change.

**Changing a route** means describing it in the module's
`apps/api/src/routes/admin/<module>.openapi.ts` (a summary, the Zod schemas the
handler already parses, the success status when it is not 200, and a
`response` schema of what it answers, in `<module>.responses.ts` beside it or
from `@syntra/contracts`), then running
`pnpm openapi:generate` and committing `apps/api/openapi.json` with the change —
the diff is the contract change a reviewer reads. The method, path,
permissions, token refusal and rate limit come from the registered route table
and are never written by hand. `apps/api/src/openapi/openapi.test.ts` fails on
an undescribed `/api/admin` route or a description of one that no longer
exists, and CI (and `pnpm openapi:check` locally) fails when the committed file
is stale.

A `response` schema is checked against the handler by the API tests. Every
successful JSON answer a test gets from a described route is parsed with the
route's schema, with unknown members refused at every depth
(`apps/api/src/openapi/conformance.ts`). A missing member, a wrong type or a
member the schema does not name fails the test that made the request and names
the route and the member. A route no test calls is not checked, so describe a
body together with a test that reads it.

A new route that answers with JSON needs a `response`: the same test file
fails on one without, unless it is listed in
`apps/api/src/openapi/undescribed-responses.ts`, which holds the 1 left.

## Dormant accounts

Syntra records each account's last sign-in and, per application, the last
launch. A record is written at most once an hour per account and application.
Sign-ins through LDAP binds and OIDC token refreshes count.

Set the policy under **Governance → Dormant accounts** (`govern.manage`). It is
off by default.

| Setting | Default | Effect |
|---|---|---|
| **Report dormant accounts** | off | Turns detection on. Turning it off closes the open findings. |
| **Days without a sign-in** | 90 | An active account with no sign-in for this long is dormant. 1 to 3650. |
| **Report unused application assignments** / **Days without opening an application** | on, 90 | An assigned application not opened for this long is unused. |
| **Leave out accounts created in the last (days)** | 30 | 0 to 3650. |
| **Leave out service accounts** | on | Accounts with no person. |
| **Leave out break-glass accounts** | on | Accounts registered as break-glass. |
| **Leave out members of** | none | Up to 100 groups. |

The `govern.dormancy.detect` job runs daily at 02:30 UTC; **Run now** queues it.
It raises `dormant_account` findings (high for an account with a privileged
role, otherwise medium) and `unused_assignment` findings (low). A finding
closes on the next run after the person signs in or opens the application.

Counting starts when the upgrade that added tracking is installed. The first
runs read earlier `auth.login` and `ldap.bind` events from the audit log, in
pages, and move the start back to the oldest one. Launches are counted only
from when the job first saw the assignment. An account or assignment is never
reported before its threshold has passed since counting started. Target
accounts' own last sign-in is not read; they show as unknown and are never
reported.

Nothing is disabled automatically. To remove access, start a review scoped to
dormant accounts and unused assignments; see
[Run your first access review](guides/first-access-review.md). Last-use records
are listed in the data inventory, included in access bundles and deleted with
the account.

## Personal data

What Syntra stores about a person, and where, is listed field by field in the
data inventory, [`packages/core/data-inventory.md`](../packages/core/data-inventory.md),
generated from the code by `pnpm privacy:inventory` and checked in CI by
`pnpm privacy:inventory:check`. Access, rectification, restriction and erasure
requests are handled as cases under **Privacy requests** in the console
(`privacy.manage`); erasure is
decided by two administrators, each signed in, and is refused to API tokens.
How a case runs, and what erasure does and keeps, is in
[Data-subject requests](operate.md#data-subject-requests). Deactivating an
account, deleting a SCIM user and retiring an application are not erasure:
each keeps the record on purpose.

## Further reading

- [Install](install.md) — development, single-process, container and
  Kubernetes installs, TLS.
- [Operating Syntra](operate.md) — upgrades, backups, incidents, data-subject
  requests, CI, tests, troubleshooting.
- [The console, screen by screen](console-guide.md).
- [The Helm chart's values](../deploy/helm/syntra/README.md).
