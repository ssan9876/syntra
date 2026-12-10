# Changelog

All notable changes to Syntra. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) as described in
[docs/releases.md](docs/releases.md). Each release's full notes are its tag
message, shown on the GitHub release and in Administration → Updates.

## [Unreleased]

## [1.30.0] - 2026-12-09

### Fixed
- Inbound SCIM: `POST /api/admin/sources/scim` with a `name` creates the SCIM source (`sync.manage`, one per tenant, audited as `source.create`). Before this nothing created one: `POST /api/admin/sources` makes LDAP sources only, so every SCIM write answered `409 No SCIM source is configured`. The console has no form for it yet. API contract 1.5.0. No migration.
- Proxy applications: the nginx configuration on the application's page now has `proxy_redirect off` on the sign-in path. Without it nginx rewrote Syntra's redirect to the application's host, and sign-in looped between `/start`, `/authorize` and `/login`. Copy the nginx configuration again, or add the line to the `location /api/forward-auth/<tenant>/<app>/` block. Found with nginx 1.31.11; Traefik and Caddy are not affected. No migration.
- SSH certificates: the web container now forwards `/ssh/applications/` to the API. Before this, `ca-keys` and `revoked-keys` answered the console page with `200`, the fetch script in `docs/guides/ssh-certificates.md` wrote it to the server, and `sshd` refused every key (`invalid format`). Docker Compose and Helm; a reverse proxy that routes the whole host to `web` needs no change. Found on a test instance with OpenSSH 10.6. No migration.

### Changed
- Build: pnpm 12.28.0 in place of 9.12.0. The api image no longer carries the 47 `tar` and `cross-spawn` findings of the bundled pnpm 9, and their entries are gone from `.trivyignore.yaml`. Working from source: run `corepack enable` again, then `pnpm install`. Overrides and the list of packages allowed to run install scripts are now in `pnpm-workspace.yaml`. `pnpm test --shard=N/4` takes no `--`. No migration.

## [1.29.0] - 2026-12-08

