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
    kind: z.enum(['target_secret', 'source_secret', 'person_source_secret', 'person_source_host_key', 'upstream_client_secret', 'upstream_certificate', 'saml_sp_certificate', 'signing_key', 'api_token', 'webhook_secret', 'oidc_client_secret']),
    label: z.string(),
    subject: z.object({
      type: z.string(),
      id: uuid,
      name: z.string(),
      href: z.string().nullable(),
    }),
    expiresAt: timestamp.nullable(),
    expirySource: z.enum(['unknown', 'certificate', 'issued', 'discovered', 'declared', 'none']),
    alertable: z.boolean(),
    lastRotatedAt: timestamp.nullable(),
    ownerUserId: uuid.nullable(),
    ownerName: z.string().nullable(),
    note: z.string().nullable(),
    declaredExpiresAt: timestamp.nullable(),
    discovery: z.object({
      status: z.string(),
      message: z.string().nullable(),
      at: timestamp.nullable(),
      expiresAt: timestamp.nullable(),
    }).nullable(),
    status: z.enum(['unknown', 'ok', 'expired', 'expiring', 'no_expiry']),
    daysRemaining: z.number().int().nullable(),
    rotation: z.object({
      systemKind: z.enum(['target', 'source', 'person_source']),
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
      evidence: z.array(z.record(z.string(), z.unknown())),
    }).nullable(),
  })),
});

/** `PATCH /credentials/:key`. */
export const patchCredentialsByKeyResponse = z.object({
  key: z.string(),
  kind: z.enum(['target_secret', 'source_secret', 'person_source_secret', 'person_source_host_key', 'upstream_client_secret', 'upstream_certificate', 'saml_sp_certificate', 'signing_key', 'api_token', 'webhook_secret', 'oidc_client_secret']),
  label: z.string(),
  subject: z.object({
    type: z.string(),
    id: uuid,
    name: z.string(),
    href: z.string().nullable(),
  }),
  expiresAt: timestamp.nullable(),
  expirySource: z.enum(['unknown', 'certificate', 'issued', 'discovered', 'declared', 'none']),
  alertable: z.boolean(),
  lastRotatedAt: timestamp.nullable(),
  ownerUserId: uuid.nullable(),
  ownerName: z.string().nullable(),
  note: z.string().nullable(),
  declaredExpiresAt: timestamp.nullable(),
  discovery: z.object({
    status: z.string(),
    message: z.string().nullable(),
    at: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
  }).nullable(),
  status: z.enum(['unknown', 'ok', 'expired', 'expiring', 'no_expiry']),
  daysRemaining: z.number().int().nullable(),
  rotation: z.object({
    systemKind: z.enum(['target', 'source', 'person_source']),
    systemId: uuid,
  }).nullable(),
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
    evidence: z.array(z.record(z.string(), z.unknown())),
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
  evidence: z.array(z.record(z.string(), z.unknown())),
});

/** `POST /credentials/rotations/:id/verify`. */
export const postCredentialsRotationsByIdVerifyResponse = postCredentialsRotationsResponse;

/** `POST /credentials/rotations/:id/cutover`. */
export const postCredentialsRotationsByIdCutoverResponse = postCredentialsRotationsResponse;

/** `POST /credentials/rotations/:id/complete`. */
export const postCredentialsRotationsByIdCompleteResponse = postCredentialsRotationsResponse;

/** `POST /credentials/rotations/:id/rollback`. */
export const postCredentialsRotationsByIdRollbackResponse = postCredentialsRotationsResponse;
/** `POST /credentials/rotations/:id/cancel`. */
export const postCredentialsRotationsByIdCancelResponse = postCredentialsRotationsResponse;

/** `GET /security-notifications`. */
export const getSecurityNotificationsResponse = z.object({
  emailCategories: z.array(z.string()),
  alertDays: z.array(z.number().int()),
  categories: z.array(z.object({
    key: z.enum(['credential_changes', 'privileged_role_grants', 'data_exports', 'write_stops', 'suspicious_authentication', 'credential_expiry']),
    label: z.string(),
    description: z.string(),
    actions: z.array(z.enum(['credential.changed', 'credential.rotation_cut_over', 'credential.rotation_completed', 'credential.rotation_rolled_back', 'api_token.issued', 'api_token.revoked', 'notify.webhook_secret_rotated', 'person_source.host_key_accepted', 'signing_key.rotated', 'rbac.role_assigned', 'export.request', 'provision.tenant.external_writes.pause', 'provision.tenant.external_writes.resume', 'provision.tenant.external_writes.expire', 'provision.target.external_writes.pause', 'provision.target.external_writes.resume', 'provision.target.external_writes.expire', 'auth.lockout', 'auth.factor_lockout', 'auth.lockout_cleared', 'mfa.removed', 'oidc.decision_missing', 'credential.expiring', 'credential.expired'])),
    emailEnabled: z.boolean(),
  })),
});

/** `PUT /security-notifications`. */
export const putSecurityNotificationsResponse = z.object({
  emailCategories: z.array(z.string()),
  alertDays: z.array(z.number().int()),
});

/** `GET /credentials/rotations/:id`. */
export const getCredentialsRotationsByIdResponse = z.object({
  id: z.string(),
  systemKind: z.string(),
  systemId: z.string(),
  credentialKey: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  newExpiresAt: z.string().nullable(),
  stagedByUserId: z.string().nullable(),
  stagedAt: z.string(),
  verifiedAt: z.string().nullable(),
  verificationOk: z.boolean().nullable(),
  verificationMessage: z.string().nullable(),
  cutOverAt: z.string().nullable(),
  cutOverByUserId: z.string().nullable(),
  completedAt: z.string().nullable(),
  completedByUserId: z.string().nullable(),
  closedAt: z.string().nullable(),
  closedByUserId: z.string().nullable(),
  overlapActive: z.boolean(),
  evidence: z.array(z.record(z.string(), z.unknown())),
});
