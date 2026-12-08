import { z } from 'zod';

/**
 * What the routes in `persons.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `POST /persons/:id/deactivate`. */
export const postPersonsByIdDeactivateResponse = z.object({
  id: uuid,
  tenantId: uuid,
  givenName: z.string(),
  familyName: z.string(),
  nameConvention: z.string(),
  businessEmail: z.string().nullable(),
  personalEmail: z.string().nullable(),
  externalId: z.string().nullable(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  orgUnitId: z.string().nullable(),
  departureOverride: timestamp.nullable(),
  departureOverrideBy: z.string().nullable(),
  departureOverrideNote: z.string().nullable(),
  sourceId: z.string().nullable(),
  statusReason: z.string().nullable(),
  processingRestrictedAt: timestamp.nullable(),
  processingRestrictedCaseId: z.string().nullable(),
  erasedAt: timestamp.nullable(),
  erasedCaseId: z.string().nullable(),
});

/** `GET /persons`. */
export const getPersonsResponse = z.object({
  persons: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    givenName: z.string(),
    familyName: z.string(),
    nameConvention: z.string(),
    businessEmail: z.string().nullable(),
    externalId: z.string().nullable(),
    status: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    orgUnitId: uuid.nullable(),
    departureOverride: timestamp.nullable(),
    departureOverrideBy: z.string().nullable(),
    departureOverrideNote: z.string().nullable(),
    sourceId: z.string().nullable(),
    statusReason: z.string().nullable(),
    processingRestrictedAt: timestamp.nullable(),
    processingRestrictedCaseId: z.string().nullable(),
    erasedAt: timestamp.nullable(),
    erasedCaseId: z.string().nullable(),
    personalEmail: z.string().nullable().optional(),
  })),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** `GET /persons/:id`. */
export const getPersonsByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  givenName: z.string(),
  familyName: z.string(),
  nameConvention: z.string(),
  businessEmail: z.string().nullable(),
  externalId: z.string().nullable(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  orgUnitId: z.string().nullable(),
  departureOverride: timestamp.nullable(),
  departureOverrideBy: z.string().nullable(),
  departureOverrideNote: z.string().nullable(),
  sourceId: z.string().nullable(),
  statusReason: z.string().nullable(),
  processingRestrictedAt: timestamp.nullable(),
  processingRestrictedCaseId: z.string().nullable(),
  erasedAt: timestamp.nullable(),
  erasedCaseId: z.string().nullable(),
  contracts: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    personId: uuid,
    sequence: z.number().int(),
    isPrimary: z.boolean(),
    startDate: timestamp,
    endDate: timestamp.nullable(),
    jobTitle: z.string().nullable(),
    department: z.string().nullable(),
    costCentre: z.string().nullable(),
    employer: z.string().nullable(),
    location: z.string().nullable(),
    managerPersonId: z.string().nullable(),
    fte: z.unknown().nullable(),
    externalId: z.string().nullable(),
  })),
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
    orgUnitId: z.string().nullable(),
    personId: uuid.nullable(),
    sourceId: z.string().nullable(),
    sourceAnchor: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })),
  personalEmail: z.string().nullable().optional(),
});

/** `GET /persons/:id/access`. */
export const getPersonsByIdAccessResponse = z.object({
  personId: uuid,
  exclusions: z.array(z.object({
    targetSystemId: uuid,
    targetName: z.string(),
    reason: z.string(),
    createdByName: z.string().nullable(),
    createdAt: timestamp,
    message: z.string().nullable(),
  })),
  accounts: z.array(z.object({
    targetSystemId: uuid,
    targetName: z.string(),
    correlationKey: z.string(),
    status: z.string(),
    anchor: z.string().nullable(),
    entitlements: z.array(z.object({
      entitlementId: uuid,
      displayName: z.string(),
      groupKind: z.string().nullable(),
      origin: z.string(),
      ruleId: z.string().nullable(),
      ruleName: z.string().nullable(),
      contractId: z.string().nullable(),
      contractDescription: z.string().nullable(),
      grantedByRuleId: z.string().nullable(),
      grantedByRuleName: z.string().nullable(),
      grantId: z.string().nullable(),
      requestId: z.string().nullable(),
      grantEndsAt: timestamp.nullable(),
      attributionStale: z.boolean(),
      currentRules: z.array(z.object({
        ruleId: z.string(),
        ruleName: z.string(),
        contractId: z.string().nullable(),
        contractDescription: z.string().nullable(),
      })),
    })),
    inherited: z.array(z.object({
      entitlementId: z.string(),
      displayName: z.string(),
      groupKind: z.string().nullable(),
      via: z.array(z.string()),
      direct: z.boolean(),
    })),
  })),
});

