import { z } from 'zod';
import { applicationIconView } from './app-icons.js';
import { enforcementModeSchema, targetTypeSchema } from './provision.js';

/**
 * What the administration API answers for the resources an infrastructure-as-
 * code client (the Terraform provider) manages: one schema per record, as the
 * read route returns it.
 *
 * Published in the OpenAPI document as the response of each create, read and
 * update, with server-set fields marked `readOnly` there (see
 * `apps/api/src/openapi/describe.ts`). The handlers return database rows; the
 * API tests parse real answers against these schemas, which is what keeps the
 * two from drifting.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();
const nullableTimestamp = timestamp.nullable();

/** `{ id }`: what a create that returns nothing else answers. */
export const createdIdResponse = z.object({ id: uuid });

// ---- Applications ----------------------------------------------------------

export const applicationResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  iconUrl: z.string().nullable(),
  launchUrl: z.string().nullable(),
  type: z.enum(['bookmark', 'saml', 'oidc', 'ldap', 'proxy', 'ssh', 'radius']),
  category: z.string().nullable(),
  /** The catalog entry the application was made from, or null. */
  catalogKey: z.string().nullable(),
  visibility: z.enum(['assigned', 'hidden']),
  status: z.enum(['active', 'inactive']),
  createdAt: timestamp,
  updatedAt: timestamp,
  icon: applicationIconView,
});
export type ApplicationResponse = z.infer<typeof applicationResponse>;

export const applicationAssignmentResponse = z.object({
  id: uuid,
  tenantId: uuid,
  applicationId: uuid,
  subjectType: z.enum(['user', 'group', 'orgUnit']),
  userId: uuid.nullable(),
  groupId: uuid.nullable(),
  orgUnitId: uuid.nullable(),
  createdAt: timestamp,
});

/** One assignment with the display name of who it covers. */
export const applicationAssignmentView = applicationAssignmentResponse.extend({
  name: z.string().nullable(),
});

/**
 * The answer to an assignment. `ok` as before, and the assignment itself: the
 * one just made, or the one that already covered the same user, group or unit.
 */
export const assignmentCreatedResponse = applicationAssignmentResponse.extend({
  ok: z.literal(true),
});

const samlBindingResponse = z.enum(['HTTP-POST', 'HTTP-Redirect']);

export const samlConfigResponse = z.object({
  id: uuid,
  applicationId: uuid,
  spEntityId: z.string(),
  acsUrls: z.array(z.string()),
  defaultAcsUrl: z.string().nullable(),
  acsBinding: samlBindingResponse,
  nameIdFormat: z.string(),
  nameIdClaim: z.string().nullable(),
  spCertificates: z.array(z.string()),
  wantAuthnRequestsSigned: z.boolean(),
  encryptAssertions: z.boolean(),
  signResponse: z.boolean(),
  encryptionCertificate: z.string().nullable(),
  sloUrl: z.string().nullable(),
  sloBinding: samlBindingResponse,
  sloSoapUrl: z.string().nullable(),
  sloPropagate: z.boolean(),
  allowIdpInitiated: z.boolean(),
  wsFedEnabled: z.boolean(),
  assertionLifetimeMs: z.number().int(),
});

/**
 * One logout delivery to an application: an OIDC back-channel logout token,
 * or a SAML LogoutRequest (SOAP back-channel, or front-channel through the
 * browser).
 */
export const logoutDeliveryResponse = z.object({
  id: uuid,
  protocol: z.enum(['oidc', 'saml']),
  channel: z.enum(['back', 'front']),
  /** delivered, pending (queued or retrying), failed (no attempts left) or skipped. */
  state: z.enum(['delivered', 'pending', 'failed', 'skipped']),
  userId: uuid,
  attempts: z.number().int(),
  lastStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
  nextAttemptAt: z.string(),
  deliveredAt: z.string().nullable(),
  createdAt: z.string(),
});

export const logoutDeliveryListResponse = z.object({
  deliveries: z.array(logoutDeliveryResponse),
});

const oidcClientFields = {
  id: uuid,
  applicationId: uuid,
  clientId: z.string(),
  redirectUris: z.array(z.string()),
  postLogoutRedirectUris: z.array(z.string()),
  backchannelLogoutUri: z.string().nullable(),
  backchannelLogoutSessionRequired: z.boolean(),
  grantTypes: z.array(z.enum(['authorization_code', 'refresh_token'])),
  clientCredentialsEnabled: z.boolean(),
  deviceGrantEnabled: z.boolean(),
  scopes: z.array(z.string()),
  requirePkce: z.boolean(),
  tokenEndpointAuthMethod: z.enum(['client_secret_basic', 'client_secret_post', 'none']),
  idTokenSignedResponseAlg: z.string(),
  accessTokenTtlSeconds: z.number().int(),
  refreshTokenTtlSeconds: z.number().int(),
};

