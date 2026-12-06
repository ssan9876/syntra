import type { HttpConnectorDocument } from '../document.js';

/**
 * Snipe-IT user accounts, through the REST API v1.
 *
 * `{instance}` in `baseUrl` is a placeholder an administrator replaces with
 * their own Snipe-IT host, e.g. `https://assets.example.com/api/v1`.
 *
 * **Credential:** a Personal API key (Snipe-IT → your user menu → Manage API
 * Keys → Create New Token) of an account allowed to view, create and edit
 * users. Sent as `Authorization: Bearer <key>`.
 *
 * **Users, and their department.** No groups, locations or companies.
 * Snipe-IT takes a department by numeric id, so `lookups.department` finds
 * the department named by the account's `department` attribute (creating it
 * when there is none) and the writes send its id as `department_id`. That
 * needs the API key's account to view and create departments too. A person
 * with no department sends no `department_id`, which leaves Snipe-IT's as it
 * is rather than clearing it.
 *
 * **Snipe-IT answers `200 OK` to a refused request**, with
 * `{"status":"error","messages":...}` in the body. `failures.body` is what
 * makes a taken username a `conflict` and a vanished user `not_found` rather
 * than a success nobody can find afterwards.
 *
 * **`employee_num` is Syntra's.** A create writes its action id there, so a
 * retried create can find the account the first attempt made; updates never
 * touch it. An organisation already using employee numbers in Snipe-IT
 * should change `provenance.path` and the create body to a field it does not
 * use before creating anyone.
 *
 * **There is no `archive` and no delete.** Snipe-IT keeps a user's asset
 * history; a leaver is deactivated (`activated: false`, "can log in" off),
 * which is reversible.
 *
 * **The `User-Agent` is not decoration.** Instances behind Cloudflare refuse
 * requests with no or a default bot user agent (error 1010), and Node sends
 * none.
 */
export const snipeItDocument: HttpConnectorDocument = {
  name: 'Snipe-IT',
  version: 1,
  baseUrl: 'https://{instance}/api/v1',
  auth: { type: 'bearer' },
  headers: {
    // `Accept: application/json` on every request and `Content-Type:
    // application/json` on every request with a body are sent by the
    // connector itself.
    'User-Agent': 'Syntra-Provisioning/1',
  },
  failures: {
    unauthorized: [401, 403],
    notFound: [404],
    conflict: [409],
    // Snipe-IT's API throttle (120 requests a minute by default) answers 429.
    throttled: [429],
    body: {
      at: 'status',
      equals: 'error',
      messageAt: 'messages',
      // Laravel's unique-rule message: "The username has already been taken."
      conflictWhen: ['already been taken'],
      // "User not found" / "... does not exist", answered with 200 as well.
      notFoundWhen: ['not found', 'does not exist'],
    },
  },
  // Snipe-IT's SAML login matches the assertion's NameID against `username`,
  // and the NameID Syntra's IdP sends is the person's email address -- so the
  // username has to be able to BE one. `%person.businessEmail%` as the
  // profile's account-name template then gives SSO with no mapping at all.
  // 191 is the width of Snipe-IT's `users.username` column (Laravel's
  // utf8mb4 index limit), tighter than an address's own 254.
  naming: { allow: 'email', maxLength: 191 },
  account: {
    list: {
      path: '/users',
      // Ordered by id so an offset walk sees a stable sequence.
      query: { sort: 'id', order: 'asc' },
      itemsAt: 'rows',
      // `total` is declared because Snipe-IT caps `limit` at its own
      // `max_results` setting without saying so; see `totalAt`.
      paging: { style: 'offset', limitParam: 'limit', offsetParam: 'offset', pageSize: 500, totalAt: 'total' },
    },
    anchorAt: 'id',
    correlationAt: 'username',
    provenance: { kind: 'scalar', path: 'employee_num' },
    fields: {
      username: 'userName',
      first_name: 'givenName',
      last_name: 'familyName',
      email: 'mail',
      jobtitle: 'title',
      // `{"id": 7, "name": "Nursing"}`, HTML-escaped like every name Snipe-IT
      // answers with.
      'department.name': 'department',
      activated: 'enabled',
    },
    read: { path: '/users/{{anchor}}' },
    create: {
      method: 'POST',
      path: '/users',
      body: {
        first_name: '{{attr.givenName}}',
        last_name: '{{attr.familyName}}',
        username: '{{correlationKey}}',
        email: '{{attr.mail}}',
        jobtitle: '{{attr.title}}',
        department_id: '{{lookup.department|number}}',
        // Snipe-IT requires both on create.
        password: '{{initialPassword}}',
        password_confirmation: '{{initialPassword}}',
        activated: '{{enabled}}',
        employee_num: '{{actionId}}',
      },
      anchorAt: 'payload.id',
    },
    update: {
      method: 'PATCH',
      path: '/users/{{anchor}}',
      body: {
        first_name: '{{attr.givenName}}',
        last_name: '{{attr.familyName}}',
        email: '{{attr.mail}}',
        jobtitle: '{{attr.title}}',
        department_id: '{{lookup.department|number}}',
      },
    },
    enable: {
      method: 'PATCH',
      path: '/users/{{anchor}}',
      body: { activated: true },
    },
    disable: {
      method: 'PATCH',
      path: '/users/{{anchor}}',
      body: { activated: false },
    },
    rename: {
      method: 'PATCH',
      path: '/users/{{anchor}}',
      body: { username: '{{correlationKey}}' },
    },
  },
  lookups: {
    department: {
      attribute: 'department',
      list: {
        path: '/departments',
        // `search` narrows the read; the exact name is still compared here.
        query: { search: '{{value}}', sort: 'id', order: 'asc' },
        itemsAt: 'rows',
        paging: { style: 'offset', limitParam: 'limit', offsetParam: 'offset', pageSize: 500, totalAt: 'total' },
      },
      nameAt: 'name',
      idAt: 'id',
      htmlEscaped: true,
      create: {
        method: 'POST',
        path: '/departments',
        body: { name: '{{value}}' },
        anchorAt: 'payload.id',
      },
    },
  },
};
