import { z } from 'zod';

/**
 * What the routes in `credentials.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /credentials`. */
export const getCredentialsResponse = z.object({
  alertDays: z.array(z.number().int()),
  items: z.array(z.object({
    key: z.string(),
    kind: z.string(),
    label: z.string(),
    subject: z.object({
      type: z.string(),
      id: uuid,
      name: z.string(),
      href: z.string(),
    }),
    expiresAt: timestamp.nullable(),
    expirySource: z.string(),
    alertable: z.boolean(),
    lastRotatedAt: timestamp.nullable(),
    ownerUserId: uuid.nullable(),
    ownerName: z.string().nullable(),
    note: z.string().nullable(),
    declaredExpiresAt: timestamp.nullable(),
    discovery: z.object({ status: z.string(), message: z.string().nullable(), at: timestamp.nullable(), expiresAt: timestamp.nullable() }).nullable(),
    status: z.string(),
    daysRemaining: z.number().int().nullable(),
    rotation: z.object({
      systemKind: z.string(),
      systemId: uuid,
    }).nullable(),
    openRotation: z.object({
      id: uuid,
      systemKind: z.string(),
      systemId: uuid,
      credentialKey: z.string(),
      status: z.string(),
      reason: z.string().nullable(),
      newExpiresAt: timestamp.nullable(),
      stagedByUserId: uuid.nullable(),
      stagedAt: timestamp,
      verifiedAt: timestamp.nullable(),
      verificationOk: z.boolean().nullable(),
      verificationMessage: z.string().nullable(),
      cutOverAt: timestamp.nullable(),
      cutOverByUserId: z.string().nullable(),
      completedAt: timestamp.nullable(),
      completedByUserId: z.string().nullable(),
      closedAt: timestamp.nullable(),
      closedByUserId: z.string().nullable(),
      overlapActive: z.boolean(),
      evidence: z.unknown(),
    }).nullable(),
  })),
});

/** `PATCH /credentials/:key`. */
export const patchCredentialsByKeyResponse = z.object({
  key: z.string(),
  kind: z.string(),
  label: z.string(),
  subject: z.object({
    type: z.string(),
    id: uuid,
    name: z.string(),
    href: z.string(),
  }),
  expiresAt: timestamp,
  expirySource: z.string(),
  alertable: z.boolean(),
  lastRotatedAt: timestamp,
  ownerUserId: uuid,
  ownerName: z.string(),
  note: z.string().nullable(),
  declaredExpiresAt: timestamp,
  discovery: z.object({ status: z.string(), message: z.string().nullable(), at: timestamp.nullable(), expiresAt: timestamp.nullable() }).nullable(),
  status: z.string(),
  daysRemaining: z.number().int(),
  rotation: z.object({
    systemKind: z.string(),
    systemId: uuid,
  }),
});

/** `POST /credentials/scan`. */
export const postCredentialsScanResponse = z.object({
  discovered: z.number().int(),
  alertsRaised: z.number().int(),
  mailsQueued: z.number().int(),
  expired: z.number().int(),
  expiring: z.number().int(),
  unknown: z.number().int(),
});

/** `GET /credentials/rotations`. */
export const getCredentialsRotationsResponse = z.object({
  rotations: z.array(z.object({
    id: uuid,
    systemKind: z.string(),
    systemId: uuid,
    credentialKey: z.string(),
    status: z.string(),
    reason: z.string().nullable(),
    newExpiresAt: timestamp.nullable(),
    stagedByUserId: uuid.nullable(),
    stagedAt: timestamp,
    verifiedAt: timestamp.nullable(),
    verificationOk: z.boolean().nullable(),
    verificationMessage: z.string().nullable(),
    cutOverAt: timestamp.nullable(),
    cutOverByUserId: uuid.nullable(),
    completedAt: timestamp.nullable(),
    completedByUserId: uuid.nullable(),
    closedAt: timestamp.nullable(),
    closedByUserId: z.string().nullable(),
    overlapActive: z.boolean(),
    evidence: z.unknown(),
  })),
});

