# Guides

Each guide is one task, start to finish, with the console's own labels. They
assume Syntra is installed and you can open **Administration**. Settings and
background are in [Configure](../configure.md) and [Operate](../operate.md).

| Guide | Time | You need |
|---|---|---|
| [Add SSO to an application from the catalog](sso-from-catalog.md) | 15 min | Admin access to the application |
| [Prepare Active Directory for Syntra](prepare-active-directory.md) | 30 min, plus an hour if you need a CA | A Domain Admin, root on the Syntra host |
| [Walkthrough: from `read ECONNRESET` to a working AD target](active-directory-walkthrough.md) | Reading: 20 min | Nothing: a worked example of the two AD guides |
| [Provision accounts into Active Directory](provision-active-directory.md) | 45 min | A service account with rights on one OU, LDAPS |
| [Sign in to LDAP-only applications](ldap.md) | 30 min | A TLS certificate for the listener, `access.manage` |
| [Sign in to VPNs and network devices with RADIUS](radius.md) | 30 min | The RADIUS listener, `access.manage`, `token.manage` |
| [SSH into Linux servers with short-lived certificates](ssh-certificates.md) | 30 min | Root on the servers, `access.manage` |
| [Put Syntra sign-in in front of an application with a reverse proxy](forward-auth.md) | 30 min | nginx, Traefik or Caddy in front of the application, `access.manage` |
| [Windows sign-in (Kerberos)](kerberos.md) | 30 min | A Domain Admin, an AD directory source, `access.manage` |
| [Switch existing Mattermost users to SAML sign-in](mattermost-saml.md) | 30 min | A Mattermost target, Mattermost Enterprise |
| [Leave one person out of a target](leave-person-out.md) | 5 min | `provision.manage` |
| [Grant access for hours](access-for-hours.md) | 10 min | `automate.manage` |
| [Approve in Slack, get alerts in Teams](slack-and-teams.md) | 20 min | `tenant.manage`, a Slack app or a Teams workflow |
| [Run your first access review](first-access-review.md) | 20 min, plus the review period | People with managers or owners recorded |
| [Back up Syntra and copy backups off the host](backups-off-host.md) | 20 min | The release layout, root on the host |
| [Hand lifecycle steps to Jira](jira-lifecycle-steps.md) | 45 min | Jira Cloud Automation, a host for a small relay |
| [Hand lifecycle steps to ServiceNow](servicenow-lifecycle-steps.md) | 45 min | `admin` on the ServiceNow instance |

The times are estimates for a first attempt.

## Other tasks

The [console tour](../console-guide.md) explains where to find every area.
For full administration API calls and response schemas, use the live
`/api/openapi.json` document on your installation; the
[API configuration reference](../configure.md#the-administration-api)
explains authentication, paging and errors. The API definition is generated
from the routes and checked in CI.

For setup and day-to-day console tasks without a dedicated walkthrough, use
these entry points:

| Task | Console area or reference |
|---|---|
| Add people and accounts, import CSV, manage groups and org units | **Directory**; [console tour](../console-guide.md) |
| Configure SAML, OIDC or WS-Federation sign-in | **Access → Applications**; [SSO guide](sso-from-catalog.md), [configuration](../configure.md#access-signing-in-second-factors-and-policy) |
| Connect sources and review synchronization | **Connected systems → Sources**; [configuration](../configure.md#connecting-a-directory-source) |
| Provision accounts and control assignments | **Connected systems → Targets**, **Business rules**, **Assignments**; [configuration](../configure.md#connectors-provisioning-into-target-systems) |
| Manage joiners, movers, leavers, approvals and service levels | **Lifecycle / Employee work**; [operations](../operate.md#work-held-for-review) |
| Review access, investigate audit events, or export evidence | **Governance** and **Activity**; [operations](../operate.md#audit-search) |
| Change sign-in policy, branding, credentials, or mail | **Settings**; [configuration](../configure.md) |
| Handle backups, restore, updates, and service health | **Operations**; [runbooks](../operate.md#runbooks) |

These procedures depend on the permissions assigned to the signed-in
administrator. A missing action may be hidden by role-based access control;
ask a tenant administrator to grant the needed role rather than using a
shared administrator account.