### Security
- Return paths after sign-in, MFA and federation are validated more strictly. A path that resolves to another host is refused, and the browser goes to `/`.
- Upstream identity providers: an email address from the provider is written to an account only when it is one plain address, not sent with `email_verified: false`, in one of the tenant's verified email domains, and held by no other account (any status, as email or login) and no person, compared without regard to letter case. With `refreshOnLogin`, a refused address leaves the stored one unchanged, the sign-in goes on, and `federation.email_refresh_refused` records the reason; an address another account holds no longer fails the sign-in with a 500. A login containing `@` that the provider creates an account with is held to the verified domains, and to no other account having it in any letter case. No migration.
- Case-insensitive lookups of logins, group names, addresses and DNs now match the value exactly. SCIM `userName eq` and `displayName eq` filters, LDAP bind names and the break-glass activation login each name one account exactly; `_`, `%` and `\` in them are ordinary characters.
- Return paths after sign-in, a second-factor challenge or federation are validated more strictly. A path that does not stay on the same host now returns to `/`.
- A signed SAML LogoutRequest is checked against the application's certificates whenever it carries a signature, not only when signed requests are required.

### Added
- Proxmox VE containers: update from **Administration → Updates**. A container made by `syntra-lxc.sh` has it on (`--no-console-updates` leaves it off); for an existing container, update once with `syntra-ct-update`, then run `syntra-ct-update --console-updates on` in it. The console starts the same `syntra-ct-update`, as root in the container, with the same checksum and provenance checks; the API container can only write a release number to `/opt/syntra/var/request/update`. A release that does not start is not rolled back: the console shows where the previous files and the database dump are. `docker-compose.yml` passes `RELEASE_REPO` and `RELEASE_ROLLBACK` to the API and mounts `SYNTRA_UPDATE_VAR` (an empty volume unless set) at `/opt/syntra/var`. `RELEASE_ROLLBACK=manual` is new; a blank `RELEASE_REPO` now counts as unset. No migration.
- Console: **Access → Identity providers → Sign-in routing** lists, adds, edits, enables, disables, reorders and removes the rules that send a sign-in to an upstream identity provider (name, identity provider, login domains, source addresses, applications, days, hours and timezone). Before this the rules could only be written through `/api/admin/policy/rules`. Reading needs `policy.read`, changing `policy.manage`. The **Sign-in rules** link on a provider's page now opens this list. No API change, no migration.
- Change control: a seventh class, **Directory source and HR source credentials** (`source_credentials`), under **Settings → Change control**. With it on, an update of a directory source or an HR source that carries a new credential or a new `config`, and the cut-over of a staged credential rotation for one, wait for a second administrator with `sync.manage`. A new credential sent with a held update is sealed in the vault, never stored on the request, and deleted when the request closes. Creating a source, accepting an SFTP host key for the first time, and the other rotation steps are not held. Migration: `20261212000000_source_credentials_change_class`.
- Change control: a sixth class, **Target system credentials** (`target_credentials`), under **Settings → Change control**. With it on, an update of a target that carries a new credential, a new `config` or a new `type`, and the cut-over of a staged credential rotation for a target, wait for a second administrator with `provision.manage`. A new credential sent with a held update is sealed in the vault, never stored on the request, and deleted when the request closes. Creating a target and the other rotation steps are not held. Migration: `20261211000000_target_credentials_change_class`.
- Change control: a fifth class, **SSO and federation configuration** (`federation_config`), under **Settings → Change control**. With it on, creating a SAML or OpenID Connect application, changing an application's SAML or OpenID Connect settings (typed or imported from metadata), and creating or changing an upstream identity provider or its group mappings are held for a second administrator with `access.manage`. A new or rotated OpenID Connect client secret is shown to the approver, once. An upstream client secret sent with a held change is sealed in the vault, never stored on the request, and deleted when the request closes. Claim mappings, bookmarks and deleting a provider are not held. The affected routes answer `202` and `409 change-approval-required` as the other held writes do. Migration `20261210000000_federation_config_change_class`.
- Inbound SCIM: filters take the RFC 7644 grammar (`eq` `ne` `co` `sw` `ew` `pr` `gt` `ge` `lt` `le`, `and`, `or`, `not`, parentheses and value paths such as `emails[type eq "work"].value`) on the attributes Syntra stores; any other attribute is `400 invalidFilter`. `sortBy` and `sortOrder`, `attributes` and `excludedAttributes`. Weak ETags in `meta.version`: `If-Match` on `PUT`, `PATCH` and `DELETE` answers `412` when the resource has changed, `If-None-Match` on a read answers `304`. `PUT /Groups/{id}`. `POST /Bulk` with up to 100 operations and 1 MiB, `bulkId` references and `failOnErrors`; each operation runs as its own request, with the same permission, ownership rule, rate limit and audit event. PATCH accepts the payloads Entra ID and Okta send: path-less values keyed by attribute paths, `"True"` and `"False"` for `active`, and members removed by value or by filter. `/Me` answers `501`. No migration.
- Breached passwords: a tenant can refuse a new password that is in the Have I Been Pwned list, under **Settings → Sign-in → Passwords**. Off by default. **Online** asks the range API and sends only the first 5 characters of the password's SHA-1; **Offline** searches a copy of the list on the server, named by `BREACHED_PASSWORDS_FILE`. Checked on password change, reset, setup links (including the welcome email), renewal at sign-in and an administrator's **Set password**. When the list cannot be reached, the tenant chooses to accept the password and record it (default) or refuse it. An optional check at sign-in requires a leaked password to be changed at the next sign-in; it never refuses or delays the sign-in. Audited as `auth.password_refused_breached`, `auth.password_breach_check_unavailable` and `auth.password_breached_at_sign_in`, without the password or any part of its hash. API contract 1.4.0.
- OpenID Connect: the device authorization grant (RFC 8628) for command-line tools, TVs and other devices without a browser. Off unless turned on per client: **Device sign-in (device authorization grant)** on the application's OpenID Connect panel (`deviceGrantEnabled`). The device calls `/oidc/device/auth` and polls `/oidc/token`; discovery lists the endpoint only while a client of the tenant has it on. The person types the code at **Sign in a device** (`/device`) after signing in. Lookup and approval go through the application's assignment and the sign-in policy, and nothing is signed in until the person presses **Approve** on a screen naming the application and showing the code. Codes are 8 letters, last 10 minutes and work once. Code entry is limited per address, per tenant and per person; a device polling faster than every 5 seconds gets `slow_down`. Audited as `oidc.device_approved`, `oidc.device_denied` and `oidc.device_refused`. Contract version 1.4.0. Migration `20261209060000_oidc_device_grant`.
- Windows sign-in (Kerberos through SPNEGO). People on a domain-joined PC are signed in with their Windows account, without a password. Off by default; set up under **Access → Identity providers → Windows sign-in**: realm, service principal, the directory source the accounts come from, matching by `sAMAccountName` or `userPrincipalName`, and an uploaded keytab. Only AES keys are kept, sealed in the vault; the console lists each key's principal, version and enctype, never the key. Browsers are asked only where an **Ask for Windows sign-in** rule in **Authentication policy** matches, typically office networks; the sign-in page tries once per tab and otherwise stays as it is. A ticket is a first factor: the policy still decides on a second one. It maps to one existing active account from the configured source; no account is created and the PAC is not read. RC4, DES and NTLM are refused. Audited as `auth.login` with `method: kerberos` and a reason code on failure, never ticket bytes; settings changes as `kerberos.settings_changed`, `kerberos.keytab_uploaded` and `kerberos.keytab_removed`, in the **Configuration changes** webhook group. API: `GET`/`PUT /api/admin/kerberos` and `PUT`/`DELETE /api/admin/kerberos/keytab`; policy rules take the outcome `kerberos`. Contract version 1.4.0. Migration `20261209170000_kerberos_sign_in`. See `docs/guides/kerberos.md`.
- Console: **Access → Identity providers** lists, adds, edits, tests and deletes upstream SAML and OIDC identity providers, and shows the addresses to register at the provider. **Test** reads an OIDC provider's discovery document through the outbound guard, or a SAML provider's certificates; it signs nobody in. Delete removes the provider's account links, group mappings and the memberships they gave; the accounts stay. API: `GET` and `DELETE /upstreams/{id}`, `POST /upstreams/{id}/test`, `GET` and `PUT /upstreams/{id}/group-mappings`. Contract version 1.4.0.
- Group mapping for upstream identity providers: a group name or id the provider asserts is mapped to a Syntra group. At each sign-in through that provider the person is added to the mapped groups it asserts and removed from the memberships it gave and no longer asserts. Memberships added by an administrator, a group rule or another provider are not changed. Audited as `federation.group_member_added`, `federation.group_member_removed`, `federation.group_members_removed` and `access.upstream_group_mappings_changed`. Migration `20261209010000_upstream_group_mapping`.
- **Proxy** applications (forward-auth): Syntra sign-in in front of an application with no SAML, OpenID Connect or LDAP, enforced by the reverse proxy that serves it (nginx `auth_request`, Traefik `forwardAuth`, Caddy `forward_auth`). The proxy checks each request at `/api/forward-auth/<tenant>/<application>/verify` with the application's proxy secret, shown once. Signed in and assigned: `200` with `Remote-User`, `Remote-Email`, `Remote-Name` and `Remote-Groups` (names set per application). Not signed in: `401`, or a redirect to Syntra sign-in that returns to the page asked for. Not assigned: `403`. Sign-in goes through the sign-in policy and is audited as `application.launch` with `flow: forward-auth`; the cookie on the application's host is signed and lasts 60 minutes by default (5 to 1440). Signing out of Syntra, a revoked session, a deactivated account or a removed assignment ends access within 30 seconds. Off unless an active Proxy application exists. The application's page has copyable nginx, Traefik and Caddy configuration. Untested against real proxies. See `docs/guides/forward-auth.md`. API: `GET` and `PUT /applications/{id}/proxy`; saving is audited as `access.proxy_configured`. Contract version 1.4.0. Migration `20261209020000_forward_auth`.
- HR sources read over an HTTP API (`httpJson`). A person source document names the base URL, the authentication, one list request with its paging, where the records are and which values to read; authentication, paging, retries and the guarded fetch are the REST target connector's. The records go through the same column mappings, import preview, guard and apply as an SFTP feed. Choose **Source type: HTTP API** under **Sources → New HR feed**. Documents for BambooHR and Personio ship as starting points; both are Untested against the real services. The base URL must be `https://`, and the credential is stored in the vault and never returned. `GET /api/admin/person-sources/source-documents` lists the shipped documents and `POST /api/admin/person-sources/source-documents/validate` checks one. Contract version 1.4.0. Migration `20261209030000_person_source_http_transport`. See *HR source over an HTTP API* in `docs/configure.md`.
- REST API targets delete a leaver's disabled account when their connector document declares `account.delete`: the method (`DELETE` or `POST`), a path with `{{anchor}}`, the success statuses, and whether not-found means already deleted. The document also needs a readable enabled state. Before the request Syntra reads the account and sends nothing for one that is enabled, unreadable or already gone; a 404 counts as deleted only when the account list confirms it, and a timeout, a 5xx or an unlisted status is never recorded as deleted. The shipped Microsoft Entra ID document declares `DELETE /users/{id}`; the other shipped documents declare no delete. The connector builder has a **Delete accounts** editor.
- Connector service targets delete through a service that declares `delete_account`, with **Delete accounts through this service** (`deleteAccounts`, off by default) turned on. Syntra reads the service's `describe` before every delete and sends none to a service that does not list it; **Test connection** fails when `deleteAccounts` is on and the service does not declare it. Protocol 1 is unchanged. `certifyConnectorService` certifies delete when a service declares it: delete, a repeated delete, then neither read back nor listed.
- Both kinds of target start with *Delete accounts after N days inactive* empty (never) and use the same preview, *Accounts deleted* threshold and confirmation as Active Directory and Entra ID. Setting the days on a target that declares no delete, or removing the delete while the days are set, is refused with `422 ladder-delete-undeclared`. No migration.
- Governance → **Suggested rules** (role mining): an analysis of the newest complete snapshot that suggests business rules, group membership rules and application assignments from access already held by people with the same department, job title, location, employer, cost centre (singly or in pairs) or org unit. Each suggestion shows how many people match, how many already hold each resource by rule, request, direct grant, source or unexplained, and who would gain access. Thresholds (smallest group, share that holds it, holders without a rule) are set on the tab. A suggestion that would break a segregation-of-duties rule or grants a privileged resource has no **Create rule**. **Create rule** opens the existing editor prefilled and creates nothing until saved; **Dismiss** takes a reason and keeps the suggestion out of later runs until restored. Runs on **Run analysis** (`govern.manage`) and, when turned on, after every scheduled snapshot. Audited as `govern.role_mining.run_start`, `settings_update`, `suggestion_open`, `suggestion_dismiss` and `dismissal_restore`. API: `/api/admin/govern/role-mining`. Contract version 1.4.0. Migration `20261209120000_role_mining`.
- Microsoft Entra ID: the catalog records each group's kind (security, Microsoft 365, mail-enabled security, distribution) and whether it is dynamic, synced from on-premises, role-assignable or has groups as members. The rule editor and a person's access page show it.
- Microsoft Entra ID: dynamic, on-premises synced, mail-enabled security and distribution groups are never written. A grant a rule asks for is recorded `skipped` with *Cannot be granted here: &lt;reason&gt;.* and the run does not fail. A membership in one is held, never drift.
- Microsoft Entra ID: runs read holdings through nested groups. A person who holds a group through a nested group is not granted it directly, unless **Require direct membership** (`requireDirectMembership`) is on. A revoke removes only the direct membership, and the plan says *Access remains through group "&lt;name&gt;".* A person's access page lists **Held through nested groups** per account. A user whose nested read fails is skipped for that run.
- Microsoft Entra ID: the connection test reports **Change role-assignable group membership** from the token. Without `RoleManagement.ReadWrite.Directory`, a grant or revoke on a role-assignable group is recorded `refused` with that reason.
- Verified against the fake Graph only. Migration `20261209090000_entra_group_kinds`.
- `syntra` command-line client (`packages/cli`, built from the repository, not published to npm). `syntra login` stores an API token read without echo, never from an argument; `syntra whoami` shows the account, tenant, scopes and the commands they allow. Lists of people, accounts, groups, applications, targets, sources, incidents, employee work, provisioning and sync runs and change requests, with `--json`, `--limit` and `--all`. Start, follow, show, apply and cancel provisioning and sync runs, with the console's typed confirmation unless `--yes`; Stop writes on and off for a target; held changes with `--reason` and `--wait`; any other operation with `syntra api`. Exit codes: 3 refused, 4 waiting for review or approval, 5 server or network error. Certificates are always checked; `--ca-file` adds a private CA. See `docs/cli.md`.
- API: `GET /api/admin/whoami` returns the caller's account, tenant, credential and effective permissions. `GET /api/admin/change-requests` lists the caller's own change requests (the 100 newest, `?status=`). Both take an API token. Contract version 1.4.0.
- Dormant accounts. Syntra records each login's last sign-in and, per application, its last launch, at most once an hour. **Governance → Dormant accounts** sets the policy (off by default): days without a sign-in, days without opening an application, and leaving out new accounts, service accounts, break-glass accounts and members of named groups. The daily `govern.dormancy.detect` job raises `dormant_account` findings ("Jane Doe has not signed in for 120 days.") and `unused_assignment` findings ("Jane Doe has not opened Salesforce for 200 days."); each closes on the next run after the sign-in or launch. Nothing is disabled automatically. Target accounts' own sign-ins are not read and are never reported.
- Access reviews: each item shows **Last used**, **Not used since** or **Last use unknown**, reviewers can **Sort by last use**, and a new campaign can be limited to **Only dormant accounts and unused assignments**. Items flagged `unused` cannot be bulk certified.
- API: `POST /govern/dormancy/run` queues dormancy detection (`govern.manage`). `PATCH /govern/settings` takes the dormancy settings, the campaign scope takes `dormantOnly`, and `GET /api/portal/govern/reviews` takes `sort=last_used`. The contract version (`info.version`) is now 1.4.0.
- Data inventory: last sign-ins and application launches are listed, included in access bundles and erased with the account.
- SAML single logout reaches the other service providers. When a Syntra session ends, each other SAML application it signed into gets a signed LogoutRequest: over SOAP from the logout delivery queue, with the webhook retries, when the application has a **SOAP single logout URL** (`sloSoapUrl`, also read from imported metadata); otherwise through the browser, at most 8 applications and 2 minutes per sign-out. A service provider's own LogoutRequest, **Sign out** in the portal and console, an administrator revoke, a deactivation and a password reset all propagate. With no browser present, browser-only applications are recorded as skipped. Session expiry does not propagate. **Sign out of this application when the Syntra session ends** (`sloPropagate`) turns it off per application. See `docs/configure.md#saml-single-logout`.
- LogoutResponses are signed with the tenant's SAML key. When an application could not be signed out, the answer is Success with PartialLogout, and the page names the application.
- Audit actions `saml.logout_delivered`, `saml.logout_failed` and `saml.logout_skipped`. **Logout deliveries** on an application's SSO settings lists the latest 50, OIDC and SAML (`GET /api/admin/applications/{id}/logout-deliveries`). Contract version 1.4.0.
- Retention removes browser sign-outs a day past expiry (`samlLogoutChainsRemoved`).
- Migration `20261209070000_saml_slo_propagation`: `SamlConfig.sloSoapUrl` and `SamlConfig.sloPropagate` (default true), SAML columns on `LogoutDelivery` (`clientId` becomes optional), and the `SamlLogoutChain` table.
- Reports: six built-in reports under **Access → Reports**: **Who has access**, **Leavers with enabled accounts**, **Accounts with no person**, **Access review completion by reviewer**, **Privileged access holders** and **Sign-in failures and lockouts**. **Run** shows up to 5,000 rows, paged, and says when a result was truncated; **Download CSV** queues a `report` export, sealed, watermarked and expiring like any export, with cells starting `=`, `+`, `-`, `@`, a tab or a carriage return neutralised. The Governance reports need `govern.read` and follow its org-unit scope (a copy also needs `govern.export`); the sign-in report needs `audit.read`.
- Report schedules: the **Schedules** tab mails a report daily, weekly or monthly at a time in the tenant's time zone (new tenant setting, default UTC, set there by `tenant.manage`). Each recipient is a Syntra account and gets a sign-in link to a result generated under their own access and kept 72 hours; the mail carries no rows and no attachment. A recipient who is deactivated or loses the permission is stopped, and an owner who does suspends the schedule; either raises the incident **Report schedules stopped delivering**. At most 25 schedules per tenant. Audited as `report.run`, `report.open`, `report.schedule.create`, `report.schedule.update`, `report.schedule.delete`, `report.schedule.suspend`, `report.delivery.stop`, `report.deliver` and `report.time_zone.update`.
- API: `/api/admin/reports` (catalogue, options, `run`, `download`, `results/{id}`, `schedules`, `settings`). Contract version 1.4.0. Migration `20261209130000_scheduled_reports`.
- REST API targets: a shipped **GitLab** connector document for GitLab self-managed (REST API v4), marked Untested: not yet run against a real instance. With an administrator's personal access token it creates users, updates their name, renames, blocks and unblocks them, and grants and revokes direct group membership at one access level (Developer unless edited). Email is set on create only. Leavers are blocked; nothing is archived or deleted. See `docs/configure.md#gitlab`.
- Docs: setting up Atlassian Cloud and Slack as SCIM 2.0 targets, both Untested, with the points to check on the first run. GitHub organization membership and Zoom have no document; `docs/compatibility.md` says why.
- Slack and Microsoft Teams, off until turned on under **Settings → Slack and Teams** (`tenant.manage`). Slack takes a workspace ID, a bot token and a signing secret; Teams takes a Workflows URL. The token, secret and URL are stored sealed and never shown again. **Send test message** posts to the alerts channel, or to your own connected Slack account.
- Slack direct messages: approvals waiting, reminders and escalations with **Approve** and **Deny in Syntra**, requests decided, refused, cancelled or expired, and access about to end or ended. A person connects their own Slack account under **Security → Notifications → Connect Slack** (second factor from the last 10 minutes) by typing the code it shows, `/syntra link ABCD-EFGH`, in Slack within 10 minutes, then ticks **Also send to Slack**. Email still goes out. A message carries no email address.
- **Approve** in Slack makes the same decision as **Approve** in the portal, with the same checks, and is audited as `automate.request.decide` with `decidedVia: slack`. **Deny in Syntra** opens **Approvals**. A request already decided updates the message with who decided it. A refused press is answered only to that person and audited as `chat.slack_decision_refused`. Privileged changes and lifecycle approvals get a link only.
- Channel alerts: provisioning and sync runs waiting for review, privileged changes waiting for approval and new incidents go to a Slack channel and to a Teams channel, once each, from the moment the channel is set. Teams gets alerts only, with a link to Syntra.
- API: `GET /chat`, `PUT /chat/slack`, `PUT /chat/teams`, `POST /chat/test`. The two PUTs are refused in demo mode. Contract version 1.4.0. Slack and Teams are **Untested** against the real services; see `docs/guides/slack-and-teams.md`. Migration `20261209140000_chat_approvals`.
- SSH certificates for Linux servers: a new application sign-in type, **SSH certificates**. A person pastes a public key on the portal's SSH page and gets an OpenSSH user certificate from the tenant's Ed25519 SSH CA, valid for the application's maximum lifetime (8 hours by default, 24 at most) and never past the end of the access grant that gives them the application. Issuing checks the assignment and the sign-in policy, can require a second factor from the last 10 minutes, and is audited as `ssh.certificate_issued` with the principals, validity, serial and key fingerprint. An application sets the principals (templates such as `{login}@{application}`, and fixed principals), the lifetime, the allowed extensions (terminal on; port, agent and X11 forwarding off) and optional source addresses. Servers fetch the CA keys and a revoked-keys file (KRL) from `/ssh/applications/{id}/ca-keys` and `/revoked-keys` with the application's server token. **Revoke** on an account's page and on the portal revokes a certificate; deactivating or deleting the login, removing the assignment or the end of an access grant revokes its live certificates. **SSH CA** shows the CA's public keys and the `sshd_config` lines, and **Rotate SSH CA** keeps the old key trusted for 1 to 30 days. The CA's private key is sealed with the tenant's key provider and never returned. Certificates are issued from a portal session only. An SSH application with unexpired certificates cannot be deleted. Untested against a running `sshd`. Contract version 1.4.0. Migration `20261209150000_ssh_certificates`. See `docs/guides/ssh-certificates.md`.
- RADIUS server (RFC 2865, authentication only) for VPN gateways, firewalls and switch logins: a **RADIUS** application sign-in type with clients (an address or range, and its own shared secret, sealed in the vault and shown once). The user name is the login; the password is an app password, or the primary password where the application allows it. Every request goes through the sign-in policy, the bind throttle and lockout, and is audited as `radius.auth`. Optional authenticator code through Access-Challenge. Class and Filter-Id per group, Session-Timeout and Idle-Timeout. Message-Authenticator is required. PAP only: CHAP, MS-CHAP and EAP (802.1X) are rejected. No RadSec: keep the network path to the clients trusted. Its own process: `pnpm start:radius`, Compose profile `radius`, Helm `radius.enabled`. Untested against real NAS devices. See [Sign in to VPNs and network devices with RADIUS](docs/guides/radius.md).
- API contract 1.4.0: `GET`/`PUT /applications/{id}/radius` and the RADIUS client operations (`access.manage`). App password responses carry `userName`; `bindDn` is null for a RADIUS application.

