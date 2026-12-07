# Compatibility

What Syntra connects to, how far each one is tested, and what it does not do.
Status comes from the code: the connector release catalog in
`packages/connectors/src/metadata.ts` and the application catalog in
`packages/core/src/access/catalog/entries.ts`.

| Status | Meaning |
|---|---|
| **Supported** | Generally available. Passes the shared certification suite, or was checked against a real system. |
| **Preview** | Works and is tested, but marked preview in the code (controlled rollout) or missing a console screen. Check runs closely before turning on automatic apply. |
| **Untested** | Built from the vendor's documentation. Not yet verified against the real service. |

Found something that works, or does not? Open an issue or a discussion on
[GitHub](https://github.com/ssan9876/syntra) and this page will be updated.

## Provisioning targets

Where Syntra creates, updates, disables and archives accounts. All five types
are adapter release 1.0.0 on the stable channel.

| Target | Status | Tested against | Known limits |
|---|---|---|---|
| Active Directory | Supported | Samba AD domain controller (`nowsci/samba-domain`, pinned) in the integration suite; a Windows domain behind HTTPS, written up in [Active Directory in practice](operate.md#active-directory-in-practice). Windows Server versions are not recorded. Runs every 15 minutes against a Windows domain controller over LDAPS in the maintainer's lab. | LDAPS or StartTLS only. The only target that places accounts in OUs and mirrors org units. A domain controller on loopback or a link-local address needs `OUTBOUND_ALLOW_PRIVATE=true` ([Directory addresses](configure.md#directory-addresses)). |
| Microsoft Entra ID (native) | Preview | A fake Microsoft Graph in the test suite. Certification is `partial`: evidence against a real tenant with direct groups is still required. `pnpm entra:validate` checks a real tenant. Runs every 15 minutes against a real tenant in the maintainer's lab (user accounts; group membership not exercised there). | Writes direct group memberships only. Reads holdings through nested groups and does not grant what they confer, unless `requireDirectMembership` is set. Dynamic, on-premises synced, mail-enabled security and distribution groups are read, never written. Role-assignable groups need `RoleManagement.ReadWrite.Directory`. No containers. Group kinds, nesting and account delete are verified against the fake Graph only. |
| SCIM 2.0 | Supported | A disposable SCIM service in the test suite, and a self-hosted SCIM 2.0 application in the maintainer's lab. | No containers. Entitlements are group memberships only. |
| REST API (connector document) | Preview | The shared certification suite. | Only what the document declares. Account delete only where the document declares `account.delete` and an enabled state; **Untested** against a real system. Containers only if the document describes them. |
| Connector service | Preview | The shared certification suite against the SDK's in-memory example service, protocol 1. | Only what the service declares. Account delete only for a target with `deleteAccounts` on and a service that declares `delete_account`; **Untested** against a real service. |

### Shipped connector documents

Starting points for a REST API target. Each is copied into the target and can
be edited there.

| System | Status | Tested against | Known limits |
|---|---|---|---|
| Snipe-IT (REST API v1) | Preview | An in-memory Snipe-IT that follows the API reference, and Snipe-IT 8.7.2 in the maintainer's lab: create, update (including job title) and SAML sign-in of the provisioned users. | Users only: no groups, permissions, departments, locations or companies. No delete or archive; leavers are deactivated. |
| Mattermost (REST API v4) | Preview | An in-memory Mattermost that follows the API v4 reference, and Mattermost 11.11.1 in the maintainer's lab: create, update, adopting existing users, and switching existing users to SAML sign-in, followed by a SAML sign-in. | Users and team membership. No channels, archive or delete. SAML sign-in switch needs Mattermost Enterprise. |
| GitLab self-managed (REST API v4) | Untested | An in-memory GitLab written from the API reference, and the shared certification suite. Not yet run against a real instance. | Users and direct group membership, all groups at one access level (Developer unless edited). Email is set on create only. No archive or delete; leavers are blocked. Deactivated and LDAP-blocked users cannot be unblocked. Not for GitLab.com. |
| Google Workspace (Admin SDK Directory API) | Untested | Unit tests against a mocked token endpoint and API. Not yet verified against a real tenant. | Signs in as a service account with domain-wide delegation (`google_service_account`). No archive: suspension only. No delete. |
| Microsoft Entra ID (document) | Preview | As REST API. | Superseded by the native connector; a document target converts in place. Declares a delete (`DELETE /users/{id}`, `204`): **Untested** against a real tenant. |

For Snipe-IT and Mattermost, the docs ask for one real create, change and
deactivate against a test instance before you turn on writes.

GitHub organization membership and Zoom have no document. GitHub's invitation
becomes a membership only when accepted and its removal is a `DELETE`; Zoom's
server-to-server OAuth needs the `account_credentials` grant, which the
`oauth2` sign-in does not send.

### SCIM services

Services set up as a SCIM 2.0 target, following
[SCIM 2.0 targets](configure.md#scim-20-targets).

| Service | Status | Tested against | Known limits |
|---|---|---|---|
| Atlassian Cloud (user provisioning API) | Untested | Not yet. Set up from Atlassian's API reference. | Removing a group member and re-enabling a user are not documented by Atlassian for the API. |
| Slack (SCIM API v2, Business+ and Enterprise) | Untested | Not yet. Set up from Slack's SCIM API reference. | Usernames at most 21 characters, no `@`. Deactivation only. Group member removal syntax differs from Slack's example. |

## Sources

Where people and accounts come from. Every run is previewed before it applies.

| Source | Status | Tested against | Known limits |
|---|---|---|---|
| LDAP directory (OpenLDAP) | Supported | `osixia/openldap:1.5.0` in the test suite, over plain LDAP, StartTLS and LDAPS. | Reads users, groups and org units. A server on loopback or a link-local address needs `OUTBOUND_ALLOW_PRIVATE=true` ([Directory addresses](configure.md#directory-addresses)). |
| Active Directory | Supported | Write-back tested against Samba AD; a Windows domain (see above). | Write-back (disable, password, delete) is off until turned on per source. |
| HR feed over SFTP | Supported | Delimited-file parsing unit-tested; host-key pinning checked against `atmoz/sftp`. | Delimited (CSV-style) exports. |
| HR source over an HTTP API (source document) | Untested | Unit tests against local fake APIs, through the guarded fetch. Not yet run against a real HR system. | One item per person with one contract. JSON only. `https://` only. See [HR source over an HTTP API](configure.md#hr-source-over-an-http-api). |
| BambooHR (custom report, API v1) | Untested | An in-memory BambooHR written from the public API reference. Not yet verified against BambooHR. | Reads one custom report; no paging. BambooHR has announced that custom reports will be replaced by datasets. |
| Personio (v1 employees, v2 token) | Untested | An in-memory Personio written from the public API reference. Not yet verified against Personio. | Pages of 100. The v2 token sent to the v1 employee list is unverified. Only the first cost centre is read. |
| Inbound SCIM 2.0 (Syntra as the SCIM server) | Untested | Built to the filters and PATCH payloads Entra ID and Okta send; those payloads are in the test suite. Not yet verified against either. | `DELETE` deactivates. Passwords and the enterprise extension are not stored. Filters cover stored attributes only, with no `gt`/`lt` on text. Bulk up to 100 operations, not atomic. No `/Me`. |

## Single sign-on protocols

| Protocol | Status | Known limits |
|---|---|---|
| SAML 2.0 identity provider | Supported | Metadata is unsigned (served over TLS). SOAP is used only to send single logout, not for sign-in or artifact resolution. |
| SAML single logout propagation | Untested | Signed LogoutRequests to the other service providers over SOAP (back-channel) or through the browser (HTTP-Redirect or HTTP-POST, at most 8 applications and 2 minutes per sign-out); signed LogoutResponse. Not yet verified against a real service provider. Not sent when a session expires, and a browser-only application is skipped when no browser is present (administrator revoke, deactivation, password reset). See [SAML single logout](configure.md#saml-single-logout). |
| OpenID Connect provider | Supported | Back-channel logout supported. Client credentials grant off unless turned on per client. Device authorization grant (RFC 8628) off unless turned on per client; **Untested** against a real device client. |
| WS-Federation (passive) | Supported | Turned on per SAML application (**Also accept WS-Federation**). Not yet verified against a real relying party. |
| LDAP (read-only, Syntra as the directory) | Untested | Built to RFC 4511, tested with the `ldapts` client and, in CI, with OpenLDAP's `ldapwhoami` and `ldapsearch`; not yet verified against Jenkins, Proxmox VE, Nextcloud or a NAS. Simple bind with an app password (primary password only when allowed per application). No SASL, no writes, no compare. Extensible filters match nothing. Search results are cached for up to 10 seconds. See [Sign in to LDAP-only applications](guides/ldap.md). |
| RADIUS (authentication) | Untested | Built to RFC 2865, tested with Syntra's own test client against the RFC's example packets; not yet verified against a real NAS (VPN gateway, firewall, switch) or FreeRADIUS's `radclient`. PAP only: CHAP, MS-CHAP and EAP are rejected, so no 802.1X Wi-Fi. Message-Authenticator required. UDP only, no RadSec, no accounting. TOTP through Access-Challenge. See [Sign in to VPNs and network devices with RADIUS](guides/radius.md). |
| SSH user certificates (OpenSSH, Syntra as the CA) | Untested | Certificates (`ssh-ed25519-cert-v01@openssh.com`, signed by an Ed25519 CA) and the revoked-keys file (KRL) are checked in the test suite with `ssh-keygen -L` and `ssh-keygen -Q`; not yet verified against a running `sshd`. User certificates only, no host certificates. Issued from a portal session only; no command-line issuing. Servers fetch revoked keys on a timer, so a revocation takes effect at their next fetch. See [SSH into Linux servers with short-lived certificates](guides/ssh-certificates.md). |
| Upstream SAML or OIDC identity provider | Preview | API only, no console form. Groups asserted upstream grant nothing. HS256 `id_token`s are refused. |
| Forward-auth (Proxy applications) | Untested | Built for nginx `auth_request`, Traefik `forwardAuth` and Caddy `forward_auth`, and tested against Syntra's own HTTP routes; not yet run behind any of the three. Identity in request headers only. A sign-out, revoked session or removed assignment at Syntra ends the proxy session within 30 seconds. One external URL (an origin, no path) per application. See [Put Syntra sign-in in front of an application with a reverse proxy](guides/forward-auth.md). |
| Upstream SAML or OIDC identity provider | Preview | Console page under **Access → Identity providers**. Group mapping and just-in-time accounts (verified email domains only) are Untested against a real provider. Sign-in routing rules are API only. HS256 `id_token`s are refused. |
| Windows sign-in (Kerberos through SPNEGO) | Untested | Checked against the Samba AD domain controller of the integration suite: a real AES256 service ticket (with PAC), MIT `curl --negotiate`, and Samba's SPNEGO client verifying Syntra's mutual-authentication reply. Not yet verified with Edge, Chrome or Firefox on a domain-joined Windows PC. AES keys only (RC4 and DES refused). NTLM refused. No constrained delegation, no PAC use, no channel bindings behind a TLS-terminating proxy. See [Windows sign-in](guides/kerberos.md). |

## Application catalog

**Applications → Add from the catalog** fills in an application's SSO
settings from a hostname or account name. Every entry links to the vendor's
own SSO page, which is authoritative. Where an application publishes SAML
metadata, importing it is more exact than a catalog entry.

| Application | Protocol | Status | Notes |
|---|---|---|---|
| Snipe-IT | SAML | Supported | Entity ID and SSO start page checked against a live instance. `username` is sent as the business email; see [Add SSO to an application](guides/sso-from-catalog.md). |
| AWS IAM Identity Center | SAML | Untested | Entity ID and ACS URL are per instance; copy both from Identity Center. Persistent Name ID. |
| Box | SAML | Untested | |
| Figma | SAML | Untested | Needs the tenant ID from Figma's SAML settings. |
| GitLab (self-managed) | OIDC | Untested | |
| Google Workspace | SAML | Untested | Google matches by primary email. |
| Grafana | OIDC | Untested | Generic OAuth provider. |
| Jenkins | SAML | Untested | SAML plugin. Enter the attribute names in the plugin. |
| Lucid | SAML | Untested | Enterprise accounts. |
| Miro | SAML | Untested | One identity provider per account; with several, register by hand. |
| Nextcloud | SAML | Untested | SSO & SAML app. |
| PagerDuty | SAML | Untested | |
| Rocket.Chat | SAML | Untested | Premium feature. Importing its SP metadata is better. |
| Salesforce | SAML | Untested | |
| Sentry (sentry.io) | SAML | Untested | Enter the attribute names under Map IdP Attributes. |
| Slack | SAML | Untested | |
| Zoom | SAML | Untested | |

### Applications without an entry

**Applications → Add by hand** takes any SAML service provider (metadata URL,
pasted metadata, or typed values) or OpenID Connect relying party. Known
requirements:

- **Mattermost** (SAML, Enterprise): turn on
  **Sign the whole response, not only the assertion**. See
  [Switch Mattermost users to SAML](guides/mattermost-saml.md).
- **FMX** (SCIM target and SSO): map `oidc_subject` to
  `%person.syntraUserId%`. See [SCIM 2.0 targets](configure.md#scim-20-targets).

## Notifications

| Service | Status | Tested against | Known limits |
|---|---|---|---|
| Slack (Web API, interactivity, slash command) | Untested | A fake Slack Web API and signed requests in the test suite. Not yet verified against a real workspace. | One workspace per organization. Approve only; refusing opens Syntra. Privileged changes and lifecycle approvals get a link. A message is not updated when the request is decided in the portal. See [Approve in Slack, get alerts in Teams](guides/slack-and-teams.md). |
| Microsoft Teams (Workflows webhook) | Untested | A recorded poster in the test suite. Not yet verified against a real channel. | Channel alerts only, with a link. No approvals and no direct messages. |

## Platform

| Component | Version |
|---|---|
| PostgreSQL | 16 |
| Node.js | 22 or later |
| Container images | `ghcr.io/ssan9876/syntra-api`, `ghcr.io/ssan9876/syntra-web` |
| Kubernetes | Helm chart in `deploy/helm/syntra` |
