import type { HttpConnectorDocument } from '../document.js';

/**
 * Google Workspace, through the Admin SDK Directory API.
 *
 * **Scopes:** `admin.directory.user` and `admin.directory.group.member`.
 *
 * **Sign-in** is a service account with domain-wide delegation
 * (`google_service_account`). The vault credential is the service account's
 * JSON key file. `subject` is the admin the service account acts as, and the
 * two scopes must be authorized for the key's client ID under Security > API
 * controls > Domain-wide delegation in the Google Admin console. Replace
 * `{adminEmail}`: a target is not saved with it.
 *
 * **There is no `archive`.** Suspension is what archiving means here, and it
 * is reversible.
 *
 * **There is no `delete`.** The Directory API's removal is
 * `DELETE /users/{key}`, but this document reads `suspended` as an attribute,
 * not as the enabled state a delete is checked against.
 */
export const googleWorkspaceDocument: HttpConnectorDocument = {
  name: 'Google Workspace',
  version: 1,
  baseUrl: 'https://admin.googleapis.com/admin/directory/v1',
  auth: {
    type: 'google_service_account',
    subject: '{adminEmail}',
    scopes: [
      'https://www.googleapis.com/auth/admin.directory.user',
      'https://www.googleapis.com/auth/admin.directory.group.member',
    ],
  },
  headers: {},
  failures: {
    unauthorized: [401, 403],
    notFound: [404],
    conflict: [409],
    // Google answers 429 for a rate limit and 403 for a quota one. 403 is
    // left as `unauthorized` deliberately: a quota failure retried on our
    // schedule is a quota failure repeated, and reading it as a permission
    // problem puts a human in front of it, which is what it needs.
    throttled: [429],
  },
  account: {
    list: {
      path: '/users',
      query: { customer: 'my_customer', maxResults: '500' },
      itemsAt: 'users',
      paging: { style: 'cursor', nextAt: 'nextPageToken', kind: 'token', tokenParam: 'pageToken' },
    },
    anchorAt: 'id',
    correlationAt: 'primaryEmail',
    provenance: {
      kind: 'collection',
      path: 'externalIds',
      valueAt: 'value',
      whereAt: 'type',
      whereEquals: 'organization',
    },
    fields: {
      primaryEmail: 'userPrincipalName',
      'name.fullName': 'displayName',
      'name.givenName': 'givenName',
      'name.familyName': 'familyName',
      suspended: 'suspended',
      orgUnitPath: 'orgUnitPath',
    },
    create: {
      method: 'POST',
      path: '/users',
      body: {
        primaryEmail: '{{attr.userPrincipalName}}',
        name: {
          givenName: '{{attr.givenName}}',
          familyName: '{{attr.familyName}}',
        },
        password: '{{initialPassword}}',
        changePasswordAtNextLogin: true,
        orgUnitPath: '{{attr.orgUnitPath}}',
        // The Directory API has no free-text field a connector may safely
        // claim, so the action id goes in an external id of its own type.
        // A retried create can find what the first attempt made.
        externalIds: [{ type: 'organization', value: '{{actionId}}' }],
      },
      anchorAt: 'id',
    },
    update: {
      method: 'PUT',
      path: '/users/{{anchor}}',
      body: {
        name: {
          givenName: '{{attr.givenName}}',
          familyName: '{{attr.familyName}}',
        },
        orgUnitPath: '{{attr.orgUnitPath}}',
      },
    },
    enable: {
      method: 'PUT',
      path: '/users/{{anchor}}',
      body: { suspended: false },
    },
    disable: {
      method: 'PUT',
      path: '/users/{{anchor}}',
      body: { suspended: true },
    },
    rename: {
      method: 'PUT',
      path: '/users/{{anchor}}',
      body: { primaryEmail: '{{correlationKey}}' },
    },
  },
  entitlement: {
    list: {
      path: '/groups',
      query: { customer: 'my_customer', maxResults: '200' },
      itemsAt: 'groups',
      paging: { style: 'cursor', nextAt: 'nextPageToken', kind: 'token', tokenParam: 'pageToken' },
    },
    anchorAt: 'id',
    displayNameAt: 'name',
    descriptionAt: 'description',
    type: 'group',
    members: {
      path: '/groups/{{entitlementId}}/members',
      query: { maxResults: '200' },
      itemsAt: 'members',
      paging: { style: 'cursor', nextAt: 'nextPageToken', kind: 'token', tokenParam: 'pageToken' },
      memberAnchorAt: 'id',
    },
    grant: {
      method: 'POST',
      path: '/groups/{{entitlementId}}/members',
      body: { id: '{{anchor}}', role: 'MEMBER' },
    },
    revoke: {
      method: 'DELETE',
      path: '/groups/{{entitlementId}}/members/{{anchor}}',
    },
  },
  /**
   * Google's org units are a real tree, and an account is placed in one. This
   * is what makes `container_missing` meaningful for this target rather than
   * vacuous.
   */
  container: {
    list: {
      path: '/customer/my_customer/orgunits',
      query: { type: 'all' },
      itemsAt: 'organizationUnits',
      paging: { style: 'none' },
    },
    dnAt: 'orgUnitPath',
  },
};