### Fixed
- A login, group name, correlation key, business email or container DN containing `_` or `%` was reported as taken by another one, such as `a_a` while `ada` existed. One containing a backslash, such as `dom\ada` or `OU=Sales\,West`, was not found. Affected account creation, SCIM create and rename, account adoption and **Switch to mirrored**. Each now matches the value exactly, ignoring case.
- Creating a person warned about a namesake whose name only matched through `_` or `%`. Searches on lifecycle operations, the target catalog and the employee work queue treated `_` and `%` as wildcards. Both now match the text as typed.
- Inbound SCIM: filters, the `userName` check and the group name check match `%` and `_` in a value literally.
- Inbound SCIM: a group member id that is not a UUID answers `400 invalidValue`; it was `500`.
- Console: **Move up** and **Move down** in **Authentication policy** failed with "reorderRules must name every rule" when the policy also held federation routing rules. The order sent now includes them, unchanged.

### Changed
- Administration API: the OpenAPI document describes the response body of 424 of the 425 operations that answer with JSON; it was 76. `GET /exports/{id}/download` is still published as "a JSON object". 41 of the bodies are taken from the type the handler returns and no API test reads them yet. A status or type field lists its allowed values where the code defines a closed set; permissions and change-control classes are strings. Members that can be null or absent are published as such. Stored JSON and connector documents are published as "any value". `POST /backups/{name}/download` is published as `application/octet-stream`, `DELETE /audit/views/{id}` as `204` and `POST /exports` as `202`, as they answer. No behaviour change. `packages/cli/src/generated/api.ts` is regenerated. The API tests now fail when a handler's answer does not match its published schema.
- Upstream identity providers with **Create users** on (`createUsers`) create an account only for an email in a verified email domain. With no usable email, an unverified domain or an address already in use, the sign-in is refused and `federation.provision_refused` records `jit_email_missing`, `jit_email_unverified`, `jit_domain_not_verified` or `jit_identity_in_use`. A new account no longer takes its login as its email.
- Inbound SCIM: `startIndex` below 1 is read as 1, as RFC 7644 says; it was refused with `400`.
- Upstream identity providers: **Create an account at first sign-in** (`createUsers`) is off for a new provider; it was on. With it on, an account is created only for an email address in a verified email domain of the tenant that no account and no person already has; otherwise the sign-in is refused and `federation.provision_refused` records the reason. An existing provider keeps its setting and is held to the verified domains. An account created this way gets no welcome email: its password is at the provider.
- Microsoft Entra ID: mail-enabled security and distribution groups are no longer manageable, also with `groupScope.includeMailEnabled` on. They stay listed.
- Microsoft Entra ID: Microsoft 365 groups are listed and manageable when `groupScope.securityEnabledOnly` is off, whatever `includeMailEnabled` says.
- A service provider's LogoutRequest now ends the Syntra session the way **Sign out** does: OIDC back-channel logout is sent and refresh tokens are revoked.
- Applications that already have a single logout URL get propagated logouts after the upgrade, because `sloPropagate` defaults to true. Turn it off per application to keep the old behaviour.
- `LogoutDelivery` is pseudonymised by a data-subject erasure (it now holds a SAML NameID); it was retained as is.

### Upgrade notes
- With account creation from an upstream identity provider on, accounts are created only for an email in a verified email domain. Verify the domains under **Settings, Domains** before upgrading, or that provider creates no accounts. With no verified domain, `refreshOnLogin` also keeps every stored email.
- Migration `20261209040000_breached_passwords` adds `Tenant.breachedPasswordCheck` (`off`), `Tenant.breachedPasswordUnavailable` (`allow`) and `Tenant.breachedPasswordSignInCheck` (false). It does not rewrite existing data.
- Migration `20261209170000_kerberos_sign_in` adds the tables `KerberosConfig` and `KerberosReplay`. It does not rewrite existing data. Windows sign-in stays off until configured.
- Migration `20261209090000_entra_group_kinds` adds five columns to `Entitlement` and `TargetAccount.inheritedEntitlements`. It does not rewrite data. Refresh an Entra ID target's entitlements to fill in group kinds.
- Rules that grant role-assignable Entra groups need `RoleManagement.ReadWrite.Directory` with admin consent.
- Migration `20261209100000_dormant_accounts` adds the `UserLastSignIn` and `ApplicationUsage` tables, the dormancy settings on `GovernSettings`, and last use on `CampaignItem`. Sign-ins are counted from the upgrade; the first runs of `govern.dormancy.detect` read earlier sign-ins from the audit log. Application launches are counted from the first run.
- Migration `20261209140000_chat_approvals` adds `NotificationPreference.chat`, defaulting to false, and five tables. It does not rewrite existing data.
- Migration `20261209150000_ssh_certificates` adds the tables `SshConfig` and `SshCertificate`. It does not rewrite existing data. No SSH CA exists until one is created or the first certificate is issued.
- Migration `20261209160000_radius_interface` adds the `RadiusConfig` and `RadiusClient` tables. It does not change existing data.

## [1.28.0] - 2026-12-06

### Added
- Terraform provider, second version: `syntra_product`, `syntra_target_system`, and the `saml` and `oidc` settings of `syntra_application`. A webhook write that Change control still holds at `approval_timeout`, or whose change request could not be read during the wait, is kept in `change_request_id`; the next apply follows that request and sends no second one. A held create now ends its apply with a warning, was an error. See `terraform-provider-syntra/README.md`.
- LDAP: a bind with an expired app password is audited as expired. The application gets *invalid credentials*, the same answer as for an unknown password; the `ldap.bind` audit event records the reason `app_password_expired` and the listener logs `ldap bind failed: app password expired`. **Expires** offers **Never**, **In 30 days**, **In 90 days** and **In 1 year** (was **In 365 days**). The portal list and an account's page in the console show **Expires** with the date, **No expiry**, or **Expired** with the date. No migration: `AppPassword.expiresAt` shipped in `20261205040000_ldap_interface`, and no data is rewritten.
- Console: an LDAP application's page lists **Recent binds** (the 10 newest `ldap.bind` events: time, login, address, result) with a link to **Activity** filtered to them, and **Blocked now** (the logins and addresses the bind throttle is refusing, with the time each block lifts). Read-only, with `audit.read`. `/admin/activity?tab=all` accepts `action`, `target` and `outcome` in the link.
- API: `GET /applications/{id}/ldap/activity` returns an LDAP application's recent binds and current bind blocks (`audit.read`). The app password operations publish their response schemas, with `expiresAt`. The contract version (`info.version`) is now 1.2.0.
- Console search (Ctrl+K): an **Actions** group, listing only what the signed-in administrator holds the permission for. It opens the create forms for a person, group, application, target, directory source and HR feed, opens **Access explained** for a found person, and starts a run of a directory source, HR feed or target system after a **Run now** confirmation that names it. `/admin/groups?new=1` opens the **New group** form; `/admin/applications?add=catalog` and `?add=hand` open the two application forms.
- Connector documents: `lookups` turn a name an attribute holds into the target's id for it, for APIs that take a related record by id. A lookup reads a list endpoint (`{{value}}` is the name), matches the name exactly apart from case and surrounding spaces, and gives the account write `{{lookup.<name>}}`; with `create`, it makes the record when there is none. Two records with the same name fail the write. Resolved only when a create or update is applied. Used in `account.create`, `account.update` and `account.followUps`, and refused anywhere else.
- Snipe-IT: a user's department. The shipped document looks up the department named by the account's `department` attribute, creates it when Snipe-IT has none, and sends `department_id` on create and update. It reads the department back by name. The API key's account now also needs to view and create departments. An existing Snipe-IT target keeps its stored document until you load the new one; see `docs/configure.md#snipe-it`.