/** `GET /applications/:id/oidc`. Never the secret, nor its hash. */
export const oidcClientResponse = z.object({
  ...oidcClientFields,
  tenantId: uuid,
  createdAt: timestamp,
  updatedAt: timestamp,
});

/**
 * `PUT /applications/:id/oidc`. `clientSecret` is the new secret when the
 * client was created or `rotateSecret` was true, and null otherwise.
 */
export const oidcClientWriteResponse = z.object({
  ...oidcClientFields,
  clientSecret: z.string().nullable(),
});

export const claimMappingResponse = z.object({
  id: uuid,
  protocol: z.enum(['saml', 'oidc']),
  claimName: z.string(),
  nameFormat: z.string(),
  sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
  sourceField: z.string().nullable(),
  contractStrategy: z.enum(['primary', 'lowestSequence']),
  literalValue: z.string().nullable(),
  releaseScope: z.string().nullable(),
  multiValued: z.boolean(),
});

export const claimMappingListResponse = z.object({
  saml: z.array(claimMappingResponse),
  oidc: z.array(claimMappingResponse),
});

// ---- Directory -------------------------------------------------------------

const directoryStatus = z.enum(['active', 'inactive']);

export const groupResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  description: z.string().nullable(),
  /** Set for a group read from a directory source; such a group is edited there. */
  sourceId: uuid.nullable(),
  sourceAnchor: z.string().nullable(),
  status: directoryStatus,
  statusReason: z.string().nullable(),
  /** The membership rule as stored, in the condition grammar; null for none. */
  membershipRule: z.unknown().nullable(),
  ruleEvaluatedAt: nullableTimestamp,
  ruleHeldAt: nullableTimestamp,
  ruleHeldRemoveCount: z.number().int().nullable(),
});

export const groupRuleResponse = z.object({
  group: groupResponse,
  added: z.number().int(),
  removed: z.number().int(),
});

export const orgUnitResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  parentId: uuid.nullable(),
  sourceId: uuid.nullable(),
  sourceAnchor: z.string().nullable(),
  status: directoryStatus,
  statusReason: z.string().nullable(),
});

export const orgUnitDetailResponse = orgUnitResponse.extend({
  parent: z.object({ id: uuid, name: z.string() }).nullable(),
  users: z.array(
    z.object({ id: uuid, login: z.string(), displayName: z.string(), status: z.string() }),
  ),
  children: z.array(z.object({ id: uuid, name: z.string(), status: directoryStatus })),
});

// ---- Requestable access (Automate) ----------------------------------------

export const productGrantResponse = z.object({
  id: uuid,
  tenantId: uuid,
  productId: uuid,
  resourceType: z.string(),
  resourceId: uuid,
  targetSystemId: uuid.nullable(),
  optional: z.boolean(),
});

export const productResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  category: z.string().nullable(),
  iconUrl: z.string().nullable(),
  requestInstructions: z.string().nullable(),
  kind: z.enum(['targetEntitlement', 'application', 'localGroup']),
  audienceCondition: z.unknown().nullable(),
  workflowId: uuid,
  formSchema: z.unknown(),
  durationMode: z.enum(['permanent', 'fixed', 'requesterChoice']),
  /** Minutes, at least 60. Null when the mode does not use it. */
  defaultDurationMinutes: z.number().int().nullable(),
  maxDurationMinutes: z.number().int().nullable(),
  defaultDurationDays: z
    .number()
    .int()
    .nullable()
    .meta({ deprecated: true, description: 'Deprecated: read defaultDurationMinutes. Null where the duration is not whole days.' }),
  maxDurationDays: z
    .number()
    .int()
    .nullable()
    .meta({ deprecated: true, description: 'Deprecated: read maxDurationMinutes. Null where the duration is not whole days.' }),
  ownerPersonId: uuid.nullable(),
  ownerGroupId: uuid.nullable(),
  status: z.enum(['draft', 'active', 'retired']),
  createdAt: timestamp,
  updatedAt: timestamp,
  /** Replaced whole by every update, so a grant's `id` is not stable across updates. */
  grants: z.array(productGrantResponse),
});

// ---- Target systems --------------------------------------------------------

/**
 * `GET /targets/:id`. The bind credential is never returned: the row holds
 * only the vault name of the secret, and that is not returned either.
 *
 * Flat, where `PATCH /targets/:id` takes `ladder`, `thresholds` and
 * `maintenanceWindow` as nested objects: `ladder.disableGraceDays` is read
 * back as `disableGraceDays`, `maintenanceWindow.days` as
 * `maintenanceWindowDays`.
 */
