import type { HttpConnectorDocument } from '../document.js';

/**
 * GitLab self-managed user accounts and group membership, through REST API v4.
 *
 * **Untested.** Written from GitLab's public API reference and tested against
 * the in-memory `FakeGitLab` only. Not yet run against a real instance.
 *
 * `{instance}` in `baseUrl` is a placeholder an administrator replaces with
 * their GitLab host, e.g. `https://gitlab.example.com/api/v4`. Use the host
 * of the instance's `external_url`: the `Link` headers GitLab pages with
 * point there, and a page pointer at another origin is refused.
 *
 * **Credential:** a personal access token with the `api` scope, of an
 * administrator (creating, blocking and listing every user needs one). Sent
 * as the `PRIVATE-TOKEN` header. GitLab.com is not a target for this
 * document: creating and blocking users there is not open to customers.
 *
 * API reference, by endpoint:
 * - Users: https://docs.gitlab.com/api/users/ ("List all users",
 *   "Retrieve a single user", "Create a user", "Modify a user").
 * - Block and unblock: https://docs.gitlab.com/api/user_moderation/
 *   ("Block a user", "Unblock a user").
 * - Group members: https://docs.gitlab.com/api/group_members/ (list direct
 *   members, add a member, remove a member).
 * - Groups: https://docs.gitlab.com/api/groups/ ("List groups").
 * - Paging: https://docs.gitlab.com/api/rest/ (offset and keyset pagination,
 *   `Link` header; `per_page` at most 100).
 *
 * **Users are read with keyset paging** (`pagination=keyset`, `order_by=id`,
 * `sort=asc`), following the `Link` header. GitLab 17.0 and later refuse
 * offset paging past 50,000 users. `humans=true` leaves out bots and
 * internal users.
 *
 * **Enabled state is `state`.** `active` is enabled; `blocked`,
 * `deactivated`, `ldap_blocked`, `banned` and `blocked_pending_approval` all
 * read as disabled. Disable is `POST /users/{id}/block`, enable is
 * `POST /users/{id}/unblock`. GitLab answers `403` to unblocking a user that
 * is `deactivated` or `ldap_blocked`.
 *
 * **`note` is Syntra's.** A create writes its action id into the user's
 * administrator note, so a retried create adopts only the user it made.
 * Updates never touch it. An instance that keeps its own administrator notes
 * should point `provenance.path` and the create body at another field first.
 *
 * **Email is set on create only.** GitLab changes a primary email only to an
 * address already added to the user as a secondary one, so the update leaves
 * `email` out.
 *
 * **Groups are the entitlements, at one access level.** Granting adds the
 * user as a direct member with `access_level` 30 (Developer); change the
 * number in `entitlement.grant` for another role. Every group this target
 * manages gets the same level. Revoking removes the direct membership with
 * `skip_subresources=true`, so the user's direct memberships of subgroups and
 * projects stay. Memberships are read from the direct members list; inherited
 * ones are not counted.
 *
 * **There is no archive and no delete.** A leaver is blocked.
 */
export const gitlabDocument: HttpConnectorDocument = {
  name: 'GitLab',
  version: 1,
  baseUrl: 'https://{instance}/api/v4',
  auth: { type: 'header', header: 'PRIVATE-TOKEN', prefix: '' },
  headers: { 'User-Agent': 'Syntra-Provisioning/1' },
  failures: {
    unauthorized: [401, 403],
    notFound: [404],
    conflict: [409],
    throttled: [429],
    // GitLab answers `{"message": "Username has already been taken"}` with
    // 409, and `{"message": {"email": ["..."]}}` with 400 for a model
    // validation.
    error: {
      messageAt: 'message',
      conflictWhen: ['has already been taken', 'already exists'],
      notFoundWhen: ['not found'],
    },
  },
  account: {
    list: {
      path: '/users',
      query: { pagination: 'keyset', order_by: 'id', sort: 'asc', per_page: '100', humans: 'true' },
      paging: { style: 'link' },
    },
    anchorAt: 'id',
    correlationAt: 'username',
    provenance: { kind: 'scalar', path: 'note' },
    fields: {
      username: 'userName',
      name: 'displayName',
      email: 'mail',
    },
    enabledWhen: { at: 'state', equals: 'active' },
    exclude: [{ at: 'bot', equals: 'true' }],
    // `username` is an exact match ("Get a single user with a specific
    // username"); the answer is a list of at most one.
    find: { path: '/users', query: { username: '{{correlationKey}}' } },
    // An administrator's create makes an active user; a pre-hire is created
    // and then blocked.
    createsEnabled: true,
    read: { path: '/users/{{anchor}}' },
    create: {
      method: 'POST',
      path: '/users',
      body: {
        username: '{{correlationKey}}',
        name: '{{attr.displayName}}',
        email: '{{attr.mail}}',
        password: '{{initialPassword}}',
        skip_confirmation: true,
        note: '{{actionId}}',
      },
      anchorAt: 'id',
    },
    update: {
      method: 'PUT',
      path: '/users/{{anchor}}',
      body: { name: '{{attr.displayName}}' },
    },
    rename: {
      method: 'PUT',
      path: '/users/{{anchor}}',
      body: { username: '{{correlationKey}}' },
    },
    enable: { method: 'POST', path: '/users/{{anchor}}/unblock' },
    disable: { method: 'POST', path: '/users/{{anchor}}/block' },
  },
  entitlement: {
    list: {
      path: '/groups',
      query: { all_available: 'true', order_by: 'id', sort: 'asc', per_page: '100' },
      paging: { style: 'link' },
    },
    anchorAt: 'id',
    displayNameAt: 'full_path',
    descriptionAt: 'description',
    type: 'group',
    members: {
      path: '/groups/{{entitlementId}}/members',
      query: { per_page: '100' },
      paging: { style: 'link' },
      memberAnchorAt: 'id',
    },
    grant: {
      method: 'POST',
      path: '/groups/{{entitlementId}}/members',
      body: { user_id: '{{anchor|number}}', access_level: 30 },
    },
    revoke: {
      method: 'DELETE',
      path: '/groups/{{entitlementId}}/members/{{anchor}}',
      query: { skip_subresources: 'true' },
    },
  },
};