- Welcome email for a new Syntra login: a one-time link to choose its first password, sent to the linked person's **personal email** when the login is created in the console, through the API or by onboarding. Off by default; turn it on with **Settings → Sign-in → Passwords → Email new people a password setup link at their personal email** (`welcomeEmailEnabled`). The link expires after 72 hours. No email goes to a service account, an inactive or federated account, an account that already has a password, or one whose person has no personal email; the create response's `welcome` says which, and the skip is audited as `user.welcome_skipped`. **Send welcome email** on an account's page (`POST /api/admin/users/{id}/welcome`, refused to API tokens) sends one on request, whatever the setting. The console's **Onboard person** page now creates the login already linked to the person. Contract version 1.3.0. Migration `20261208010000_welcome_email`.

### Fixed
- Portal: the tile of an LDAP application with no launch address answered "could not be opened. Try again." It now says the application is signed in to with an app password, made under **Security → App passwords**. A tile whose application has no launch address says so and no longer says "Try again".
- Proxmox LXC: `syntra-ct-update` removed every file in `/opt/syntra` except `.env` and `docker-compose.override.yml`, so a certificate folder mounted by the override file was gone after an update and the API started without it. The updater now replaces only the top-level files and folders the release ships. After an update with an older updater, copy such files back from `/opt/syntra.prev-<version>`.

### Changed
- Proxmox LXC: `syntra-ct-update` replaces itself with the updater in the release it installs, and installs `gh` and `jq` when the container lacks them, so an older container checks a release's provenance too. A container made before this release needs its updater replaced once; see `deploy/proxmox/README.md`.

### Upgrade notes
- Migration `20261208010000_welcome_email` adds `Tenant.welcomeEmailEnabled`, defaulting to false. It does not rewrite existing data. This is the only new migration since v1.27.0.
- Existing Snipe-IT targets must reload the shipped Snipe-IT document to use department lookups; the API account needs permission to view and create departments.
- Welcome emails are off by default. Configure outbound mail before enabling the setting.

## [1.27.0] - 2026-12-05

### Security
- `pg-boss` 12.41.0 (GHSA-p8x9-v595-qp53). Syntra passes no outside input into queue options.

### Added
- Terraform provider (`terraform-provider-syntra/`), first version: groups, group membership rules, org units, applications, application assignments, claim mappings and webhook endpoints, with data sources for a group and a person. It follows a write held by Change control until it is decided. It needs Syntra 1.26.0 or later. Not on the Terraform Registry; see its README for a local build.
- A read-only LDAP listener for applications that only speak LDAP (Jenkins, Proxmox VE, Nextcloud, NAS boxes): LDAPS and StartTLS, simple bind, search with paging, people as `inetOrgPerson` and groups as `groupOfNames`. Its own process (`pnpm start:ldap`, the `ldap` Compose profile, `ldap.enabled` in the Helm chart). Applications gain the **LDAP** sign-in type with a base DN and an attribute mapping; people see only the application's assigned people. Binds take an **app password** (`sap_<id>_<secret>`) for one application, made in the portal under **Security → App passwords** after a sign-in with a second factor or, for a service account, on its page from a fresh elevation; the primary password is refused unless allowed per application. A bind checks exactly one password. Every bind goes through the sign-in policy and is audited as `ldap.bind`. Failed binds are throttled per login and application and per address, with a doubling block, apart from the account lockout; a block refuses primary passwords, and an app password still binds. All binds are limited to 600 a minute from one address (`LDAP_BIND_RATE_LIMIT_MAX`) and ten times that for a tenant (`LDAP_BIND_RATE_LIMIT_TENANT_MAX`); `AUTH_RATE_LIMIT_MAX` does not apply to the listener. Each search re-checks the bound app password, login and assignment, and closes the connection if any has ended. Filters include `>=` and `<=`; *Who am I?* is answered. A person's and a service account's app passwords are listed on their account page with **Revoke**. While a person's second-factor verification is locked, binds with their primary password are refused. Write operations are refused. See `docs/guides/ldap.md`. Migration `20261205040000_ldap_interface`.
- Console: **Search** in the header, or Ctrl+K (⌘K on a Mac), finds pages, people, accounts, groups, applications and target systems and opens the one chosen. It searches only what the signed-in administrator may read.

### Fixed
- OpenAPI: every paged list was published as `{ rows, total, page, pageSize }`, and no route returns `rows`. Each is now published with the key it returns: `users`, `persons`, `groups`, `users` for group members, and `items` for employee work and lifecycle operations. `GET /sync-runs/{id}` no longer claims a list envelope. The `Page` component is gone. The contract version (`info.version`) is now 1.1.1. No response changed.

### Changed
- Console Overview: on a wide screen **Recent activity** runs down the right from the top, beside **Needs you**, the figures and **Connected systems**.
- Console navigation: **Employee work** is the second link, under Overview. **Updates** and **Backups** are tabs of **Maintenance** (`/admin/maintenance`), and **Provisioning setup** and **Lifecycle policy** are tabs of **Lifecycle** (`/admin/lifecycle`). `/admin/updates`, `/admin/backups`, `/admin/provisioning-setup` and `/admin/lifecycle-policy` redirect. The rail has 17 links, was 19.
- Node 22.15 or later is needed (`engines.node`, was 22). The OpenTelemetry 3 packages require it. The API image already runs the latest Node 22.

## [1.26.0] - 2026-12-04