/** `POST /persons`. */
export const postPersonsResponse = z.object({
  id: uuid,
  tenantId: uuid,
  givenName: z.string(),
  familyName: z.string(),
  nameConvention: z.string(),
  businessEmail: z.string().nullable(),
  personalEmail: z.string().nullable(),
  externalId: z.string().nullable(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  orgUnitId: uuid.nullable(),
  departureOverride: timestamp.nullable(),
  departureOverrideBy: z.string().nullable(),
  departureOverrideNote: z.string().nullable(),
  sourceId: z.string().nullable(),
  statusReason: z.string().nullable(),
  processingRestrictedAt: timestamp.nullable(),
  processingRestrictedCaseId: z.string().nullable(),
  erasedAt: timestamp.nullable(),
  erasedCaseId: z.string().nullable(),
});

/** `POST /persons/:id/contracts`. */
export const postPersonsByIdContractsResponse = z.object({
  id: uuid,
  tenantId: uuid,
  personId: uuid,
  sequence: z.number().int(),
  isPrimary: z.boolean(),
  startDate: timestamp,
  endDate: timestamp.nullable(),
  jobTitle: z.string().nullable(),
  department: z.string().nullable(),
  costCentre: z.string().nullable(),
  employer: z.string().nullable(),
  location: z.string().nullable(),
  managerPersonId: z.string().nullable(),
  fte: z.unknown().nullable(),
  externalId: z.string().nullable(),
});

/** `POST /persons/import`. */
export const postPersonsImportResponse = z.object({
  created: z.number().int(),
  updated: z.number().int(),
  errors: z.array(z.object({
    line: z.number().int(),
    message: z.string(),
  })),
});

/** `PATCH /persons/:id`. */
export const patchPersonsByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  givenName: z.string(),
  familyName: z.string(),
  nameConvention: z.string(),
  businessEmail: z.string().nullable(),
  personalEmail: z.string().nullable(),
  externalId: z.string().nullable(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  orgUnitId: uuid.nullable(),
  departureOverride: timestamp.nullable(),
  departureOverrideBy: z.string().nullable(),
  departureOverrideNote: z.string().nullable(),
  sourceId: uuid.nullable(),
  statusReason: z.string().nullable(),
  processingRestrictedAt: timestamp.nullable(),
  processingRestrictedCaseId: z.string().nullable(),
  erasedAt: timestamp.nullable(),
  erasedCaseId: z.string().nullable(),
});

/** `PATCH /persons/:id/contracts/:sequence`. */
export const patchPersonsByIdContractsBySequenceResponse = z.object({
  id: uuid,
  tenantId: uuid,
  personId: uuid,
  sequence: z.number().int(),
  isPrimary: z.boolean(),
  startDate: timestamp,
  endDate: timestamp.nullable(),
  jobTitle: z.string().nullable(),
  department: z.string().nullable(),
  costCentre: z.string().nullable(),
  employer: z.string().nullable(),
  location: z.string().nullable(),
  managerPersonId: z.string().nullable(),
  fte: z.unknown().nullable(),
  externalId: z.string().nullable(),
});

/** `POST /persons/:id/reactivate`. */
export const postPersonsByIdReactivateResponse = z.object({
  tenantId: z.string(),
  id: z.string(),
  givenName: z.string(),
  familyName: z.string(),
  nameConvention: z.string(),
  businessEmail: z.string().nullable(),
  personalEmail: z.string().nullable(),
  externalId: z.string().nullable(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  orgUnitId: z.string().nullable(),
  departureOverride: timestamp.nullable(),
  departureOverrideBy: z.string().nullable(),
  departureOverrideNote: z.string().nullable(),
  sourceId: z.string().nullable(),
  statusReason: z.string().nullable(),
  processingRestrictedAt: timestamp.nullable(),
  processingRestrictedCaseId: z.string().nullable(),
  erasedAt: timestamp.nullable(),
  erasedCaseId: z.string().nullable(),
});
