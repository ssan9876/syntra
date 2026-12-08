import { z } from 'zod';

/**
 * What the routes in `users.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /users`. */
export const getUsersResponse = z.object({
  users: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    login: z.string(),
    email: z.string(),
    displayName: z.string(),
    status: z.string(),
    statusReason: z.string().nullable(),
    passwordSource: z.string(),
    passwordSourceHint: z.string().nullable(),
    kind: z.string(),
    orgUnitId: uuid.nullable(),
    personId: uuid.nullable(),
    sourceId: z.string().nullable(),
    sourceAnchor: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    locked: z.boolean(),
    effectiveOrgUnit: z.object({
      id: uuid,
      name: z.string(),
      source: z.enum(['person', 'account']),
    }).nullable(),
  })),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** `GET /directory/summary`. */
export const getDirectorySummaryResponse = z.object({
  people: z.object({
    total: z.number().int(),
    active: z.number().int(),
    withoutAccount: z.number().int(),
  }),
  accounts: z.object({
    total: z.number().int(),
    active: z.number().int(),
    locked: z.number().int(),
  }),
  groups: z.object({
    total: z.number().int(),
    fromDirectory: z.number().int(),
    inactive: z.number().int(),
  }),
});

/** `GET /groups/summary`. */
export const getGroupsSummaryResponse = z.object({
  groups: z.object({
    total: z.number().int(),
    fromDirectory: z.number().int(),
    inactive: z.number().int(),
  }),
});

/** `GET /users/unlinked`. */
export const getUsersUnlinkedResponse = z.object({
  accounts: z.array(z.object({
    id: uuid,
    login: z.string(),
    displayName: z.string(),
    email: z.string(),
    topCandidate: z.object({
      personId: uuid,
      givenName: z.string(),
      familyName: z.string(),
      rule: z.enum(['displayName', 'businessEmail', 'personalEmail']),
      hasActiveAccount: z.boolean(),
    }).nullable(),
  })),
});

/** `GET /users/:id/person-candidates`. */
export const getUsersByIdPersonCandidatesResponse = z.object({
  candidates: z.array(z.object({
    personId: uuid,
    givenName: z.string(),
    familyName: z.string(),
    rule: z.enum(['displayName', 'businessEmail', 'personalEmail']),
    hasActiveAccount: z.boolean(),
  })),
});

/** `GET /users/:id`. */
export const getUsersByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  login: z.string(),
  email: z.string(),
  displayName: z.string(),
  status: z.string(),
  statusReason: z.string().nullable(),
  passwordSource: z.string(),
  passwordSourceHint: z.string().nullable(),
  kind: z.string(),
  orgUnitId: uuid.nullable(),
  personId: uuid.nullable(),
  sourceId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  locked: z.boolean(),
  person: z.object({
    id: uuid,
    givenName: z.string(),
    familyName: z.string(),
    businessEmail: z.string().nullable(),
  }).nullable(),
  effectiveOrgUnit: z.object({
    id: uuid,
    name: z.string(),
    source: z.enum(['person', 'account']),
  }).nullable(),
});

/** `POST /users`. */
export const postUsersResponse = z.object({
  id: uuid,
  tenantId: uuid,
  login: z.string(),
  email: z.string(),
  displayName: z.string(),
  status: z.string(),
  statusReason: z.string().nullable(),
  passwordSource: z.string(),
  passwordSourceHint: z.string().nullable(),
  kind: z.string(),
  orgUnitId: uuid.nullable(),
  personId: uuid.nullable(),
  sourceId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  welcome: z.object({
    sent: z.boolean(),
    message: z.string(),
    expiresAt: timestamp.optional(),
    reason: z.string().optional(),
  }).optional(),
});

/** `POST /users/:id/deactivate`. */
export const postUsersByIdDeactivateResponse = z.object({
  id: uuid,
  tenantId: uuid,
  login: z.string(),
  email: z.string(),
  displayName: z.string(),
  status: z.string(),
  statusReason: z.string().nullable(),
  passwordSource: z.string(),
  passwordSourceHint: z.string().nullable(),
  kind: z.string(),
  orgUnitId: z.string().nullable(),
  personId: uuid.nullable(),
  sourceId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `PATCH /users/:id`. */
export const patchUsersByIdResponse = z.object({
  id: uuid,
  passwordSource: z.string(),
  passwordSourceHint: z.string().nullable(),
  kind: z.string(),
});

/** `POST /users/:id/password-setup`. */
export const postUsersByIdPasswordSetupResponse = z.object({
  url: z.string(),
  expiresAt: timestamp,
});

/** `POST /users/:id/welcome`. */
export const postUsersByIdWelcomeResponse = z.object({
  sent: z.boolean(),
  message: z.string(),
  expiresAt: timestamp.optional(),
  reason: z.enum(['inactive', 'disabled', 'not_found', 'service_account', 'not_local', 'has_password', 'no_person', 'no_personal_email']).optional(),
});

/** `DELETE /users/:id/factors/:type`. */
export const deleteUsersByIdFactorsByTypeResponse = z.object({
  recoveryCodesRevoked: z.number().int(),
});

/** `PATCH /users/:id/details`. */
export const patchUsersByIdDetailsResponse = z.object({
  id: uuid,
  login: z.string(),
  displayName: z.string(),
  email: z.string(),
  orgUnitId: uuid.nullable(),
});

/** `POST /users/:id/password`. */
export const postUsersByIdPasswordResponse = z.object({
  sessionsRevoked: z.number().int(),
  mustChange: z.boolean(),
  targets: z.array(z.object({
    targetName: z.string(),
    result: z.enum(['failed', 'skipped', 'synced']),
    message: z.string(),
  })),
});

/** `POST /users/:id/reactivate`. */
export const postUsersByIdReactivateResponse = z.object({
  tenantId: z.string(),
  id: z.string(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  kind: z.string(),
  statusReason: z.string().nullable(),
  sourceId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
  login: z.string(),
  email: z.string(),
  displayName: z.string(),
  passwordSource: z.string(),
  passwordSourceHint: z.string().nullable(),
  orgUnitId: z.string().nullable(),
  personId: z.string().nullable(),
});

/** `POST /users/:id/unlock`. */
export const postUsersByIdUnlockResponse = z.object({
  tenantId: z.string(),
  id: z.string(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  kind: z.string(),
  statusReason: z.string().nullable(),
  sourceId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
  login: z.string(),
  email: z.string(),
  displayName: z.string(),
  passwordSource: z.string(),
  passwordSourceHint: z.string().nullable(),
  orgUnitId: z.string().nullable(),
  personId: z.string().nullable(),
});