### Security
- Sessions: pages that follow a running backup, update, restore, export, sync, provisioning or import run, and provisioning receipts, also stopped counting as session activity and pause while the tab is hidden.
- Backups and Updates: an action refused for want of a recent elevation now offers **Confirm it is you**, which elevates and returns to the page.
- Email codes: concurrent wrong guesses at a sign-in email code each read the same attempt count, so a burst of parallel requests was not limited to five. Each guess now claims an attempt atomically before the code is compared, and a code is accepted once even when submitted twice at the same moment.
- CSRF: a write carrying the console session cookie was accepted from any site the browser sent the cookie from, including another tenant's subdomain. The API now refuses it (403 `cross-site-request`) when `Sec-Fetch-Site` is `cross-site` or `same-site`, or `Origin` names another host. `/saml`, `/wsfed`, `/federation`, `/oidc` and `/scim` are exempt.
- Sessions: the console's once-a-minute banner and badge polls counted as activity, so a console left open never reached its idle timeout. They no longer count, and they stop while the tab is hidden. Session activity is written at most once a minute.
- Console: the page shell (`index.html` and its scripts, served by the web container's nginx) had no Content-Security-Policy or frame protection, so the console could be framed by another site. nginx now sends the API's console CSP and `X-Frame-Options: DENY` for it; the federation paths are unchanged.
- API tokens: every unknown `syntra_pat_…` bearer token wrote an `auth.token_denied` audit event, with no limit. Unknown tokens are now limited to 10 a minute per address (then 429), and each address writes at most two such events a minute.
- Rate limits: sign-in requests refused by the per-address limit still counted towards the tenant-wide limit, so one address could lock every user of a tenant out of signing in. The tenant-wide limit now counts only requests the per-address limit let through.
- Federation and sign-in: a `next` of `/<tab>/evil.example` passed the same-origin check and a browser followed it to `evil.example`. Return targets are now resolved against a fixed origin, and control characters and backslashes are refused. The same check now applies to legacy application icon paths.
- Sign-in: a wrong second factor (authenticator code, recovery code, security key or emailed code) was refused but not counted. One sign-in now stops at the fifth wrong factor, and ten in a row for one user lock factor verification for 15 minutes, doubling up to 24 hours (`auth.factor_lockout`). A correct password does not lift the lock; **Unlock** on the account does.
- `deployment.manage` is held only in the operator tenant (the first tenant made). Other tenants' Owners could download, upload, restore and delete backups of every tenant and update the installation. Upgrading removes it from every other tenant's roles and API tokens; see [Operator tenant](docs/operate.md#operator-tenant).
- Backups: **Download**, **Upload**, **Restore** and **Delete**, and **Update** and **Roll back**, need a console session elevated in the last 10 minutes. API tokens are refused at every backup and update operation that changes something.
- OIDC: `POST /oidc/token/`, `/oidc/Token` and other case or trailing-slash variants of Syntra's own OIDC routes reached oidc-provider directly and skipped client authentication. They now answer 404. The provider's internal client secret is random per process, and a token request with an `Authorization` header that is not `Basic` (any case) is refused with `invalid_client`.
- A connection test could send a saved SCIM target's bearer token to another host. The token is now reused only for the same scheme, host and port. (#141)
- Rendering a correlation key from an attribute with a long run of `.` or `-` took quadratic time (CodeQL `js/polynomial-redos`). (#139)
- `zod` 4.6.7 (GHSA-mrhx-c7xc-m3w5) and `effect` 3.22.5 (GHSA-7589-6fvf-x4pw). (#146)
- LDAP and Active Directory connections (sources, write-back, Active Directory targets and their connection tests) now check the server's addresses before connecting and connect to the checked address. Loopback, link-local and cloud metadata addresses are refused unless `OUTBOUND_ALLOW_PRIVATE=true`; private addresses are still allowed. **A directory reached as `localhost` or `127.0.0.1` stops connecting**: set `OUTBOUND_ALLOW_PRIVATE=true`.
- `pnpm audit` reports no advisories: `fastify` 5.12.8, `nodemailer` 10.6.3, `react-router` 7.18.7, `cross-spawn` 7.1.2, `fast-uri` 4.2.4 and 3.1.9, `ip-address` 10.7.7, and `glob` 14.0.7 through `@fastify/static` 10.1.12. Development only: `vite` 8.4.1, `undici` 8.14.0, `source-map-js` 1.3.0, `minimatch` 11.0.10 through ESLint 10.16 and typescript-eslint 8.74, and `zod` 4 under `eslint-plugin-react-hooks`.

### Added
- REST API targets: a `google_service_account` sign-in for Google service accounts with domain-wide delegation. Syntra signs an RS256 JWT with the JSON key file stored as the target's credential, exchanges it at the key's `token_uri` and refreshes the token a minute before it expires. The shipped Google Workspace document uses it; set **Admin to impersonate** and save the key file as the credential. Setup steps are in `docs/configure.md`. Google Workspace is still Untested against a real tenant.
- Access requests for hours: a product's **Default duration** and **Maximum duration**, the request form's **For how long?** and an approver's shortening each take hours or days. The shortest is 1 hour. **My access** shows the time left. The holder of a grant of under 24 hours gets one email about 15 minutes before it ends, never held for the daily summary. See `docs/guides/access-for-hours.md`.
- When a target entitlement grant expires, a provisioning run on that target starts at once. Removing what an expired grant created is not held for the first-run review and does not count toward the safety thresholds; every other change in the run still is and does. A run that cannot start because another is waiting for review starts after that run is applied or cancelled, and until then the incident **Expired access not removed** names the target.
- **Grant expiry held**: when more than `grantExpiryHoldMinimum` (default 25) grants end in one pass and they are at least `sweepThresholdPercent` of the grants in force, none are ended and the console raises an incident. **End held grants** on **Requests → Expiry sweeps** (`POST /api/admin/automate/grant-expiry/release`) lets them end on the next pass.
- Demo mode: `SYNTRA_DEMO=1` refuses every outbound connection a visitor can configure (targets, directory sources, SFTP imports, webhooks, audit streams, back-channel logout, SAML metadata, upstream OIDC), whatever the private-address settings say, and answers `403 demo-mode` to break-glass, console updates, backups and restores, credential changes and new API tokens. Mail still goes to `SMTP_URL`. `deploy/demo` turns it on. See *Demo mode* in `docs/operate.md`.
- Lifecycle steps can be handed to a ticket system. When a target step waits for a person (read-back incomplete), Syntra sends one `lifecycle-step-manual` webhook for it per operation attempt, in the new **Lifecycle steps for a person** group, with the operation, joiner/mover/leaver, attempt, step, person, target, service-level deadline and console link. `POST /api/admin/lifecycle-operations/:id/steps/:stepId/outcome` with `completed` or `failed` and the ticket's `attempt` settles it as **Confirm by hand** does; repeating the same outcome changes nothing, the other outcome or an earlier attempt answers `409`. A **Lifecycle alerts** webhook group carries the failed, blocked, overdue and escalated lifecycle mails. It needs the new permission `lifecycle.steps`, granted to built-in roles that hold `provision.manage`. Guides for Jira Cloud Automation and ServiceNow, with signature checks: `docs/guides/jira-lifecycle-steps.md`, `docs/guides/servicenow-lifecycle-steps.md`.
- Connector SDK: `syntra-connector-certify --url --secret-env --scenario` certifies a connector service from a JSON scenario. Certification now also checks a create of a taken login under another action id answers `conflict`, paging one item at a time, `entitlements.members`, enable, rename and archive when declared, and refuses a timestamp from the future. The package ships its LICENSE and refuses `npm pack`/`npm publish`; `smoke:pack` installs the packed tarball and imports it.
- Targets → **Connector service**: a target connector run as your own HTTPS service, over signed JSON requests (protocol v1, `docs/connector-sdk.md`). `@syntra/connector-sdk` has the client, a server helper, a certification runner and an in-memory example. The service URL must be `https`; the shared secret is at least 32 characters. (#143)
- The console, sign-in pages and portal in French, Spanish and Brazilian Portuguese, for the strings converted so far. The new translations are machine-written and not yet reviewed by native speakers. (#144)
- `deploy/proxmox/syntra-lxc.sh` installs Syntra in a new LXC container on a Proxmox VE host, and `syntra-ct-update` updates it. (#140)
- Docs: running Syntra on more than one host (`docs/operate.md`), and two Active Directory guides: preparing a domain for Syntra, and a walkthrough from `read ECONNRESET` to a working target. (#142, #146)
- Release layout: `ops/systemd/syntra.service` runs the API as the system user `syntra` with a read-only file system and no capabilities. `syntra-install` creates the user and installs it; `SYNTRA_RUN_AS_ROOT=1` keeps the old behaviour. Console updates from such an install go through `syntra-update-request.path`. To move an existing install, see *Running the API as syntra* in `docs/operate.md`.
- API: `GET /api/admin/applications/:id`, `/applications/:id/assignments/:assignmentId`, `/applications/:id/claims/:claimId` and `/webhooks/:id` read one record by id, and answer 404 once it is removed. `POST /api/admin/applications/:id/assignments` now also returns the assignment and its `id` beside `ok`; assigning the same subject again returns the existing one. For the Terraform provider: see `docs/api-terraform-readiness.md`.
- OpenAPI: response schemas for applications, SAML and OpenID Connect settings, claim mappings, assignments, groups, org units, webhook endpoints, products and target systems. Server-set fields are `readOnly`; `bindPassword` and `rotateSecret` are `writeOnly`; a secret returned once (`clientSecret`, a webhook `secret`) carries `x-syntra-returned-once`. The seven writes Change control can hold publish the `202` answer (`HeldChange`), `409 change-approval-required`, the `X-Syntra-Change-Reason` header and `x-syntra-held-for-approval`. The contract version (`info.version`) is now 1.1.0.
- API: an API token may delete an application (`DELETE /api/admin/applications/:id`) when its account holds the new permission `access.delete` and the token's scopes name it; an empty scope list does not count. Console sessions still need a step-up, and both still type the name back. Built-in roles holding `access.manage` get `access.delete`. Migration `20261205010000_access_delete_backfill`.
- API: a held change's `202` now carries `changeRequestId`, `links.self` and a `Location` header. `GET /api/admin/change-requests/:id` lets the account that requested a change, token or person, read its status and, once applied, `objectId`. Listing and deciding held changes stay session-only.

### Changed
- A target credential may be up to 8 KiB (was 1 KiB), to hold a Google service-account key file.
- REST API targets: a `400` or `401` (or `403`) from an `oauth2` token endpoint now fails a write as `unauthorized` instead of being retried as `transient`. A `429` is `throttled` and a `5xx` is still `transient`; reads retry both.
- REST API targets: a `google_service_account` target whose **Admin to impersonate** (`auth.subject`) is not an email address, such as the shipped `{adminEmail}`, is refused on save with a 400 on `config.document.auth.subject`.
- API: access durations are minutes. Products take `defaultDurationMinutes`/`maxDurationMinutes` or `defaultDurationHours`/`maxDurationHours`; requests `requestedDurationMinutes` or `requestedDurationHours`; decisions `shortenedToMinutes` or `shortenedToHours`; delegated grants `durationMinutes` or `durationHours`. Responses carry the minutes. Migration `20261204000100_hourly_access_grants` adds the minute columns and fills them from the day columns, except on approval decisions, which are append-only.
- A deactivated group no longer holds its name, and a retired product no longer holds its slug: names are unique among active groups, slugs among products that are not retired. Reactivating a group, or bringing back a product, whose name or slug is in use answers 409 `name-taken` / `slug-taken`. Migrations `20261205020000_group_name_unique_active` and `20261205030000_product_slug_unique_unretired`.
- Activity → All events: the chain check on each page no longer reads the whole audit log. `chainValid` now comes from the latest stored verification plus a re-check of up to 1,000 events after the last checkpoint.
- Lifecycle retention now also removes webhook and back-channel logout deliveries once delivered or given up and older than *Delivered notification records: days*, and expired or consumed WebAuthn challenges. The run's report and its `lifecycle.retention.run` audit event carry `webhookDeliveriesRemoved`, `logoutDeliveriesRemoved` and `webauthnChallengesRemoved`. These rows are deleted in batches before the rest, and a `lifecycle.retention.prune` audit event records the counts removed, with outcome `failure` and the error if a batch fails.
- Lifecycle retention removes step-up attempts, federation requests (with their PKCE verifier secrets), parked SAML AuthnRequests and OIDC authorization decisions once consumed or a day past expiry, and SAML SSO sessions once ended or once their Syntra session is revoked, expired or deleted. The counts are `authAttemptsRemoved`, `federationRequestsRemoved`, `samlAuthnRequestsRemoved`, `authorizationDecisionsRemoved` and `samlSsoSessionsRemoved`.
- Lifecycle retention deletes expired OIDC artifacts (`oidcArtifactsRemoved`). Nothing deleted them before; consumed artifacts stay until they expire.
- API: `GET /api/admin/sync-runs/:id` returns its changes a page at a time (`page`, `pageSize`, default 50, at most 200) with `changeTotal` and `proposedTotal`; `POST /api/admin/sync-runs/:id/apply` takes `except` to apply all proposed changes but those named. `GET /api/admin/groups/:id/members` and the portal's `/api/portal/automate/requests`, `/grants` and `/approvals` are paged the same way and return `total`. The run, group and portal pages show a pager when there is more than one page.
- Tenant lookup by hostname is one query and is cached per process for 5 seconds. A removed hostname, or a suspended or deleted tenant, stops resolving on other API replicas within 5 seconds.
- Helm chart: `values.schema.json` checks values on `helm install`, `upgrade`, `template` and `lint`. A misspelled or unknown key (`api.replica`), a wrong type or an unknown `mail.transport` now fails with the key's path instead of being ignored.
- Updates check provenance: `syntra-update` and `syntra-ct-update` install a release only when its tarball's GitHub attestation names this repository, `release.yml` and the release's tag, checked with `gh attestation verify` before anything is unpacked. **The updaters now need GitHub CLI 2.102.0 or later**; without it they refuse, unless `SYNTRA_UPDATE_CHECKSUM_ONLY=1` is set in `shared/.env`.
- `RELEASE_TOKEN` is needed only for a private release repository. Administration → Updates works from a public one with `RELEASE_REPO` alone.
- Releases are published only once both images and the Helm chart exist; until then the GitHub release is a draft.
- Release layout: `syntra-backup`, its verify and the backup agent run with a read-only file system apart from their own backup directory. A different `SYNTRA_BACKUP_DIR`, or a `SYNTRA_BACKUP_COPY_COMMAND` that writes to a local path, needs a `ReadWritePaths=` drop-in.
- Images: the web image runs nginx 1.30 (stable) instead of 1.27; both images pin their base by digest and take Alpine's security updates at build time. The API image no longer contains npm.

### Deprecated
- API: `defaultDurationDays`, `maxDurationDays`, `requestedDurationDays`, `shortenedToDays` and `durationDays`. Still accepted until at least 2027-06-04; a request using one is answered with `Deprecation`, `Sunset` and `X-Syntra-Deprecated-Fields` headers. Responses still return the day fields, `null` where a duration is not whole days; a `null` day field sent beside minutes or hours is ignored, so a product read with `GET` can be sent back with `PUT` as it is.

### Fixed
- Grants did not end in a tenant with no expiry sweep schedule. Every grant now ends from the 5-minute background pass within 5 minutes of its end date. The nightly sweep no longer ends grants by date; it still lapses leavers' grants and flags audience changes. Migration `20261205000000_grant_expiry_hold`.
- API: a target or webhook endpoint name already in use answers 409 `name-taken`, a product slug in use 409 `slug-taken`, and a claim already mapped 409 `claim-taken`, naming the field and value. They answered 500.
- API: `GET /api/admin/targets` and `/targets/:id` return `maxContainerCreatesPerRun`, which `PATCH` accepted under `thresholds` and never returned.
- API: `/api/admin/webhooks/:id` answers 400 for an id that is not a uuid, not 500.
- Console: a page that fails to render shows **This page failed to load** with **Reload** instead of a blank screen; the rail and header stay. A tab left open across an update reloads once when it asks for a chunk the update removed.
- Console: following a link from one record to another of the same kind (a parent org unit, another run) opened the new record with the previous one's form and selection, so **Save** could rename the wrong org unit. Each record now opens fresh.
- Sign-in: a link opened while signed out, or a console page whose session expired, returns to that page and tab after signing in. The sign-in page carries it as `/login?next=…`.
- Console: the target, source, account profile, business rules, product and authentication policy editors ask **Leave without saving?** before a link to another page drops unsaved changes, and the browser asks before a reload or a closed tab. Saving a maintenance window or write stop on a target no longer reverts unsaved edits in the form above it.
- Console: the account, group, person and owner pickers on groups, applications, new accounts, account profiles, delegated tasks, emergency access, credentials and lifecycle policy search the directory as you type. They used to list only the first 100 or 200, so later records could not be chosen. Application assignments show each name from the server (`GET /api/admin/applications/{id}/assignments` returns `name`).
- Access reviews: removing access in *My reviews*, accepting a finding, skipping a revocation row, dispatching a batch and extending a campaign's due date ask in the page instead of a browser prompt. A refusal is shown in the dialog and the text typed is kept.
- Accessibility: every page has a **Skip to main content** link and one main landmark. Console pages name the browser tab (`Targets · Syntra`) and move focus to the page heading after a navigation. **Sign out** always signs out, also after the session has expired. The language picker shows on narrow screens once signed in.
- Console: dates and numbers follow the language chosen in the header, not the browser's. A contract's dates on **Move** and a campaign's due date show the stored day in every time zone, and **Onboard a person** defaults the start date to today in the reader's time zone (it was tomorrow in the evening in the Americas).
- Console: a page that cannot load says why in the chosen language (*You do not have permission to view this.*, *That record no longer exists.*), and the server's own detail still wins. Save errors on onboarding, placement, adoption, sign-in policy rules and drift findings name the record, and a provisioning run that fails to load shows the server's status and detail. Restoring a backup without a recorded key says what happens to stored secrets.
- Portal: an application opened after a second-factor check shows **Open <application>** instead of a tab the browser blocked. A tile click opens its tab straight away and fills it once the launch is approved; if the browser blocks the tab, the portal offers a link, and *Recently used* records only applications that opened.
- End-to-end tests: the keyboard checks now run in CI (`e2e/a11y.spec.ts`; they were in the opt-in visual suite), with a skip-link check and an axe scan of sign-in, the portal, the people list, a person record, the employee work queue and targets. Serious and critical axe violations fail the run.
- Web server: `/assets/` answers a missing file with 404 instead of `index.html`, caches hashed files for a year and compresses them; `index.html` is revalidated on every load.
- Console and portal: counts say *1 action*, *2 actions* through one plural rule. *Security* says how many recovery codes stopped working, and how many remain, in the chosen language. A provisioning run with exceptions says *2 people could not be processed* (was *2 persons*), and *Revoke sessions* says *1 application sign-out queued*. Counts use the chosen language's digits (*1,200 users*). A new lint rule rejects `n === 1 ? … : …` plurals in `apps/web` and `packages/ui`.
- Console: a change held for a second administrator says *Sent for approval* and where to approve it in the chosen language, and a failed request with no message from the server says *Request failed (HTTP 502)* in it too. The server's own title and detail still win.
- Settings → Credentials: a declared expiry shows the day that was typed. West of Greenwich it showed the day before.
- SAML single logout answers the service provider with `Success` when the session index matches no open SSO session, as after the session ended without a SAML logout. It was `Requester`. The browser's session cookie is cleared when it names a session that is already revoked, expired or deleted.
- `/health/ready` reported a migration as failed for ever after it was recovered with `prisma migrate resolve --rolled-back` and deployed again. Only the latest attempt of each migration now counts.
- Provision: a target write that timed out, lost its connection or failed DNS was marked failed and not retried. It is now a transient failure the run retries, and a REST create whose answer was lost is adopted on the retry.
- Active Directory: a create retried after its password or enable step failed adopted the account and left it disabled with no password. The retry now sets the password and enables it.
- SCIM targets: a server that returns fewer users per page than asked was read as having only its first page, and an empty list response without `Resources` failed the run. Every page is now read.
- SCIM targets: HTTP 429 is retried after the server's `Retry-After`; the create check asks for one `userName` instead of reading every user (servers without filters are still scanned); server messages no longer repeat the initial password or the token; anchors and group ids with `/`, `?` or `"` are sent intact.
- Reads from Entra ID, SCIM and REST targets are asked again (up to 4 times, honouring `Retry-After`) after HTTP 429, a 5xx, a timeout or a dropped connection. A throttled Entra `$batch` no longer marks all 20 users in it as unreadable.
- Active Directory: LDAP errors are classified by result code. A grant the account already held, or a revoke it no longer had, on a server whose diagnostic text differs from Samba's, failed permanently instead of counting as done.
- REST targets whose document sends the credential in the query string (`auth.type: query`) showed it in timeout, redirect and size errors. Outbound errors now show the address without its query.
- Outbound requests to administrator-supplied addresses now allow only public unicast addresses (documentation, benchmarking, reserved and IPv6 transition ranges were not refused), no longer name the private address a host resolved to, and end after three times their idle timeout even when the server keeps sending.
- Inbound SCIM: removing a member with `members[value eq "id"]`, as Entra ID and Okta send it, was refused. The member is now removed; other member filters are refused with `invalidFilter`.
- REST targets: an anchor or other path value of `.` or `..` changed which endpoint a request went to. It is now refused.
- HR feed (SFTP): a server that stopped sending mid-file held the import open with no end. Imports now fail after `timeoutMs` (default 10 minutes), the SSH handshake after `connectTimeoutMs` (default 20 seconds), and keepalives detect a dead connection.
- Active Directory targets: an account in more groups than the server's value-range limit (1,500 by default) was left out of every plan as a read failure. Its `memberOf` is now read in full. Accounts are read one page at a time instead of all at once. An objectGUID whose bytes are valid UTF-8 (at least one in 65,536) was read as text, on targets and on directory sources, and got an anchor no lookup matched. It is now read as bytes.
- Saving a connector service, SCIM or REST target with an `http://` URL failed with a 500 from the database constraint. It now answers 400 with "Use an https:// URL." on `config.baseUrl` (`config.document.baseUrl` for REST), shown on the URL field.
- Background jobs: a directory sync, HR import or provisioning job running longer than 15 minutes was retried while it was still running, and the provisioning retry recorded a skipped run on the target. These queues now expire after 6 hours, detect a dead worker by heartbeat within 5 minutes, and run one job per source or target at a time across hosts. Different tenants' sync, import, provisioning, export and delivery jobs now run side by side. See Operating Syntra → Job queues.
- Directory sync and HR import: a second delivery of a run's job reset a previewed or applied run to `running` and wrote its proposed changes again. A job now starts only a `queued` run.
- HR import: two applies of one run (a resumed apply beside the one still running, or a redelivered job) both wrote and audited each change, and a failure in one could overwrite the other's `applied`. Each change is now claimed before it is written.
- HR import: **Skip** on a change that was already applied marked it `skipped`, and no skip was audited. Only a proposed change can be skipped now (409 `change-not-proposed` otherwise), and each skip records `person_import.change_skipped`.
- Mail, webhooks and back-channel logout: two sender passes running at once (two hosts, or a retried job) sent the same message twice and could lose an attempt count. Each pass now claims its rows for 30 minutes before sending (`claimedUntil`, migration `20261202200000_delivery_claims`, adds columns only).
- Access request daily summary: a digest job retried after its 15-minute expiry ran beside the first attempt, and each recipient got the summary twice. The digest pass now claims its rows for 30 minutes before sending, like the mail outbox.
- `/health/ready` and `/metrics` were rate-limited per source address across all nodes, so a load balancer or Prometheus probing several nodes from one address got 429 and healthy nodes left rotation. Both now count per process. (#142)

## [1.25.0] - 2026-10-10

### Added
- Administration → Backups: **Change** next to *Restore points* sets the interval: every 1, 2, 3, 4, 6, 8 or 12 hours, once a day at 00:00 UTC, or off. It is kept beside the backups, survives a restore, and replaces `BACKUP_INTERVAL_HOURS` once set. API: `PUT /api/admin/backups/schedule` (`deployment.backup_schedule_changed`).

### Fixed
- Release layout: `syntra-backup-agent` kept running the release it started on after an update or rollback, so every backup recorded the old version. `syntra-update` now restarts it once the new release is ready, after any backup or restore in progress.

## [1.24.0] - 2026-10-07

### Added
- Administration → Updates: **Before you update** lists the releases an update installs with each one's notes, the database changes they make, disk space and the age of the last backup. **Update** stays off while the release files are not published or the disk has under 1 GB free. API: `GET /api/admin/update/preflight`.

## [1.23.0] - 2026-10-07

### Added
- Settings → SIEM: **Actions starting with** and **Outcome** choose which audit events a stream sends.
- Settings → SIEM → **History**: the newest 500 batches and tests per stream, with what the receiver answered. **Resend…** sends again from a date and time, an event number or the whole log, or skips to now (`audit.stream_replayed`).

### Fixed
- Release layout: `systemctl enable --now syntra-backup-agent.service` failed with "no installation config", so the backup agent could not be set to start at boot.

## [1.22.0] - 2026-10-06

### Added
- Backups: a failed backup, a failed or overdue restore test and a failed off-site copy each raise the **Backups failing** incident under Activity → Attention for `deployment.manage`, and are published on `/metrics` with four new Prometheus alerts.
- Restore tests: every 7 days (`BACKUP_VERIFY_EVERY_DAYS`), and from **Test** on any backup, the agent restores a backup into a scratch database, counts what arrived and drops it. A pass marks the backup **Tested**.
- Off-site copies to an S3-compatible bucket (`BACKUP_S3_BUCKET`: AWS S3, R2, B2, MinIO), encrypted under `BACKUP_S3_PASSPHRASE` as a `.syntra-backup` file the console can upload. **Test bucket** on the Backups page checks the settings.
- **Settings → SIEM**: stream every audit event to a SIEM, in order and with no gaps, over HTTPS (Splunk HEC, or JSON for Elastic, Datadog, Vector and others) or TLS syslog (CEF for QRadar, ArcSight and Sentinel, or JSON). Each stream shows whether it is delivering, behind or failing; **Test** sends one event. Three failures in a row raise the **SIEM export failing** incident.
- `GET /api/admin/audit/stream?after=<sequence>`: the audit log oldest first from a cursor, for a SIEM that polls with an API token.

### Changed
- Console on phones: Users (people and accounts), Groups, Target systems, Employee work and Runs show one card per row, each value labelled with its column, instead of a table that scrolls sideways. Desktop is unchanged.

## [1.21.0] - 2026-10-06

### Added
- **Administration → Backups**: restore points every hour (kept 48 hourly, 14 daily, 8 weekly), Back up now, download as a passphrase-encrypted file, upload, and restore, for `deployment.manage`. Docker Compose runs it as the new `backup` service, which holds the superuser connection the API does not.
- A restore from the console backs up the current state first, keeps the API out of the database while it runs, rolls back by itself if the restore fails, and comes back on hold until somebody resumes it.
- A running API restarts when it sees a restore, so nothing cached from before it survives.
- Helm: `backup.enabled` runs the backup agent (Deployment, Service, NetworkPolicy) for Administration → Backups. The release layout gets `syntra-backup-agent.service`, installed and left disabled.
- After `syntra-backup restore`, the installation starts on hold: sign-in and the console work, but scheduled runs, queued jobs and writes to target systems wait until somebody with `deployment.manage` selects **Resume** on the console banner. Recorded as `deployment.restore_resumed`. `ops/restore-hold.sql` does the same for Compose and Helm restores.
- `syntra-backup restore` refuses a backup taken on a newer release, and migrates an older one before the service starts.

### Changed
- Helm: the backup CronJob is replaced by the backup agent. `backup.schedule`, `backup.keep` and `backup.image` are removed; use `backup.intervalHours` and `backup.retention`. The PVC and its backups are kept.
- Console on phones: fields are 16px so iOS no longer zooms on tap, count cards sit two per row, menu links are 44px tall, and side margins are 16px. Desktop layout is unchanged.

### Fixed
- `syntra-update` and `syntra-backup restore` failed at the migration step on installs without `SHADOW_DATABASE_URL`: "The shadow database you configured appears to be the same as the main database".
- `syntra-backup restore` left the pg-boss schema from before the restore in place and created `public` owned by the superuser instead of the application role.
- After a restore rewound the audit chain, writing a governance anchor for an already-anchored sequence failed every time. The new anchor is written beside the old one, named by its hash.
- The Helm backup CronJob recorded a `null` key fingerprint on Vault Transit and AWS KMS deployments.

## [1.20.0] - 2026-10-04

### Added
- First-run setup in the browser: while no tenant exists, the API log shows a one-time link (valid 1 hour) to create the organisation and its first Owner. The bootstrap script still works; both record `tenant.created`.
- Critical incidents for insecure defaults: "Database password is a default" and "Site is not served over HTTPS".
- `scripts/quickstart.sh` and `scripts/quickstart.ps1`: secrets, `.env`, start and health check in one step, for localhost, a real domain with automatic TLS, or behind your own proxy.
- `deploy/demo` (a public demo that resets nightly) and `deploy/unraid` notes.
- Releases carry SPDX SBOMs for the tarball and both images, and signed build provenance (`gh attestation verify`).
- The Helm chart is published to `oci://ghcr.io/ssan9876/charts/syntra`.
- Docs site at https://ssan9876.github.io/syntra/ with task guides, a compatibility table and a comparison page.
- SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, issue templates, release policy and roadmap.

### Fixed
- The TLS overlay answered 502 to every request: Caddy now reaches the web container on 8080.
- The container images reported their version as `dev`.

## [1.19.1] - 2026-10-03

### Changed
- New Syntra mark, favicon, 19 console navigation icons and 20 built-in application icons. Icon keys are unchanged; tenant logos still replace the wordmark.

### Fixed
- Portal: Tasks, an open task and Reviews keep the header and navigation.

## [1.19.0] - 2026-10-03

### Added
- Password sync: a password set or reset in Syntra is written to Active Directory, then Entra ID, on targets with the setting on. Migration `20261116000000_target_sync_password`.
- Target page → Left out: leave one person out of a target, with a reason. Migration `20261118000000_target_person_exclusions`.
- Mattermost: switch users to SAML sign-in, and adopt all conflicting accounts at once.
- Applications: Add by hand sets up SAML or OIDC sign-in in the same step.
- Catalog entries for Miro, Figma, Lucid, Rocket.Chat, Box, PagerDuty, Sentry and Jenkins.
- Save as catalog entry turns any application into your own entry. Migration `20261117000000_catalog_templates`.
- Overview → Sign-in security lists administrators without a second factor, console MFA off, lockout off and no break-glass account.
- Incidents for mail going to a test server and for targets whose runs keep ending partially applied.
- Settings → Email → Send test email.
- `syntra-backup` can copy each backup off the host with `SYNTRA_BACKUP_COPY_COMMAND`.
- `ops/postgres/docker-compose.yml`: a production database stack for the single-process install.

### Changed
- `syntra-update` deletes old release downloads and refreshes the backup units from the release.
- Snipe-IT catalog entry sends the business email as the username.

### Fixed
- Unknown `/scim` and `/metrics` paths answer 404 instead of the console page.
- The pg warning "Calling client.query() when the client is already executing a query" no longer appears.

## [1.18.6] - 2026-10-03

### Added
- Dynamic groups: a membership rule on Department, Job title, Cost centre, Employer, Location, FTE and Person status. Migration `20261115000000_group_membership_rules`.
- REST API → Another application: a guided connector builder that edits any connector document as a form, validated as you type.

### Changed
- Condition editors show field names (Department) instead of paths (`contract.department`).

## [1.18.5] - 2026-10-03

### Added
- SAML: Sign the whole response, per application. Needed for Mattermost. Migration `20261114000000_saml_sign_response`.

## [1.18.4] - 2026-10-03

### Changed
- Adopt finds a person's existing account by business email when no account has the reserved name.

## [1.18.3] - 2026-10-03

### Added
- REST API connector: page-number and Link-header paging, typed values, form-encoded bodies, `find`, `enabledWhen`, `exclude`, `createsEnabled` and classified 4xx errors.
- REST API connector: OAuth2 `client_secret_basic`, extra token fields, and API keys as a query parameter.
- Shipped connector document for Mattermost users and team membership.
- Test connection shows the first accounts as the document maps them.

### Changed
- Reads retry a 429 or 5xx page up to four times, honouring `Retry-After`.

### Security
- Test connection no longer reuses a saved REST credential when the document names a different host, token URL or authentication.

## [1.18.2] - 2026-09-30

### Added
- SCIM target editor: User and Group resource paths, including lowercase `/users` and `/groups`.
- Profile mapping `%person.syntraUserId%` and `oidc_subject` mappings.

### Security
- Fastify 5.12.5 and brace-expansion 5.0.12 for high-severity advisories.

## [1.18.1] - 2026-09-27

### Fixed
- Govern no longer flags accounts, logins and grants that Syntra itself created.

## [1.18.0] - 2026-09-27

### Added
- Data deletion role and Delete permanently for inactive people. Migration `20261111000000_data_deletion_role`.
- Active Directory and Entra ID targets delete a leaver's disabled accounts after N days (new targets: 30).
- Optional daily deletion of leavers from Syntra once their accounts are deleted (Settings → Data deletion).

### Changed
- A person and their login share one email, unique per tenant.

## [1.17.0] - 2026-09-27

### Added
- Settings → Domains: verified email domains. Business emails and generated addresses must be in a verified domain.
- Every failed background job attempt logs one error line with its ids.

### Changed
- Console, API and log messages rewritten in plain words.
- A previewed run that proposes nothing no longer blocks the schedule.

### Fixed
- A failed lifecycle operation whose case was resolved leaves the attention list.

## [1.16.2] - 2026-09-26

### Added
- Incidents list what failed by name, and can be acknowledged and resolved.

### Changed
- Confirming the password for the console lands on Overview.

### Fixed
- Service accounts are no longer listed as accounts with no person.

## [1.16.1] - 2026-09-26

### Changed
- Documentation brought up to date with the code.
- Stop writes is one button until used; Entra ID targets and SAML/OIDC applications show their type by name.

## [1.16.0] - 2026-09-26

### Added
- Console Overview page and folding navigation groups.

### Changed
- Roles redesigned as a list and a record, with presets as one-click chips.
- Explanatory prose removed from the console.

## [1.15.6] - 2026-09-25

### Added
- Unlink an account from its person.

### Fixed
- SAML single logout uses the binding the service provider published.
- Editing an application no longer resets its type and visibility.

## [1.15.5] - 2026-09-25

### Fixed
- App access by org unit falls back to the linked person's org unit.
- SAML tiles with IdP-initiated sign-in off launch through the app's launch URL.

## [1.15.4] - 2026-09-25

### Added
- Correlation-key character rules per target.
- Delete, retire and reactivate an application.

### Changed
- Org unit mirroring: switch every hand-typed org unit at once.

## [1.15.3] - 2026-09-25

### Added
- Mirror org units as OUs, per target.

## [1.15.2] - 2026-09-25

### Added
- Snipe-IT user provisioning.
- One-time password link for new accounts, Send login info, and mail through Microsoft Graph (`MAIL_FROM`).
- Apply renames automatically, per target, and approve held actions after an auto-applied run.
- Run now on the target page.

### Changed
- Active Directory forces a password change at first sign-in by default.

## [1.15.1] - 2026-09-25

### Added
- Console-wide attention banner for work held for review.

### Fixed
- Onboarding completes when the target already matches; empty preview runs no longer block the target.

## [1.15.0] - 2026-09-25

### Added
- Employee work organised as Overdue, Blocked, Needs action and Waiting for verification, with saved views and bulk actions.
- Application logos: 20 built-in marks or an uploaded image. Migration `20261105010000_application_icons`.
- Portal: pinned and recent applications, categories, and a Get help link. Migration `20261105000000_tenant_support_destination`.

### Changed
- A person's page leads with one readiness answer; provisioning setup is an 8-step checklist.
- Long forms split into sections with an error summary and a save bar.

### Fixed
- Overdue work reported as on time when PostgreSQL ran outside UTC.
- A rotated OIDC client secret could disappear before it was copied.

## [1.14.4] - 2026-09-24

### Fixed
- Entra ID and SCIM: attribute updates no longer count as container moves.

## [1.14.3] - 2026-09-24

### Fixed
- Entra ID, SCIM and REST targets correlate existing accounts, so they can be adopted.
- `syntra-update` no longer fails when asked for the version already running.

## [1.14.2] - 2026-09-24

### Added
- Entra ID: User principal name domain setting.

### Fixed
- Entra ID and SCIM targets create accounts through a provisioning run.

## [1.14.1] - 2026-09-24

### Fixed
- Installing 1.14.0 with `syntra-update` or Helm failed to find the Prisma config.

## [1.14.0] - 2026-09-24

### Added
- Target write stops, session policy, tenant deletion and run cancellation.
- Helm chart.
- Change control, break-glass access, data-subject requests and the tenant-isolation probe.
- OpenAPI document, tracing, external key providers (KMS) and exports.

### Changed
- TypeScript 6 and Prisma 7.

### Security
- CodeQL redirect and parsing findings fixed; containers run without root.

## [1.13.1] - 2026-09-23

### Added
- Lifecycle cases and legal holds, maintenance windows, duplicate-person review and tenant offboarding export.
- Connector certification and Entra ID write safeguards.

## [1.13.0] - 2026-09-22

### Added
- Native Microsoft Entra ID target.
- Lifecycle policy: approvals, service levels, escalation and evidence retention.
- Prometheus alert rules (`ops/prometheus-alerts.yml`), runbooks and role presets.

### Changed
- Six migrations, including a rewrite of the TargetSystem transport check constraint.

## [1.12.0] - 2026-08-30

### Added
- Search, status filter and paging on People, Accounts and Groups.

### Changed
- `/persons`, `/users` and `/groups` responses include `total`, `page` and `pageSize`. `pageSize` above 200 is refused.

## [1.11.3] - 2026-08-30

### Changed
- Sources → HR feeds: the HR feed is labelled as one.

## [1.11.2] - 2026-08-30

### Fixed
- `syntra-update` failed with `cfg: unbound variable`, so 1.11.1 could not be installed. Replace `bin/syntra-update` by hand once, then update.

## [1.11.1] - 2026-08-30

### Fixed
- Rebuild of 1.11.0, whose build failed. Not installable; take 1.11.2.

## [1.11.0] - 2026-08-30

Not published. The changes below first install with 1.11.2.

### Added
- Sessions panel on every account, with revoke, and Where you are signed in for each person.
- OIDC token revocation, introspection and back-channel logout.
- Webhook groups for Sign-in security, Credentials and Configuration changes.
- Optional Prometheus endpoint at `/metrics`, enabled by `METRICS_TOKEN`.
- `syntra-backup` takes, verifies and restores backups, with daily and weekly timers.
- API tokens for service accounts.
- Inbound SCIM 2.0 server at `/scim/v2`.

### Changed
- Signing out notifies OIDC relying parties that have a back-channel logout endpoint.

## [1.10.0] - 2026-08-29

### Added
- Published container images, a TLS overlay and first-tenant bootstrap.

### Fixed
- A fresh install works.

## [1.9.0] - 2026-08-29

### Added
- HR feed: a delimited export over SFTP, mapped onto people and contracts, previewed before apply.

### Changed
- Directory sources became Sources, with one list of runs.
- Fields an HR feed maps can no longer be edited by hand.

## [1.8.1] - 2026-08-29

### Fixed
- A directory error containing a NUL byte left sync runs stuck at running with no error.

## [1.8.0] - 2026-08-29

### Added
- Adopt an existing directory account for a person whose account is in conflict.

## [1.7.0] - 2026-08-28

### Added
- Set a person's password on their behalf, flagged must-change.
- Edit a contract in place and an account's org unit.

### Changed
- Duplicate logins and emails are refused with 409; a likely duplicate person warns first.
- A materialised org unit container is created on the next run even when empty.

### Fixed
- Onboarding records the org unit it asked for.

## [1.6.3] - 2026-08-28

### Fixed
- A provisioning action whose error contained a NUL byte was left in flight.

## [1.6.2] - 2026-08-28

### Fixed
- Updates says why an update check failed instead of "Nothing to show".

## [1.6.1] - 2026-08-28

### Fixed
- Updates can read the release list from GitHub again.

## [1.6.0] - 2026-08-28

### Added
- Org units materialised against a target set where accounts are created. Migration `20260921000000_org_unit_container`.
- Narrower roles, and roles granted over a single org unit.
- Record screens for org units and groups.

### Fixed
- Deleting an org unit is refused while people are assigned to it.

## [1.5.0] - 2026-08-27

### Added
- Record screens for each person and account, with their own audit log.

### Changed
- Per-row controls moved from the Users tabs onto the record.

### Fixed
- Eleven background jobs that were never scheduled now run.

## [1.4.0] - 2026-08-27

### Changed
- Console redesign: 29 navigation links became 13. Retired paths redirect.

### Fixed
- Elevation no longer drops the query string; six pages no longer go blank on a response missing its collection.

## [1.3.0] - 2026-08-27

### Added
- Authentication policy conditions on device and country.
- Tenant branding: name, logo and colours.
- WS-Federation sign-in.
- Govern suggests rules from existing access.
- Sign-in screens and portal in Dutch and German.

### Fixed
- Emailed codes were offered to tenants that had them switched off.

## [1.2.0] - 2026-08-26

### Added
- Roles screen and role-management API.
- Access reviews and approval workflows managed from the console.
- Allow deletion per directory source from the console.

### Fixed
- A database transaction timeout answers 503 instead of 500.
- SAML ForceAuthn no longer loops.

### Security
- Session cookies take their Secure flag from `PUBLIC_URL`.

## [1.1.1] - 2026-08-25

### Added
- Add someone shows the DN each target would create the account at.

### Fixed
- Deletion per directory source had no console control.

## [1.1.0] - 2026-08-25

### Added
- Add someone: a person, first contract and optional login in one form.
- Delete a user or an empty org unit through directory write-back, off by default. New permission `directory.delete`.

## [1.0.4] - 2026-08-25

### Fixed
- `syntra-update` could not find release assets in GitHub's API response. First installable release.

## [1.0.3] - 2026-08-25

### Fixed
- Release tooling only. Not installable.

## [1.0.2] - 2026-08-25

### Fixed
- Release tooling only. Not published.

## [1.0.1] - 2026-08-25

### Fixed
- Release tooling only. Not published.

## [1.0.0] - 2026-08-25

Not published. The changes below first install with 1.0.4.

### Added
- First release: SCIM 2.0 target connector, compound AND/OR/NOT business rules, and the self-updater (`syntra-update`) with rollback.

[Unreleased]: https://github.com/ssan9876/syntra/compare/v1.30.0...HEAD
[1.30.0]: https://github.com/ssan9876/syntra/compare/v1.29.0...v1.30.0
[1.29.0]: https://github.com/ssan9876/syntra/compare/v1.28.0...v1.29.0
[1.28.0]: https://github.com/ssan9876/syntra/compare/v1.27.0...v1.28.0
[1.27.0]: https://github.com/ssan9876/syntra/compare/v1.26.0...v1.27.0
[1.26.0]: https://github.com/ssan9876/syntra/compare/v1.25.0...v1.26.0
[1.25.0]: https://github.com/ssan9876/syntra/compare/v1.24.0...v1.25.0
[1.24.0]: https://github.com/ssan9876/syntra/compare/v1.23.0...v1.24.0
[1.23.0]: https://github.com/ssan9876/syntra/compare/v1.22.0...v1.23.0
[1.22.0]: https://github.com/ssan9876/syntra/compare/v1.21.0...v1.22.0
[1.21.0]: https://github.com/ssan9876/syntra/compare/v1.20.0...v1.21.0
[1.20.0]: https://github.com/ssan9876/syntra/compare/v1.19.1...v1.20.0
[1.19.1]: https://github.com/ssan9876/syntra/compare/v1.19.0...v1.19.1
[1.19.0]: https://github.com/ssan9876/syntra/compare/v1.18.6...v1.19.0
[1.18.6]: https://github.com/ssan9876/syntra/compare/v1.18.5...v1.18.6
[1.18.5]: https://github.com/ssan9876/syntra/compare/v1.18.4...v1.18.5
[1.18.4]: https://github.com/ssan9876/syntra/compare/v1.18.3...v1.18.4
[1.18.3]: https://github.com/ssan9876/syntra/compare/v1.18.2...v1.18.3
[1.18.2]: https://github.com/ssan9876/syntra/compare/v1.18.1...v1.18.2
[1.18.1]: https://github.com/ssan9876/syntra/compare/v1.18.0...v1.18.1
[1.18.0]: https://github.com/ssan9876/syntra/compare/v1.17.0...v1.18.0
[1.17.0]: https://github.com/ssan9876/syntra/compare/v1.16.2...v1.17.0
[1.16.2]: https://github.com/ssan9876/syntra/compare/v1.16.1...v1.16.2
[1.16.1]: https://github.com/ssan9876/syntra/compare/v1.16.0...v1.16.1
[1.16.0]: https://github.com/ssan9876/syntra/compare/v1.15.6...v1.16.0
[1.15.6]: https://github.com/ssan9876/syntra/compare/v1.15.5...v1.15.6
[1.15.5]: https://github.com/ssan9876/syntra/compare/v1.15.4...v1.15.5
[1.15.4]: https://github.com/ssan9876/syntra/compare/v1.15.3...v1.15.4
[1.15.3]: https://github.com/ssan9876/syntra/compare/v1.15.2...v1.15.3
[1.15.2]: https://github.com/ssan9876/syntra/compare/v1.15.1...v1.15.2
[1.15.1]: https://github.com/ssan9876/syntra/compare/v1.15.0...v1.15.1
[1.15.0]: https://github.com/ssan9876/syntra/compare/v1.14.4...v1.15.0
[1.14.4]: https://github.com/ssan9876/syntra/compare/v1.14.3...v1.14.4
[1.14.3]: https://github.com/ssan9876/syntra/compare/v1.14.2...v1.14.3
[1.14.2]: https://github.com/ssan9876/syntra/compare/v1.14.1...v1.14.2
[1.14.1]: https://github.com/ssan9876/syntra/compare/v1.14.0...v1.14.1
[1.14.0]: https://github.com/ssan9876/syntra/compare/v1.13.1...v1.14.0
[1.13.1]: https://github.com/ssan9876/syntra/compare/v1.13.0...v1.13.1
[1.13.0]: https://github.com/ssan9876/syntra/compare/v1.12.0...v1.13.0
[1.12.0]: https://github.com/ssan9876/syntra/compare/v1.11.3...v1.12.0
[1.11.3]: https://github.com/ssan9876/syntra/compare/v1.11.2...v1.11.3
[1.11.2]: https://github.com/ssan9876/syntra/compare/v1.11.1...v1.11.2
[1.11.1]: https://github.com/ssan9876/syntra/compare/v1.11.0...v1.11.1
[1.11.0]: https://github.com/ssan9876/syntra/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/ssan9876/syntra/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/ssan9876/syntra/compare/v1.8.1...v1.9.0
[1.8.1]: https://github.com/ssan9876/syntra/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/ssan9876/syntra/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/ssan9876/syntra/compare/v1.6.3...v1.7.0
[1.6.3]: https://github.com/ssan9876/syntra/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/ssan9876/syntra/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/ssan9876/syntra/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/ssan9876/syntra/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/ssan9876/syntra/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/ssan9876/syntra/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/ssan9876/syntra/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/ssan9876/syntra/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/ssan9876/syntra/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/ssan9876/syntra/compare/v1.0.4...v1.1.0
[1.0.4]: https://github.com/ssan9876/syntra/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/ssan9876/syntra/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/ssan9876/syntra/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/ssan9876/syntra/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/ssan9876/syntra/releases/tag/v1.0.0
