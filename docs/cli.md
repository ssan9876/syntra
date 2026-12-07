# The `syntra` command-line client

`syntra` calls the [administration API](configure.md#the-administration-api)
from a shell or a script, with an [API token](configure.md#machine-access). It
lists what the console lists, starts and follows provisioning and sync runs,
applies or cancels them, turns **Stop writes** on and off for a target, and
follows held changes.

It is not a deployment tool: updates and backups stay with `syntra-update` and
`syntra-backup` on the host ([Operate](operate.md)).

## Install

The client is in the repository as `packages/cli`. It is not on npm. It needs
Node 22.15 or later.

```bash
git clone https://github.com/ssan9876/syntra.git && cd syntra
pnpm install
pnpm --filter @syntra/cli build
node packages/cli/bin/syntra.js --version
```

Put `packages/cli/bin/syntra.js` on your `PATH` as `syntra` (a symlink, or
`alias syntra="node $PWD/packages/cli/bin/syntra.js"`). From the repository,
`pnpm syntra <command>` runs the sources without a build.

The client is built from the same commit as the API's contract
(`apps/api/openapi.json`); `syntra --version` prints the contract version it
was built against. Within API major version 1 a newer server answers an older
client.

## Sign in

Issue a token to a service account (**Users → the account → API tokens**), then:

```console
$ syntra login --url https://syntra.example.com
API token for https://syntra.example.com (syntra_pat_…, from Users → the account → API tokens; input is hidden):
Signed in to Acme as svc-ops with token "ops laptop". Saved to profile "default" in /home/ana/.config/syntra/config.json.
```

The token is read without echo, or whole from standard input when piped
(`syntra login --url … < token.txt`). It is never taken as an argument:
`--token` is refused, so the token does not end up in shell history. `login`
checks the token against the server before saving it.

| Setting | Flag | Environment | Profile |
| --- | --- | --- | --- |
| Server address | `--url` | `SYNTRA_URL` | `url` |
| Token | `--token-file <path>` | `SYNTRA_TOKEN` | `token` |
| Extra CA certificate | `--ca-file <path>` | `SYNTRA_CA_FILE` | `caFile` |
| Profile | `--profile <name>` | `SYNTRA_PROFILE` | `defaultProfile` |

A flag wins over the environment, and the environment over the profile.

The profile file is `~/.config/syntra/config.json` (`$XDG_CONFIG_HOME` if set),
or `%APPDATA%\syntra\config.json` on Windows; `SYNTRA_CONFIG` names another
path. It is written with mode `600` in a `700` directory, and on Linux and macOS
`syntra` refuses to read it when other users can. It holds the token in plain
text: on a shared machine use `SYNTRA_TOKEN` from a secret store instead.

To set `SYNTRA_TOKEN` without it entering shell history:

```bash
read -rs SYNTRA_TOKEN && export SYNTRA_TOKEN
```

`syntra logout` removes the stored token and keeps the address. The token still
works until it is revoked in the console.

`syntra whoami` shows the account, tenant, token, scopes and permissions, and
which commands those permissions allow:

```console
$ syntra whoami
Account      svc-ops (Ops scripts), service account
Tenant       Acme (acme)
Server       https://syntra.example.com
Credential   token "ops laptop", never expires
Scopes       identity.read, provision.read, provision.manage
Permissions  identity.read, provision.manage, provision.read

COMMAND      ALLOWED  MISSING
people       yes
...
```

## Commands

`syntra --help` lists every command; `syntra <command> --help` shows one.
Every command takes `--json`, which prints the API's answer as JSON instead of
a table.

### Lists

```bash
syntra people --search ada --status active
syntra accounts
syntra groups --status active
syntra applications
syntra targets
syntra sources
syntra incidents
syntra work --kind onboarding
syntra runs --target "Acme AD"
syntra sync --source "Corp LDAP"
syntra change-requests --status pending
```

Lists show 50 rows. `--limit <n>` shows more, `--all` pages through everything.
When there are more rows than shown, `syntra` says so on stderr.

### Provisioning runs

A target is named by id or by its name.

```bash
syntra runs show 0e514d5c --target "Acme AD"     # the plan: creates, updates, disables, group changes
syntra runs start --target "Acme AD" --follow     # start a run and wait for its plan
syntra runs apply 0e514d5c --target "Acme AD"     # asks you to type 0e514d5c
syntra runs cancel 0e514d5c --target "Acme AD"
```

A run is named by its id or the first 8 or more characters of it.

**Apply and cancel ask for the same confirmation as the console**: the plan is
printed, then you type the run's short id. Without a terminal, `--yes` is
required. A blocked run (over the disable threshold, or a first run) needs the
console's tick as well: at a terminal the typed id is that tick; with `--yes`,
add `--confirm`. Actions marked *needs confirmation* are deferred under `--yes`
unless `--confirm` is given. Outside the target's maintenance window, leaver
removals can go ahead with `--maintenance-reason "<why>"` when the target
allows it.

`runs start --follow` waits until the run has a plan, or until `--timeout`
(default `30m`). When the scheduler skips the run, for example because an
earlier run is waiting for review, `syntra` prints the reason and exits 4.

### Directory sync

```bash
syntra sync start --source "Corp LDAP" --follow
syntra sync show 5e0c1d2e --all                   # every proposed change, not the first 200
syntra sync apply 5e0c1d2e
syntra sync cancel 5e0c1d2e
```

Confirmation works as for provisioning runs. A sync blocked by the
deactivation threshold is applied with the typed id at a terminal, or
`--yes --confirm`.

### Stop writes

```bash
syntra writes stop --target "Acme AD" --reason "INC-4411: wrong OU mapping" --until 4h
syntra writes resume --target "Acme AD" --reason "INC-4411 fixed"
```

`--until` takes a time (`2026-12-08T09:00Z`) or a duration (`4h`), at most 30
days ahead. Resuming needs a second administrator: when the same account
resumes, the API refuses with `four-eyes-required` and `syntra` exits 4.

### Held changes

A write under [Change control](configure.md#separation-of-duties-for-privileged-changes) is held for a
second administrator. Pass the reason with `--reason`; `syntra` prints the
change request id and exits 4, or follows it with `--wait`:

```console
$ syntra api POST /api/admin/webhooks --data @hook.json --reason "CHG-1182: ticketing webhook" --wait
Held for approval: change request 7c0e…
Waiting for change request 7c0e… to be decided…
Change request 7c0e… applied: 3f9a….
```

Without `--reason`, a held write is refused with `change-approval-required`
(exit 4). The reason needs at least 10 characters.

```bash
syntra change-requests                 # your own, newest first
syntra change-requests show <id>
syntra change-requests wait <id> --timeout 1h
```

### Any other operation

`syntra api <method> <path>` calls any `/api/admin/…` operation and prints the
JSON answer:

```bash
syntra api GET "/api/admin/roles"
syntra api PATCH /api/admin/roles/<id> --data @role.json --reason "CHG-1190: add audit.read"
```

`--data` takes JSON, or `@file`. The path is checked against the contract
before anything is sent.

## Session-only operations

Some operations refuse API tokens whatever the token holds: issuing tokens,
setting passwords, change control, break-glass, backups and more
(`x-syntra-token-allowed: false` in the contract). `syntra` refuses these
before sending anything:

```console
$ syntra api POST /api/admin/backups
Session only: POST /api/admin/backups refuses API tokens. Use the console.
```

`syntra whoami` marks the commands a token cannot run, and why.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Failed: the run or change finished and failed, was rejected, or was not confirmed. |
| 2 | Usage: an unknown command or option, or missing configuration. |
| 3 | Refused by the API (a 4xx answer other than those under 4). |
| 4 | Waiting: for review, for approval of a held change, or for a second administrator. |
| 5 | Server or network error (5xx, no connection, TLS). |

Errors print the API's title and detail. `--verbose` (`-v`) also prints each
request, its status, its duration and the request id, on stderr. The token is
never printed.

## TLS

Certificates are always checked; there is no option to turn that off, and
`NODE_TLS_REJECT_UNAUTHORIZED` is ignored. For a server whose certificate is
issued by a private CA, pass the CA certificate (PEM) with `--ca-file` or
`SYNTRA_CA_FILE`, or save it in the profile with `syntra login --ca-file`. It
is trusted in addition to the public CAs.

`syntra` warns when a token is sent over plain `http://` to anything other
than `localhost`.

## Development

```bash
pnpm --filter @syntra/cli api:generate   # after pnpm openapi:generate
pnpm exec vitest run --root packages/cli src/   # against a fake server, no database
```

`packages/cli/src/generated/api.ts` is generated from `apps/api/openapi.json`;
a test fails when it is out of date. The package is private and refuses
`npm publish`.
