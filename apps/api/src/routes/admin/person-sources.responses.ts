import { z } from 'zod';

/**
 * What the routes in `person-sources.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /identity-reference-values`. */
export const getIdentityReferenceValuesResponse = z.object({
  values: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    kind: z.string(),
    value: z.string(),
    normalizedValue: z.string(),
    active: z.boolean(),
    createdByUserId: uuid.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })),
});

/** `POST /identity-reference-values`. */
export const postIdentityReferenceValuesResponse = z.object({
  id: uuid,
  tenantId: uuid,
  kind: z.string(),
  value: z.string(),
  normalizedValue: z.string(),
  active: z.boolean(),
  createdByUserId: uuid.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `PATCH /identity-reference-values/:id`. */
export const patchIdentityReferenceValuesByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  kind: z.string(),
  value: z.string(),
  normalizedValue: z.string(),
  active: z.boolean(),
  createdByUserId: uuid.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `GET /person-duplicate-reviews`. */
export const getPersonDuplicateReviewsResponse = z.object({
  reviews: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    runId: uuid,
    changeId: uuid,
    candidatePersonId: uuid,
    matchKind: z.string(),
    matchedValue: z.string(),
    status: z.string(),
    resolution: z.string().nullable(),
    note: z.string().nullable(),
    reviewedByUserId: z.string().nullable(),
    reviewedAt: timestamp.nullable(),
    restoreStatus: z.string(),
    restoreBlockedReason: z.string().nullable(),
    restoreRequiresConfirmation: z.boolean(),
    createdAt: timestamp,
    candidatePerson: z.object({
      id: uuid,
      givenName: z.string(),
      familyName: z.string(),
      businessEmail: z.string().nullable(),
      externalId: z.string().nullable(),
      sourceId: z.string().nullable(),
    }),
    change: z.object({
      id: uuid,
      externalId: z.string().nullable(),
      after: z.unknown(),
      status: z.string(),
    }),
    run: z.object({
      id: uuid,
      sourceId: uuid,
      startedAt: timestamp,
    }),
    affectedChanges: z.array(z.object({
      id: uuid,
      runId: uuid,
      externalId: z.string().nullable(),
      changeType: z.string(),
      recordType: z.string(),
      before: z.unknown(),
      after: z.unknown(),
      status: z.string(),
    })),
  })),
});

/** `GET /person-source-links`. */
export const getPersonSourceLinksResponse = z.object({
  links: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    sourceId: uuid,
    personId: uuid,
    externalId: z.string(),
    linkedByUserId: z.string().nullable(),
    linkedAt: timestamp,
    source: z.object({
      id: uuid,
      name: z.string(),
    }),
    person: z.object({
      id: uuid,
      givenName: z.string(),
      familyName: z.string(),
    }),
  })),
});

/** `GET /person-sources`. */
export const getPersonSourcesResponse = z.object({
  sources: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    type: z.string(),
    config: z.unknown(),
    secretName: z.string(),
    feedMode: z.string(),
    schedule: z.string().nullable(),
    autoApply: z.boolean(),
    deactivationThresholdPercent: z.number(),
    enabled: z.boolean(),
    lastRunAt: timestamp.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })),
});

/** `GET /person-sources/mapping-defaults`. */
export const getPersonSourcesMappingDefaultsResponse = z.object({
  assignableFields: z.object({
    person: z.array(z.string()),
    contract: z.array(z.string()),
  }),
});

/** `GET /person-sources/source-documents`. */
export const getPersonSourcesSourceDocumentsResponse = z.object({
  types: z.array(z.enum(['sftpDelimited', 'httpJson'])),
  documents: z.array(z.object({
    key: z.string(),
    name: z.string(),
    document: z.record(z.string(), z.unknown()),
  })),
});

/** `POST /person-sources/source-documents/validate`. */
export const postPersonSourcesSourceDocumentsValidateResponse = z.object({
  valid: z.boolean(),
  errors: z.array(z.object({
    path: z.string(),
    message: z.string(),
  })),
});

/** `GET /person-sources/:id`. */
export const getPersonSourcesByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  feedMode: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  owned: z.object({
    persons: z.number().int(),
  }),
});

/** `POST /person-sources`. */
export const postPersonSourcesResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  feedMode: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `PATCH /person-sources/:id`. */
export const patchPersonSourcesByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  feedMode: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `DELETE /person-sources/:id`. */
export const deletePersonSourcesByIdResponse = z.object({
  persons: z.number().int(),
});

/** `POST /person-sources/:id/test`. */
export const postPersonSourcesByIdTestResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  columns: z.array(z.string()).optional(),
  recordsSampled: z.number().int().optional(),
  hostKey: z.object({
    fingerprint: z.string(),
    status: z.enum(['unknown', 'mismatch', 'matched']),
  }).optional(),
});

