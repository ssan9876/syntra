# Syntra on Proxmox VE

`syntra-lxc.sh` creates an LXC container on a Proxmox VE host and installs
Syntra in it: an unprivileged Debian 13 container with Docker, a release
tarball checked against its published SHA-256, and
[`scripts/quickstart.sh`](../../scripts/quickstart.sh) run inside it. What you
get is the ordinary Compose install from
[Install → Quickstart](../../docs/install.md#quickstart), in `/opt/syntra`.

## Install

On the Proxmox host, as root:

```bash
curl -fsSL https://raw.githubusercontent.com/ssan9876/syntra/main/deploy/proxmox/syntra-lxc.sh -o syntra-lxc.sh
less syntra-lxc.sh   # read it first
bash syntra-lxc.sh --domain idm.example.com --email you@example.com
```

It shows what it will create and asks before creating it. Without `--domain`
or `--email` it asks for them. `--help` lists every option.

| Option | Default |
|---|---|
| `--ctid` | the next free ID |
| `--hostname` | `syntra` |
| `--cores` / `--memory` / `--disk` | 2 / 4096 MB / 20 GB |
| `--storage` | `var_container_storage` from community-scripts' `default.vars`, else `local-lvm` |
| `--template-storage` | `var_template_storage` from `default.vars`, else `local` |
| `--bridge` / `--vlan` | `vmbr0` / none |
| `--ip` | `dhcp`; static is `--ip 192.168.1.50/24 --gateway 192.168.1.1` |
| `--version` | the latest release (1.20.0 or later) |
| `--tls` | `proxy` |
| `--org NAME` | none: open the first-run link instead |
| `--checksum-only` | off: the release's provenance is checked too |

Non-interactive, with a static address and the organization created up front:

```bash
bash syntra-lxc.sh --yes --ctid 120 --ip 192.168.1.50/24 --gateway 192.168.1.1 \
  --domain idm.example.com --email you@example.com --org "Example Ltd" \
  --allow-from 192.168.1.10/32
```

With `--org`, the administrator password is printed once, at the end. Without
it, the script prints the first-run link from the API log. The link is valid
for one hour (`docker compose logs api | grep "First-run setup"` in
`/opt/syntra` shows it again).

**Back up `MASTER_KEY` straight away**, somewhere other than this host:

```bash
pct exec <ctid> -- grep ^MASTER_KEY= /opt/syntra/.env
```

## TLS

**`--tls proxy` (default).** `web` listens on `<container IP>:8080`, plain
HTTP, for a reverse proxy on another host: nginx, Nginx Proxy Manager,
Traefik, a Cloudflare tunnel. The base compose file binds `127.0.0.1:8080`
only; the script writes a `docker-compose.override.yml` that publishes it on
every interface.

Point the proxy at `http://<container IP>:8080`, pass the `Host` header
through, and send `X-Forwarded-For`. The compose file already trusts
forwarded headers from private ranges (`TRUST_PROXY`). See
[TLS](../../docs/install.md#tls) for what else the proxy must do.

Port 8080 carries session cookies and SAML assertions in the clear, so limit
it to the proxy. `--allow-from` does this at install time. Afterwards, edit
`/etc/syntra-allow-from` in the container, one CIDR per line, and run
`systemctl restart syntra-allow-from`. An empty file means anyone may connect.

**`--tls caddy`.** Caddy in the container gets a Let's Encrypt certificate for
`--domain`. The name must resolve to the container, with ports 80 and 443
forwarded to it from the internet.

## Update

### From the console

**Administration → Updates** shows the installed and latest release, runs the
checks, and starts the update. It needs the `deployment.manage` permission
and a recent sign-in. A container made by `syntra-lxc.sh` from this release on
has it turned on; `--no-console-updates` leaves it off.

For a container made earlier, update once from the host (below), then turn it
on:

```bash
pct exec <ctid> -- /usr/local/sbin/syntra-ct-update --console-updates on
```

`--console-updates off` turns it off again. Both restart the API.

The console runs the same `syntra-ct-update` as the command line, as root in
the container, with the same checksum and provenance checks. The API
container can only write a release number to `/opt/syntra/var/request/update`;
`syntra-ct-update-request.path` starts the updater when that file appears.
Progress is in `/opt/syntra/var/update.status`.

A release that does not start is **not rolled back**. The console shows
`Update failed` with where the previous files and the database dump are. The
console's rollback is refused on these installs: restore the dump, see
[Backups](../../docs/operate.md#backups).

A container installed with `--checksum-only` updates from the console on the
checksum alone (`/etc/default/syntra-ct-update`). Delete that file to require
the provenance check.

### From the host

```bash
pct exec <ctid> -- /usr/local/sbin/syntra-ct-update --check    # installed and latest
pct exec <ctid> -- /usr/local/sbin/syntra-ct-update            # to the latest release
pct exec <ctid> -- /usr/local/sbin/syntra-ct-update 1.26.0     # to a given release
```

It verifies the new release's checksum and its Sigstore provenance
attestation, then dumps the database to `/opt/syntra-dumps/`. It keeps the previous files in `/opt/syntra.prev-<version>`
and replaces only the top-level files and folders the release ships. `.env`,
`docker-compose.override.yml` and folders of your own in `/opt/syntra`, such
as `certs` or `ldap-tls`, stay as they are. Keep your own files in a folder of
their own: a file put inside a folder the release ships is removed. Then it pulls the new
images and waits for the stack to report healthy. It refuses to downgrade. To
go back, restore a dump: see [Backups](../../docs/operate.md#backups).

### Provenance

Before unpacking anything, both `syntra-lxc.sh` and `syntra-ct-update` run
`gh attestation verify` in the container: the tarball must carry an
attestation from `ssan9876/syntra`'s `release.yml`, built from the tag being
installed. `syntra-lxc.sh` installs the GitHub CLI (2.102.0 or later, from
GitHub's apt repository) and `jq` in the container for this. No GitHub sign-in
is needed. A release that fails the check is not installed:

```
syntra-ct-update: Provenance check failed for release 1.26.0: no attestation from ssan9876/syntra/.github/workflows/release.yml matches it. Nothing was changed.
```

To install or update on the checksum alone (no access to `cli.github.com`,
for example), pass `--checksum-only` to `syntra-lxc.sh`, and run
`syntra-ct-update` with `SYNTRA_UPDATE_CHECKSUM_ONLY=1`:

```bash
pct exec <ctid> -- env SYNTRA_UPDATE_CHECKSUM_ONLY=1 /usr/local/sbin/syntra-ct-update
```

`syntra-ct-update` installs `gh` and `jq` itself when the container lacks
them, and replaces itself with the updater in the release it installs
(`deploy/proxmox/syntra-ct-update.sh`).

A container created before 1.28.0 has an updater that does neither, and one
created before 1.26.0 checks the checksum only. Replace it once, after
updating to 1.28.0 or later:

```bash
pct exec <ctid> -- install -m 0755 /opt/syntra/deploy/proxmox/syntra-ct-update.sh /usr/local/sbin/syntra-ct-update
```

## What is where

| In the container | |
|---|---|
| `/opt/syntra` | the release, `.env` (mode 600), `docker-compose.override.yml` |
| `/opt/syntra-dumps` | database dumps taken before each update |
| `/usr/local/sbin/syntra-ct-update` | the updater |
| `/opt/syntra/var` | update requests from the console (`request/`) and progress (`update.status`) |
| `syntra-ct-update-request.path`, `.service` | start the updater when the console asks |
| `/etc/default/syntra-ct-update` | `SYNTRA_UPDATE_CHECKSUM_ONLY=1` for console updates, when installed with `--checksum-only` |
| `/etc/syntra-allow-from`, `syntra-allow-from.service` | the port 8080 allow-list (`--tls proxy`) |
| Docker volumes `syntra_syntra-data`, `syntra_syntra-backups` | the database and the console's restore points |

On the host, `/var/log/syntra-lxc-<ctid>.log` holds the install output. It
does not contain secrets: the quickstart step, which prints the first-run link
or password, is not logged.