/** `POST /credentials/rotations`. */
export const postCredentialsRotationsResponse = z.object({
  id: uuid,
  systemKind: z.string(),
  systemId: uuid,
  credentialKey: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  newExpiresAt: timestamp.nullable(),
  stagedByUserId: uuid.nullable(),
  stagedAt: timestamp,
  verifiedAt: timestamp.nullable(),
  verificationOk: z.boolean().nullable(),
  verificationMessage: z.string().nullable(),
  cutOverAt: timestamp.nullable(),
  cutOverByUserId: z.string().nullable(),
  completedAt: timestamp.nullable(),
  completedByUserId: z.string().nullable(),
  closedAt: timestamp.nullable(),
  closedByUserId: z.string().nullable(),
  overlapActive: z.boolean(),
  evidence: z.unknown(),
});

/** `POST /credentials/rotations/:id/verify`. */
export const postCredentialsRotationsByIdVerifyResponse = z.object({
  id: uuid,
  systemKind: z.string(),
  systemId: uuid,
  credentialKey: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  newExpiresAt: timestamp.nullable(),
  stagedByUserId: uuid.nullable(),
  stagedAt: timestamp,
  verifiedAt: timestamp.nullable(),
  verificationOk: z.boolean().nullable(),
  verificationMessage: z.string().nullable(),
  cutOverAt: timestamp.nullable(),
  cutOverByUserId: z.string().nullable(),
  completedAt: timestamp.nullable(),
  completedByUserId: z.string().nullable(),
  closedAt: timestamp.nullable(),
  closedByUserId: z.string().nullable(),
  overlapActive: z.boolean(),
  evidence: z.unknown(),
});

/** `POST /credentials/rotations/:id/cutover`. */
export const postCredentialsRotationsByIdCutoverResponse = z.object({
  id: uuid,
  systemKind: z.string(),
  systemId: uuid,
  credentialKey: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  newExpiresAt: timestamp.nullable(),
  stagedByUserId: uuid.nullable(),
  stagedAt: timestamp,
  verifiedAt: timestamp.nullable(),
  verificationOk: z.boolean().nullable(),
  verificationMessage: z.string().nullable(),
  cutOverAt: timestamp.nullable(),
  cutOverByUserId: uuid.nullable(),
  completedAt: timestamp.nullable(),
  completedByUserId: z.string().nullable(),
  closedAt: timestamp.nullable(),
  closedByUserId: z.string().nullable(),
  overlapActive: z.boolean(),
  evidence: z.unknown(),
});

/** `POST /credentials/rotations/:id/complete`. */
export const postCredentialsRotationsByIdCompleteResponse = z.object({
  id: uuid,
  systemKind: z.string(),
  systemId: uuid,
  credentialKey: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  newExpiresAt: timestamp.nullable(),
  stagedByUserId: uuid.nullable(),
  stagedAt: timestamp,
  verifiedAt: timestamp.nullable(),
  verificationOk: z.boolean().nullable(),
  verificationMessage: z.string().nullable(),
  cutOverAt: timestamp.nullable(),
  cutOverByUserId: uuid.nullable(),
  completedAt: timestamp.nullable(),
  completedByUserId: uuid.nullable(),
  closedAt: timestamp.nullable(),
  closedByUserId: z.string().nullable(),
  overlapActive: z.boolean(),
  evidence: z.unknown(),
});

/** `POST /credentials/rotations/:id/cancel`. */
export const postCredentialsRotationsByIdCancelResponse = z.object({
  id: uuid,
  systemKind: z.string(),
  systemId: uuid,
  credentialKey: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  newExpiresAt: timestamp.nullable(),
  stagedByUserId: uuid.nullable(),
  stagedAt: timestamp,
  verifiedAt: timestamp.nullable(),
  verificationOk: z.boolean().nullable(),
  verificationMessage: z.string().nullable(),
  cutOverAt: timestamp.nullable(),
  cutOverByUserId: z.string().nullable(),
  completedAt: timestamp.nullable(),
  completedByUserId: z.string().nullable(),
  closedAt: timestamp.nullable(),
  closedByUserId: uuid.nullable(),
  overlapActive: z.boolean(),
  evidence: z.unknown(),
});

/** `GET /security-notifications`. */
export const getSecurityNotificationsResponse = z.object({
  emailCategories: z.array(z.unknown()),
  alertDays: z.array(z.number().int()),
  categories: z.array(z.object({
    key: z.string(),
    label: z.string(),
    description: z.string(),
    actions: z.array(z.string()),
    emailEnabled: z.boolean(),
  })),
});

/** `PUT /security-notifications`. */
export const putSecurityNotificationsResponse = z.object({
  emailCategories: z.array(z.string()),
  alertDays: z.array(z.number().int()),
});
