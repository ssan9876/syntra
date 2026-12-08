# Installing Syntra

The [Quickstart](#quickstart) takes a machine with Docker to a
signed-in console in about ten minutes. Below it: a development install that
runs everything from source with hot reload, and three ways to run it for
real: the built application as one process, the container path behind Docker
Compose (which the Quickstart sets up), and a Helm chart for Kubernetes. Pick
the development install to work on Syntra itself; pick one of the others to
put it in front of people.

## Quickstart

About 10 minutes. Needs Docker with the Compose plugin (v2.24 or later) and, for a real
hostname, ports 80 and 443 reachable from the internet.

```bash
git clone https://github.com/ssan9876/syntra.git && cd syntra
scripts/quickstart.sh --domain localhost --email you@example.com --version 1.28.0
```

On Windows, `powershell -ExecutionPolicy Bypass -File scripts\quickstart.ps1 -Domain localhost -Email you@example.com`
does the same. Without flags, either script asks.

The script:

1. Writes `.env` beside `docker-compose.yml`, readable by you only, with
   generated `POSTGRES_PASSWORD`, `SYNTRA_APP_PASSWORD`, `SESSION_SECRET` and
   `MASTER_KEY`. It refuses to overwrite an existing `.env`.
2. Starts the stack and waits until `/health/ready` passes.
3. Prints the next step.

**Back up `MASTER_KEY` from `.env` straight away**, somewhere other than this
host. It encrypts every stored credential; without it the database cannot be
read back.

| `--domain` | Runs | `PUBLIC_URL` |
|---|---|---|
| `localhost` (default) | Plain HTTP on `127.0.0.1:8080`, to try it on this machine. | `http://localhost:8080` |
| A real name, e.g. `idm.example.com` | Caddy in front (`docker-compose.tls.yml`), with a Let's Encrypt certificate. The name must resolve to this host on ports 80 and 443. | `https://idm.example.com` |
| A real name with `--own-proxy` | Plain HTTP on `127.0.0.1:8080` for your own TLS proxy on this host. | `https://idm.example.com` |

Other flags: `--smtp-url` (outgoing mail; without it `SMTP_URL` is a
placeholder and no mail is delivered), `--version` (pins `SYNTRA_VERSION`;
without it `:latest` runs), `--project` (Compose project name), `--no-start`
(write `.env` only), `--own-proxy` (use a proxy already running on this host),
`--org` (organization name), and `--bootstrap` (create the first admin and
print a generated password once). `scripts/quickstart.sh --help` lists them
all. The Windows PowerShell script accepts the corresponding `-Domain`,
`-Email`, `-SmtpUrl`, `-Version`, `-Project`, `-Org`, `-OwnProxy`, `-Bootstrap`
and `-NoStart` parameters.

The quickstart script creates `.env` and refuses to overwrite it. If startup
fails, inspect `docker compose ps` and `docker compose logs api`; fix the cause
and retry with `docker compose up -d --wait`. Do not remove the volume to
troubleshoot a real installation.

With Caddy, `.env` sets `COMPOSE_FILE` so plain `docker compose ...` in this
directory includes the overlay. Setting it switches off the automatic
`docker-compose.override.yml`: append `:docker-compose.override.yml` to that
line if you create one.

### Create your organization

If the API log shows a First-run setup link, open it:

```bash
docker compose logs api | grep "First-run setup"
```

Otherwise run, with a password of 12 or more characters:

```bash
docker compose exec \
  -e BOOTSTRAP_TENANT_NAME='Example Ltd' -e BOOTSTRAP_TENANT_SLUG=example \
  -e BOOTSTRAP_TENANT_DOMAIN=localhost -e BOOTSTRAP_ADMIN_EMAIL=you@example.com \
  -e BOOTSTRAP_ADMIN_PASSWORD='...' \
  api pnpm --filter @syntra/db bootstrap
```

`BOOTSTRAP_TENANT_DOMAIN` is the `--domain` you gave the script. Then open
`PUBLIC_URL` and sign in as `admin`. `scripts/quickstart.sh --bootstrap` runs
this step for you with a generated password, printed once.

### Next

- Set a real `SMTP_URL` in `.env` and run `docker compose up -d`; **Settings**
  sends a test email.
- [Configuration](configure.md) has every variable; the ones Compose does not
  pass through go in `docker-compose.override.yml`
  ([Where the variables go](configure.md#where-the-variables-go)).
- [Backups](operate.md#backups) and [upgrades](operate.md#upgrades).
- A public demo with sample data: [`deploy/demo`](../deploy/demo/README.md).
  Unraid: [`deploy/unraid`](../deploy/unraid/README.md). Proxmox VE, as an
  LXC container: [`deploy/proxmox`](../deploy/proxmox/README.md).

To start again from nothing: `docker compose down -v`, delete `.env`, run the
script again. `down -v` deletes the database.

## Development install

Requires Node 22.15+ and Docker. pnpm is pinned by `packageManager` in
`package.json`, so `corepack enable` selects the right version — a newer
pnpm silently skips the build scripts for Prisma and argon2, and the
install looks clean until nothing can reach the database.

```bash
pnpm install
pnpm db:up                                  # PostgreSQL 16 (+ a tmpfs postgres-test on :5433), MailDev, OpenLDAP, SFTP and the privileged Samba domain controller; `pnpm vault:up` adds a dev Vault

# BEFORE db:migrate, both of them. Prisma's CLI reads `.env` from its own
# working directory, and pnpm runs `migrate` with the cwd set to packages/db,
# so the root file is not in scope for it: a checkout carrying only that one
# fails with "Environment variable not found: DATABASE_URL".
cp .env.example .env
cp packages/db/.env.example packages/db/.env

# Two values in .env are placeholders the server refuses: replace both with
# the output of this, run twice. MASTER_KEY encrypts stored credentials and
# signs SAML, so losing it later means re-entering every secret.
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# `db:generate` BEFORE anything imports the client, and `db:migrate` is not
# enough on its own: that runs Prisma's CLI, which needs no generated client,
# so it succeeds and the next step is the one that fails with "@prisma/client
# did not initialize yet". The client is not generated by `pnpm install`
# either — the postinstall cannot find this workspace's schema from the root.
pnpm db:generate
pnpm db:migrate

SEED_ADMIN_PASSWORD='choose-a-long-one' \
SEED_USER_PASSWORD='choose-another-one' \
  pnpm seed

pnpm dev                                    # api on :3000, web on :5173
```

Then open **http://acme.localhost:5173** and sign in as `admin`; confirming
the password again for the administration console lands on its **Overview**.
Outgoing mail goes to MailDev, at **http://localhost:1080**. The seed
also creates `jdoe` (an ordinary portal user), `sroe` (a deactivated leaver)
and `svc-backup` (an account with no person behind it and no password); `SEED_DEMO=1` adds lifecycle
scenarios — see [Configuration](configure.md#seed-variables).

`pnpm db:reset` empties whichever database `DATABASE_URL` names. It refuses
anything that is not a scratch `syntra_test_*` database unless you name the
one you mean with `SYNTRA_ALLOW_RESET`, because the development database and
the lab's are both called `syntra` and nothing about the connection string
tells them apart: `SYNTRA_ALLOW_RESET=syntra pnpm db:reset && pnpm seed`.

For the full set of environment variables — required and optional — see
[Configuration](configure.md).

### Reaching an instance by more than one name

Syntra picks the tenant from the `Host` header, and a tenant answers on three
things: its **primary domain**, any of its **additional domains**, and any
hostname whose leftmost label is its **slug** (so `acme.anything.example.com`
finds the tenant with slug `acme`). An unrecognised host is a 404 — there is no
default tenant, because a request landing in the wrong organization's data by
accident is the worst thing this product could do.

That matters when pointing DNS at an instance. Add the new name to **Also
answers on** in tenant settings *before* the record propagates, and the cutover
has no window where the old name has stopped working and the new one has not
started. An IP address is a valid entry, so an instance being set up can be
reached by address and by name at once.

Two things the additional names do not do. They are **not** the WebAuthn
relying party — security keys are bound to the primary domain and a browser
arriving by another name will not offer them — and they do not get past the
**development server's** host check. `vite` refuses an unknown `Host` with a 403
before any Syntra code runs; `WEB_ALLOWED_HOSTS` (a comma-separated list, or
`true` for any) is the way round that, and it is opt-in because the check exists
to stop DNS rebinding. Neither limit applies to the served build below, which
has no host check of its own — the tenant lookup is the check.

The host matters in development too: Syntra picks the tenant from the `Host`
header, so `localhost:5173` reports an unknown tenant while `acme.localhost:5173`
resolves to the seeded tenant.

## Running the built application as one process

`pnpm dev` is a **development** server: it compiles on demand, holds a
hot-reload socket open and serves the source tree. Nothing about it belongs in
front of real users. Build the application instead and let the API serve it:

```bash
pnpm build                                  # vite build -> apps/web/dist
WEB_ROOT=$PWD/apps/web/dist pnpm start      # one process, one origin, on PORT
```

**`$PWD`, not a relative path.** `pnpm start` runs the API with its working
directory set to `apps/api`, so a bare `apps/web/dist` is resolved against
*that* and becomes `apps/api/apps/web/dist`. Nothing is there, and the error
names a path you never typed. (It at least refuses to start rather than
serving 404s — see below.)

Then open **http://acme.localhost:3000**. There is no second port and no proxy:
the same process answers `/api`, `/saml`, `/oidc`, `/federation` and every
screen. That is not only tidiness — the session cookie, the WebAuthn relying
party and the tenant's own hostname all have to agree about the origin, and one
origin makes that true by construction instead of by configuration.

What the served build does that the dev server does not:

- **Deep links work.** `/admin/users` typed into the address bar, or reloaded,
  reaches the router instead of a 404. Anything the *server* owns is left
  alone, so a mistyped API path still answers `problem+json` rather than a page
  of HTML that a client would fail to parse.
- **Hashed bundles are cached forever and `index.html` never is.** A cached
  `index.html` after a deploy names bundles that no longer exist, and the
  application fails to boot with nothing on screen to say why.
- **An unrecognised hostname gets a page, not `{"title":"Not Found"}`.** It
  names the host that was asked for and says to add it under *Tenant settings →
  Address*. It does not list the hostnames that would have worked.

`WEB_ROOT` is unset by default, which is the API-only deployment the test suite
and `pnpm dev` both use. Set it to a path that is not a build and the server
refuses to start and says which problem it is — no such path, not a
directory, or a directory with no `index.html` in it. A wrong path
otherwise produces a server that looks healthy and 404s every page, which reads
as a routing bug for as long as it takes somebody to check.

The API still runs from TypeScript source through `tsx` rather than a compiled
bundle — in development and inside `apps/api/Dockerfile`, whose runtime stage
runs `pnpm --filter @syntra/db migrate` and then `tsx src/server.ts` rather
than building JavaScript ahead of time.

## Running it for real: the container path

A container path exists at the repository root, separate from
`infra/docker-compose.yml` (the development and CI fixture stack — see
[Configuration](configure.md) and [Operating Syntra](operate.md)).
`docker-compose.yml` runs a `postgres` container, the API with a health check,
and an nginx-fronted web image whose `apps/web/nginx.conf` proxies `/api/`,
`/saml/`, `/oidc/`, `/federation/`, `/scim/`, `/health` and `/metrics` to it —
everything the API owns, so that a path it owns never falls through to the
single-page bundle and answers a machine caller with a 200 and a page of HTML.
It serves the bundle the same way the API does: files under `/assets/` are
cached for a year, a missing one is a 404, and `index.html` is revalidated on
every load.
The API container applies migrations each time it starts, before it serves,
and its health check is `/health/ready`, so `web` does not start in front of
an API that cannot reach its database.

`docker-compose.yml` runs published images, `ghcr.io/ssan9876/syntra-api` and
`ghcr.io/ssan9876/syntra-web`, pinned by `SYNTRA_VERSION` (default `latest`).
Plain `docker compose up -d` pulls those images; add `--build` to build from
source instead.

`latest` only ever moves to a fully numeric tag (`v1.4.0`, `v2026.8`). A
pre-release — `v2.0.0-rc1` — is published under its own version and nothing
else, so an unpinned deployment cannot be carried onto a release candidate by
somebody cutting one. Pin `SYNTRA_VERSION` anyway if you want to choose when
you move.

```bash
git clone https://github.com/ssan9876/syntra.git && cd syntra
export POSTGRES_PASSWORD=...  SYNTRA_APP_PASSWORD=...          # any two strong values
export SESSION_SECRET=...     MASTER_KEY=...                   # 32 random bytes each, base64 (see .env.example)
export PUBLIC_URL=https://idm.example.com SMTP_URL=smtp://mail.example.com:25
docker compose up -d                                           # migrates, then serves on 127.0.0.1:8080
# docker compose up --build -d                                 # to build the images from source instead of pulling

# Once, to create your tenant and its first administrator: open the one-time
# link the API prints while no tenant exists (valid for 1 hour, see
# configure.md#first-run-setup)...
docker compose logs api | grep "First-run setup"
# ...or, without a browser, run the bootstrap script. The dev `pnpm seed` is
# demo data and is not this.
docker compose exec \
  -e BOOTSTRAP_TENANT_NAME='Example Ltd' -e BOOTSTRAP_TENANT_SLUG=example \
  -e BOOTSTRAP_TENANT_DOMAIN=idm.example.com \
  -e BOOTSTRAP_ADMIN_EMAIL=you@example.com -e BOOTSTRAP_ADMIN_PASSWORD='...' \
  api pnpm --filter @syntra/db bootstrap
```

The required and optional environment variables for this compose file are in
[Configuration](configure.md#required); `BOOTSTRAP_*` variables are covered
[there too](configure.md#bootstrap-variables). The compose file passes through
only the variables it names — the required ones, key management and mail —
so `METRICS_TOKEN`, `LOG_LEVEL` and the rest go in a
`docker-compose.override.yml`; the list is in
[Where the variables go](configure.md#where-the-variables-go).

### TLS

Two ways to put TLS in front of the container path.

**Bring your own.** Put TLS in front of :8080 yourself (Caddy, Traefik, a load
balancer); the image speaks plain HTTP and `TRUST_PROXY` is already set so it
believes the proxy's `X-Forwarded-*`. `PUBLIC_URL` must be the origin users
type, because the session cookie and the WebAuthn relying party are derived
from it.

`web` publishes its port as `127.0.0.1:8080:8080` (nginx listens on 8080
inside the unprivileged image) — **loopback only, on purpose.** Your proxy has to run on this host to reach it. That is the
constraint that makes "TLS in front" mean something: bound to every interface,
the plaintext origin would answer on the network *beside* the proxy, and
anyone who connected to :8080 directly would get session cookies, SAML POSTs
and OIDC authorization codes in the clear on a deployment that looked properly
configured.

If the proxy is on a different host, change that mapping in
`docker-compose.yml` deliberately — and restrict who can reach it with a
firewall, because nothing else will.

Whatever the proxy — Caddy, nginx, a load balancer, a Cloudflare tunnel —
three things decide whether it works:

- **Speak plain HTTP to the origin** unless the origin itself terminates TLS.
  An `https://` upstream in front of a plain-HTTP origin fails with a generic
  *request failed* at the proxy, the same error a stale origin address gives.
- **Pass the `Host` header through untouched.** Syntra picks the tenant from
  it, and the name users type has to be a name the tenant answers on — ideally
  its primary domain (see
  [Tenants and hostnames](configure.md#tenants-and-hostnames)). A rewritten
  `Host` is an unknown tenant, which looks like a proxy fault.
- **`TRUST_PROXY` names the address the proxy connects from** — the tunnel
  connector's host, the ingress controller's range — so source-address policy
  and per-address rate limits see the client rather than the proxy. The
  compose file already trusts Docker's private ranges for its own nginx; a
  single-process install sets it in `.env`. See
  [TRUST_PROXY](configure.md#trust_proxy-and-proxy-notes).

Point external uptime monitoring at `/health`, which answers while the process
is up. `/health/ready` is the stricter question — database, migrations, the
master key, the built console — and belongs to orchestrators and the updater;
a liveness check that fails whenever Postgres blips restarts a healthy API.

**Use the bundled overlay.** `docker-compose.tls.yml` is a Compose overlay
that runs Caddy in front of the stack and obtains and renews a certificate
automatically for `SYNTRA_DOMAIN`:

```bash
export SYNTRA_DOMAIN=idm.example.com
export PUBLIC_URL=https://$SYNTRA_DOMAIN
docker compose -f docker-compose.yml -f docker-compose.tls.yml up -d
```

Either way, back up `MASTER_KEY` and the database. `MASTER_KEY` encrypts
every stored credential; keep it in a password manager, apart from the
backups. Back up the database as a `pg_dump`, not as a copy of the
`syntra-data` volume: a copy taken while Postgres is running can be
inconsistent. See [Operating Syntra](operate.md#backups) for the commands.

More than one host behind a load balancer:
[Running on more than one host](operate.md#running-on-more-than-one-host).

## Kubernetes

The Helm chart in [`deploy/helm/syntra`](../deploy/helm/syntra/README.md)
runs the same two images. It adds a pre-upgrade migration Job, hardened pods
with read-only root filesystems, and optional Ingress, NetworkPolicy,
autoscaling, Prometheus Operator monitoring and a backup CronJob. It needs an
existing Secret (`existingSecret`, holding `DATABASE_URL`, `SESSION_SECRET`,
`MASTER_KEY` and `SMTP_URL` — or `MAIL_GRAPH_CLIENT_SECRET` with
`mail.transport=graph`) and `publicUrl`, and it refuses to render without
them; `secret.create=true` with the values in `secret.data` is for a
disposable environment only, since it puts the secrets in a values file.
Which variables come from values and which from the Secret is in
[Where the variables go](configure.md#where-the-variables-go). Read
the chart README's multi-replica section before you run more than one API
pod. Postgres HA, PgBouncer and connection sizing are covered in
[Operating Syntra](operate.md#kubernetes-and-high-availability).

## The single-process alternative to the container path

The container path is nginx plus a Node process plus Postgres, each in its
own container. `WEB_ROOT` (described above, under "Running the built
application as one process") is the same idea with no container and no
proxy: build the web app, point `WEB_ROOT` at the built assets, and run the
API alone as the entire deployment, from TypeScript source through `tsx`
rather than either Docker image. Choose it over the container path when you
would rather manage one process under systemd than a Compose stack.
On more than one host, read
[The release layout is one host](operate.md#the-release-layout-is-one-host)
first.

Start the database first: [The database](#the-database), below. Then:

```bash
pnpm install && pnpm db:generate && pnpm db:migrate
pnpm build                                  # vite build -> apps/web/dist
```

```ini
# .env, beside the checkout's packages/db/.env
PUBLIC_URL=https://idm.example.com
WEB_ROOT=/srv/syntra/apps/web/dist
TRUST_PROXY=192.0.2.200                     # the address your proxy connects from
NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/example-ca.crt   # if a directory uses a private CA
```

A unit to run it from the checkout until you convert it,
`/etc/systemd/system/syntra.service`. `ops/syntra-install` (below) needs a
`WorkingDirectory=` naming the tree's `apps/api` and an
`--env-file-if-exists=` argument:

```ini
[Unit]
Description=Syntra
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
WorkingDirectory=/srv/syntra/apps/api
ExecStart=/usr/bin/env node --env-file-if-exists=/srv/syntra/.env --import tsx src/server.ts
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
```

`ops/syntra-install` replaces it with
[`ops/systemd/syntra.service`](https://github.com/ssan9876/syntra/blob/main/ops/systemd/syntra.service):
the API as the system user `syntra`, which it creates, with a read-only file
system apart from `/opt/syntra/var/request`, no capabilities, and
`SystemCallFilter=@system-service`. Two settings depend on the deployment and
go in a drop-in (`systemctl edit syntra`):

| You set | Add |
|---|---|
| `GOVERN_ANCHOR_DIR` | `ReadWritePaths=<that directory>` |
| `PORT` below 1024 | `AmbientCapabilities=CAP_NET_BIND_SERVICE` and `CapabilityBoundingSet=CAP_NET_BIND_SERVICE` |

Files the API reads must not be under `/root` or `/home` (`ProtectHome=true`),
and must be readable by `syntra`: `WEB_ROOT`, `NODE_EXTRA_CA_CERTS`, and any
key or certificate path in `.env`. `SYNTRA_RUN_AS_ROOT=1 ops/syntra-install`
keeps your own unit and only rewrites its two paths.

### The database

PostgreSQL 16 in Docker, from `ops/postgres/docker-compose.yml`: the database
alone, published on `127.0.0.1:5432` only, `restart: unless-stopped`, a
`pg_isready` healthcheck and a named volume, `syntra-postgres-data`. The
passwords come from an env file and have no default.

Do not use `infra/docker-compose.yml` here. It is the development and CI
fixture stack: port 5432 on every interface, the password `syntra`, no restart
policy, and OpenLDAP, Samba, SFTP and MailDev beside the database.

Copy the compose file and the role script to a directory of their own, so an
update never changes the container that holds the data:

```bash
install -d -m 0700 /opt/syntra/postgres
cp ops/postgres/docker-compose.yml /opt/syntra/postgres/
cp -r infra/initdb /opt/syntra/postgres/initdb       # creates syntra_app on first start
install -m 0600 /dev/null /opt/syntra/postgres/.env
cat > /opt/syntra/postgres/.env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 32)
SYNTRA_APP_PASSWORD=$(openssl rand -hex 32)
PG_CONTAINER=syntra-postgres
EOF

cp ops/postgres/syntra-postgres.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now syntra-postgres
```

On the release layout the files are under `/opt/syntra/current/` instead.
Compose reads `/opt/syntra/postgres/.env` by itself, so `docker compose ps` and
`docker compose logs` work from that directory. `.env` beside Syntra (or
`/opt/syntra/shared/.env` on the release layout) then names the same database,
role passwords and container:

```ini
DATABASE_URL=postgresql://syntra_app:<SYNTRA_APP_PASSWORD>@127.0.0.1:5432/syntra
SHADOW_DATABASE_URL=postgresql://syntra_app:<SYNTRA_APP_PASSWORD>@127.0.0.1:5432/syntra_shadow
SUPERUSER_DATABASE_URL=postgresql://syntra:<POSTGRES_PASSWORD>@127.0.0.1:5432/syntra
PG_CONTAINER=syntra-postgres
```

`PG_CONTAINER` is the container `syntra-update` and `syntra-backup` run
`pg_dump` in. It must match the compose file's container name, which is
`PG_CONTAINER` in `/opt/syntra/postgres/.env` (default `syntra-postgres`). An
install that relied on the old default, `infra-postgres-1`, can set that name
in both files instead.

**Order the API after the database.** An API that starts before PostgreSQL
answers does not crash: it starts anyway and logs *no directory sources were
scheduled*, and nothing runs until the next restart. `syntra-postgres.service`
runs `docker compose up -d --wait`, which returns once the healthcheck passes,
so a drop-in on `syntra.service` is enough:

```ini
# /etc/systemd/system/syntra.service.d/10-postgres.conf
[Unit]
After=syntra-postgres.service
Requires=syntra-postgres.service
```

Then reboot once and check the boot was clean:

```bash
journalctl -u syntra -b | grep -ciE "scheduler failed|ECONNREFUSED"   # expect 0
```

An install already running PostgreSQL from `infra/docker-compose.yml` moves
with a backup and a restore:
[Moving the database off the development stack](operate.md#moving-the-database-off-the-development-stack).

### Converting to the release layout

To update such an install from the console, convert it once to the release
layout with `ops/syntra-install` (`--dry-run` first says what it will do):
releases under `/opt/syntra/releases`, `current` pointing at the running one,
and `.env` moved to `/opt/syntra/shared/`, and the API running as `syntra`
from `ops/systemd/syntra.service` (above). The updater, its variables and the
backup timers that come with the layout are in
[Operating Syntra](operate.md#upgrades). An install converted before
`ops/systemd/syntra.service` existed still runs as root; to move it, see
[Running the API as syntra](operate.md#running-the-api-as-syntra).

## Further reading

- [Configuration](configure.md) — every environment variable, directory
  sources, connectors, SSO and federation configuration, and the
  administration API. Connecting Active Directory over LDAPS is
  [Active Directory as a source](configure.md#active-directory-as-a-source) and
  [Active Directory](configure.md#active-directory) as a target; SAML single
  sign-on to a third-party application is
  [Setting up a SAML application](configure.md#setting-up-a-saml-application).
- [Operating Syntra](operate.md) — upgrades, backups, CI, tests and
  troubleshooting.
- [The console, screen by screen](console-guide.md).