export const targetSystemResponse = z.object({
  id: uuid,
  name: z.string(),
  type: targetTypeSchema,
  /** As saved, with the connector's defaults filled in. */
  config: z.record(z.string(), z.unknown()),
  pairedDirectorySourceId: uuid.nullable(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  autoConfirmRenames: z.boolean(),
  mirrorOrgUnits: z.boolean(),
  orgUnitRootDn: z.string().nullable(),
  syncPassword: z.boolean(),
  enabled: z.boolean(),
  enforcementMode: enforcementModeSchema,
  preHireDays: z.number().int(),
  entitlementRevocationDelayDays: z.number().int(),
  disableGraceDays: z.number().int(),
  archiveAfterDays: z.number().int().nullable(),
  deleteAfterDays: z.number().int().nullable(),
  reenableWithoutConfirmationDays: z.number().int(),
  createAccountThresholdPercent: z.number().int(),
  disableAccountThresholdPercent: z.number().int(),
  archiveAccountThresholdPercent: z.number().int(),
  deleteAccountThresholdPercent: z.number().int(),
  revokeEntitlementThresholdPercent: z.number().int(),
  deactivateSyntraUserThresholdPercent: z.number().int(),
  perEntitlementThresholdPercent: z.number().int(),
  personPopulationDropPercent: z.number().int(),
  maxContainerCreatesPerRun: z.number().int(),
  maxAttempts: z.number().int(),
  renameEnabled: z.boolean(),
  lastRunAt: nullableTimestamp,
  lastAppliedRunAt: nullableTimestamp,
  consecutiveSkippedRuns: z.number().int(),
  lastSkippedAt: nullableTimestamp,
  lastSkipReason: z.string().nullable(),
  externalWritesPausedAt: nullableTimestamp,
  externalWritesPausedByUserId: uuid.nullable(),
  externalWritesPauseReason: z.string().nullable(),
  externalWritesPauseExpiresAt: nullableTimestamp,
  externalWritesResumedAt: nullableTimestamp,
  externalWritesResumedByUserId: uuid.nullable(),
  maintenanceWindowEnabled: z.boolean(),
  maintenanceWindowDays: z.array(z.number().int()),
  maintenanceWindowStartMinute: z.number().int().nullable(),
  maintenanceWindowDurationMinutes: z.number().int().nullable(),
  /** Whether the connector places accounts in containers (OUs). */
  placesAccountsInContainers: z.boolean(),
});

// ---- Held changes (Change control) -----------------------------------------

/**
 * `GET /change-requests/:id`: a held change, as its requester follows it.
 * Never the proposed body nor the stored result: `objectId` is what a client
 * needs once the change is applied.
 */
export const changeRequestStatusResponse = z.object({
  id: uuid,
  changeClass: z.string(),
  operation: z.string(),
  targetType: z.string(),
  /** The object the change is about; null for a create. */
  targetId: z.string().nullable(),
  summary: z.string(),
  status: z.enum(['pending', 'applied', 'rejected', 'withdrawn', 'expired', 'invalidated']),
  requestedAt: timestamp,
  expiresAt: timestamp,
  decidedAt: nullableTimestamp,
  closedReason: z.string().nullable(),
  /** Once `applied`: the id of the object changed or created. Null before. */
  objectId: z.string().nullable(),
});
export type ChangeRequestStatusResponse = z.infer<typeof changeRequestStatusResponse>;

/** `GET /change-requests`: the caller's own held changes, newest first. */
export const changeRequestListQuery = z
  .object({ status: changeRequestStatusResponse.shape.status.optional() })
  .strict();
export const changeRequestListResponse = z.object({
  requests: z.array(changeRequestStatusResponse),
});
export type ChangeRequestListResponse = z.infer<typeof changeRequestListResponse>;

// ---- The caller ------------------------------------------------------------

/**
 * `GET /whoami`: the account, tenant and credential a request authenticated
 * as, and what it may do. `permissions` is the tenant-wide intersection the
 * server enforces: the account's roles, narrowed to the token's scopes.
 */
export const whoamiResponse = z.object({
  account: z.object({
    id: uuid,
    login: z.string(),
    displayName: z.string(),
    email: z.string(),
    /** `person` or `service`. */
    kind: z.string(),
  }),
  tenant: z.object({ id: uuid, name: z.string(), slug: z.string() }),
  credential: z.object({
    kind: z.enum(['token', 'session']),
    /** The API token's id and name; null for a console session. */
    tokenId: uuid.nullable(),
    tokenName: z.string().nullable(),
    /** The token's own scopes. Empty: the account's full authority. */
    scopes: z.array(z.string()),
    expiresAt: nullableTimestamp,
  }),
  permissions: z.array(z.string()),
});
export type WhoamiResponse = z.infer<typeof whoamiResponse>;
