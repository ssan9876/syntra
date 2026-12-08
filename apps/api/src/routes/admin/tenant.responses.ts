import { z } from 'zod';

/**
 * What the routes in `tenant.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /tenant`. */
export const getTenantResponse = z.object({
  name: z.string(),
  slug: z.string(),
  primaryDomain: z.string().nullable(),
  additionalDomains: z.array(z.string()),
  adminMfaRequired: z.boolean(),
  selfEnrolmentEnabled: z.boolean(),
  welcomeEmailEnabled: z.boolean(),
  passwordMinLength: z.number().int(),
  lockoutThreshold: z.number().int(),
  lockoutWindowMinutes: z.number().int(),
  lockoutDurationMinutes: z.number(),
  passwordMaxAgeDays: z.number().int(),
  passwordHistoryDepth: z.number().int(),
  breachedPasswordCheck: z.enum(['off', 'online', 'offline']),
  breachedPasswordUnavailable: z.enum(['allow', 'refuse']),
  breachedPasswordSignInCheck: z.boolean(),
  emailOtpEnabled: z.boolean(),
  portalSessionIdleMinutes: z.number().int(),
  portalSessionAbsoluteMinutes: z.number().int(),
  adminSessionIdleMinutes: z.number().int(),
  adminSessionAbsoluteMinutes: z.number().int(),
  adminWebauthnRequired: z.boolean(),
  webauthnAvailable: z.boolean(),
});

/** `GET /tenant/sign-in-security`. */
export const getTenantSignInSecurityResponse = z.object({
  adminsWithoutSecondFactor: z.array(z.object({
    userId: uuid,
    login: z.string(),
    displayName: z.string(),
    owner: z.boolean(),
  })),
  adminMfaRequired: z.boolean(),
  lockoutEnabled: z.boolean(),
  breakGlassDesignated: z.boolean(),
});

/** `POST /tenant/offboarding/assess`. */
export const postTenantOffboardingAssessResponse = z.object({
  generatedAt: timestamp,
  tenant: z.object({
    id: uuid,
    name: z.string(),
    slug: z.string(),
  }),
  inventory: z.object({
    people: z.number().int(),
    users: z.number().int(),
    contracts: z.number().int(),
    targets: z.number().int(),
    directorySources: z.number().int(),
    personSources: z.number().int(),
    secrets: z.number().int(),
    auditEvents: z.number().int(),
    lifecycleOperations: z.number(),
    lifecycleSimulations: z.number().int(),
  }),
  blockers: z.object({
    activeLegalHolds: z.number().int(),
    unresolvedLifecycleOperations: z.number(),
  }),
  deletionReady: z.boolean(),
  dataRevision: z.string(),
  digest: z.string(),
  receipt: z.object({
    auditEventId: uuid,
    sequence: z.number().int(),
    hash: z.string(),
  }),
});

/** `POST /tenant/offboarding/export`. */
export const postTenantOffboardingExportResponse = z.object({
  schema: z.literal('syntra.tenant-export.v1'),
  generatedAt: timestamp,
  tenant: z.object({
    id: uuid,
    name: z.string(),
    slug: z.string(),
    primaryDomain: z.string().nullable(),
    additionalDomains: z.array(z.string()),
    status: z.string(),
    adminMfaRequired: z.boolean(),
    passwordMinLength: z.number().int(),
    selfEnrolmentEnabled: z.boolean(),
    lockoutThreshold: z.number().int(),
    lockoutWindowMinutes: z.number().int(),
    lockoutDurationMinutes: z.number(),
    passwordMaxAgeDays: z.number().int(),
    passwordHistoryDepth: z.number().int(),
  }),
  data: z.record(z.string(), z.unknown()),
  exclusions: z.array(z.string()),
  digest: z.string(),
  dataRevision: z.string(),
  receipt: z.object({
    auditEventId: uuid,
    sequence: z.number().int(),
    hash: z.string(),
  }),
});

/** `GET /tenant/deletion`. */
export const getTenantDeletionResponse = z.object({
  request: z.object({
    id: uuid,
    status: z.string(),
    assessmentDigest: z.string(),
    assessmentAuditEventId: uuid,
    exportDigest: z.string(),
    exportAuditEventId: uuid,
    dataRevision: z.string(),
    reason: z.string().nullable(),
    requestedByUserId: uuid,
    requestedAt: timestamp,
    approvalExpiresAt: timestamp,
    approvedByUserId: uuid.nullable(),
    approvedAt: timestamp.nullable(),
    approverStepUpAt: timestamp.nullable(),
    executeNotBefore: timestamp.nullable(),
    executeBefore: timestamp.nullable(),
    executedByUserId: z.string().nullable(),
    executorStepUpAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    cancelledByUserId: z.string().nullable(),
    cancelledAt: timestamp.nullable(),
    closedReason: z.string().nullable(),
  }).nullable(),
  viewerUserId: uuid,
  policy: z.object({
    approvalWindowHours: z.number().int(),
    coolingOffHours: z.number().int(),
    executionWindowHours: z.number().int(),
    stepUpMaxAgeMinutes: z.number().int(),
    reasonMinLength: z.number().int(),
  }),
});