/** `POST /person-sources/:id/host-key`. */
export const postPersonSourcesByIdHostKeyResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  feedMode: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).nullable();

/** `GET /person-sources/:id/mappings`. */
export const getPersonSourcesByIdMappingsResponse = z.object({
  rules: z.array(z.object({
    recordType: z.enum(['person', 'contract']),
    sourceColumn: z.string(),
    targetField: z.string(),
    transform: z.enum(['trim', 'none', 'lowercase']),
    isCorrelation: z.boolean(),
  })),
});

/** `PUT /person-sources/:id/mappings`. */
export const putPersonSourcesByIdMappingsResponse = z.object({
  rules: z.array(z.object({
    recordType: z.enum(['person', 'contract']),
    sourceColumn: z.string(),
    targetField: z.string(),
    transform: z.enum(['trim', 'none', 'lowercase']),
    isCorrelation: z.boolean(),
  })),
});

/** `POST /person-sources/:id/run`. */
export const postPersonSourcesByIdRunResponse = z.object({
  id: uuid,
  tenantId: uuid,
  sourceId: uuid,
  status: z.string(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  recordsRead: z.number().int(),
  requiresConfirmation: z.boolean(),
  blockedReason: z.string().nullable(),
  error: z.string().nullable(),
  mappingFailures: z.number().int(),
  mappingFailureReasons: z.array(z.string()),
  personsAbsent: z.number().int(),
  confirmedBy: z.string().nullable(),
  cancelState: z.string().nullable(),
  cancelRequestedAt: timestamp.nullable(),
  cancelRequestedByUserId: z.string().nullable(),
  cancelResolvedAt: timestamp.nullable(),
});

/** `GET /person-import-runs`. */
export const getPersonImportRunsResponse = z.object({
  runs: z.array(z.unknown()),
});

/** `GET /person-import-runs/:id`. */
export const getPersonImportRunsByIdResponse = z.object({
  run: z.object({
    id: uuid,
    tenantId: uuid,
    sourceId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    recordsRead: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    error: z.string().nullable(),
    mappingFailures: z.number().int(),
    mappingFailureReasons: z.array(z.string()),
    personsAbsent: z.number().int(),
    confirmedBy: z.string().nullable(),
    cancelState: z.string().nullable(),
    cancelRequestedAt: timestamp.nullable(),
    cancelRequestedByUserId: z.string().nullable(),
    cancelResolvedAt: timestamp.nullable(),
  }),
  changes: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    runId: uuid,
    changeType: z.string(),
    recordType: z.string(),
    targetId: z.string().nullable(),
    externalId: z.string().nullable(),
    before: z.unknown(),
    after: z.unknown(),
    status: z.string(),
    message: z.string().nullable(),
  })),
  denominators: z.object({
    activePersonsFromSource: z.number().int(),
  }),
});

/** `POST /person-import-runs/:id/apply`. */
export const postPersonImportRunsByIdApplyResponse = z.object({
  applied: z.number().int(),
  failed: z.number().int(),
  cancelled: z.boolean(),
});

/** `POST /person-import-runs/:id/cancel`. */
export const postPersonImportRunsByIdCancelResponse = z.object({
  outcome: z.enum(['cancelled', 'requested', 'already_requested']),
  previousStatus: z.string(),
  run: z.object({
    id: uuid,
    tenantId: uuid,
    sourceId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    recordsRead: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    error: z.string().nullable(),
    mappingFailures: z.number().int(),
    mappingFailureReasons: z.array(z.string()),
    personsAbsent: z.number().int(),
    confirmedBy: z.string().nullable(),
    cancelState: z.string().nullable(),
    cancelRequestedAt: timestamp.nullable(),
    cancelRequestedByUserId: uuid.nullable(),
    cancelResolvedAt: timestamp.nullable(),
  }),
});

/** `POST /person-import-runs/:runId/changes/:id/skip`. */
export const postPersonImportRunsByRunIdChangesByIdSkipResponse = z.object({
  id: uuid,
  tenantId: uuid,
  runId: uuid,
  changeType: z.string(),
  recordType: z.string(),
  targetId: z.string().nullable(),
  externalId: z.string().nullable(),
  before: z.unknown(),
  after: z.unknown(),
  status: z.string(),
  message: z.string().nullable(),
});

/** `POST /person-duplicate-reviews/:id/resolve`. */
export const postPersonDuplicateReviewsByIdResolveResponse = z.object({
  runId: z.string(),
  changeId: z.string(),
  resolution: z.enum(['link_existing', 'skip_source_record']),
  remaining: z.number(),
});

/** `DELETE /person-source-links/:id`. */
export const deletePersonSourceLinksByIdResponse = z.object({
  personId: z.string(),
  sourceId: z.string(),
  externalId: z.string(),
});