/** `POST /tenant/deletion/requests`. */
export const postTenantDeletionRequestsResponse = z.object({
  id: uuid,
  status: z.string(),
  assessmentDigest: z.string(),
  assessmentAuditEventId: uuid,
  exportDigest: z.string(),
  exportAuditEventId: uuid,
  dataRevision: z.string(),
  reason: z.string().nullable(),
  requestedByUserId: uuid,
  requestedAt: timestamp,
  approvalExpiresAt: timestamp,
  approvedByUserId: z.string().nullable(),
  approvedAt: timestamp.nullable(),
  approverStepUpAt: timestamp.nullable(),
  executeNotBefore: timestamp.nullable(),
  executeBefore: timestamp.nullable(),
  executedByUserId: z.string().nullable(),
  executorStepUpAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  cancelledByUserId: z.string().nullable(),
  cancelledAt: timestamp.nullable(),
  closedReason: z.string().nullable(),
}).nullable();

/** `POST /tenant/deletion/requests/:id/approve`. */
export const postTenantDeletionRequestsByIdApproveResponse = z.object({
  id: uuid,
  status: z.string(),
  assessmentDigest: z.string(),
  assessmentAuditEventId: uuid,
  exportDigest: z.string(),
  exportAuditEventId: uuid,
  dataRevision: z.string(),
  reason: z.string().nullable(),
  requestedByUserId: uuid,
  requestedAt: timestamp,
  approvalExpiresAt: timestamp,
  approvedByUserId: uuid.nullable(),
  approvedAt: timestamp.nullable(),
  approverStepUpAt: timestamp.nullable(),
  executeNotBefore: timestamp.nullable(),
  executeBefore: timestamp.nullable(),
  executedByUserId: z.string().nullable(),
  executorStepUpAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  cancelledByUserId: z.string().nullable(),
  cancelledAt: timestamp.nullable(),
  closedReason: z.string().nullable(),
}).nullable();

/** `POST /tenant/deletion/requests/:id/execute`. */
export const postTenantDeletionRequestsByIdExecuteResponse = z.object({
  schema: z.literal('syntra.tenant-deletion-receipt.v1'),
  tenantId: uuid,
  requestId: uuid,
  assessmentDigest: z.string(),
  exportDigest: z.string(),
  dataRevision: z.string(),
  requestedByUserId: uuid,
  requestedAt: timestamp,
  approvedByUserId: uuid,
  approvedAt: timestamp,
  executedByUserId: uuid,
  completedAt: timestamp,
  secretsCryptoErased: z.number().int(),
  schedulesRemoved: z.number().int(),
  queuedJobsRemoved: z.number().int(),
  rowsDeleted: z.object({
    EmailDomain: z.number().int(),
    PasswordCredential: z.number().int(),
    RoleAssignment: z.number().int(),
    Session: z.number().int(),
    UserLastSignIn: z.number().int(),
    Role: z.number().int(),
    User: z.number().int(),
  }),
  retained: z.array(z.string()),
  completionAuditEvent: z.object({
    id: uuid,
    sequence: z.number().int(),
    hash: z.string(),
  }),
});

/** `GET /tenant/brand`. */
export const getTenantBrandResponse = z.object({
  name: z.string().nullable(),
  logo: z.unknown().nullable(),
  primary: z.string().nullable(),
  accent: z.unknown().nullable(),
  supportUrl: z.string().nullable(),
  supportLabel: z.string().nullable(),
});

/** `PUT /tenant/brand`. */
export const putTenantBrandResponse = z.object({
  name: z.string().nullable(),
  logo: z.string().nullable(),
  primary: z.string().nullable(),
  accent: z.unknown().nullable(),
  supportUrl: z.string().nullable(),
  supportLabel: z.string().nullable(),
});

/** `PUT /tenant`. */
export const putTenantResponse = z.object({
  name: z.string(),
  slug: z.string(),
  primaryDomain: z.string().nullable(),
  additionalDomains: z.array(z.string()),
  adminMfaRequired: z.boolean(),
  selfEnrolmentEnabled: z.boolean(),
  welcomeEmailEnabled: z.boolean(),
  passwordMinLength: z.number().int(),
  lockoutThreshold: z.number().int(),
  lockoutWindowMinutes: z.number().int(),
  lockoutDurationMinutes: z.number(),
  passwordMaxAgeDays: z.number().int(),
  passwordHistoryDepth: z.number().int(),
  breachedPasswordCheck: z.enum(['off', 'online', 'offline']),
  breachedPasswordUnavailable: z.enum(['allow', 'refuse']),
  breachedPasswordSignInCheck: z.boolean(),
  emailOtpEnabled: z.boolean(),
  portalSessionIdleMinutes: z.number().int(),
  portalSessionAbsoluteMinutes: z.number().int(),
  adminSessionIdleMinutes: z.number().int(),
  adminSessionAbsoluteMinutes: z.number().int(),
  adminWebauthnRequired: z.boolean(),
  webauthnAvailable: z.boolean(),
});
