import { z } from 'zod';

/**
 * What the routes in `sources.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /sources`. */
export const getSourcesResponse = z.object({
  sources: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    type: z.string(),
    config: z.unknown(),
    secretName: z.string(),
    schedule: z.string().nullable(),
    autoApply: z.boolean(),
    deactivationThresholdPercent: z.number(),
    enabled: z.boolean(),
    writebackEnabled: z.boolean(),
    writebackPassword: z.boolean(),
    writebackDisable: z.boolean(),
    writebackDelete: z.boolean(),
    lastRunAt: timestamp.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })),
});

/** `GET /sources/mapping-defaults`. */
export const getSourcesMappingDefaultsResponse = z.object({
  flavours: z.object({
    activeDirectory: z.array(z.object({
      objectType: z.enum(['orgUnit', 'user', 'group']),
      sourceAttribute: z.string(),
      targetField: z.string(),
      transform: z.enum(['trim', 'none', 'lowercase']),
      isCorrelation: z.boolean(),
    })),
    openLdap: z.array(z.object({
      objectType: z.enum(['orgUnit', 'user', 'group']),
      sourceAttribute: z.string(),
      targetField: z.string(),
      transform: z.enum(['trim', 'none', 'lowercase']),
      isCorrelation: z.boolean(),
    })),
  }),
  assignableFields: z.object({
    user: z.array(z.string()),
    group: z.array(z.string()),
    orgUnit: z.array(z.string()),
  }),
});

/** `GET /sources/:id`. */
export const getSourcesByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  writebackEnabled: z.boolean(),
  writebackPassword: z.boolean(),
  writebackDisable: z.boolean(),
  writebackDelete: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  owned: z.object({
    users: z.number().int(),
    groups: z.number().int(),
    orgUnits: z.number().int(),
  }),
});

/** `GET /sources/:id/mappings`. */
export const getSourcesByIdMappingsResponse = z.object({
  rules: z.array(z.object({
    objectType: z.enum(['orgUnit', 'user', 'group']),
    sourceAttribute: z.string(),
    targetField: z.string(),
    transform: z.enum(['trim', 'none', 'lowercase']),
    isCorrelation: z.boolean(),
  })),
});

/** `POST /sources/test`. */
export const postSourcesTestResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  sampleCounts: z.object({
    user: z.number().int(),
    group: z.number().int(),
    orgUnit: z.number().int(),
  }).optional(),
  schema: z.object({
    objectClasses: z.array(z.string()),
    attributes: z.array(z.string()),
  }).nullable(),
  rights: z.array(z.object({
    right: z.enum(['createUser', 'modifyUser', 'moveUser', 'modifyMembership', 'modifyRoleAssignableMembership']),
    status: z.enum(['granted', 'denied', 'unverified']),
    detail: z.string(),
  })).optional(),
  preview: z.object({
    accounts: z.array(z.object({
      anchor: z.string(),
      name: z.string(),
      enabled: z.boolean().nullable(),
      attributes: z.record(z.string(), z.array(z.string())),
    })),
    skipped: z.number(),
    unreadFields: z.array(z.string()),
  }).optional(),
});

/** `POST /sources`. */
export const postSourcesResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  writebackEnabled: z.boolean(),
  writebackPassword: z.boolean(),
  writebackDisable: z.boolean(),
  writebackDelete: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `PATCH /sources/:id`. */
export const patchSourcesByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  deactivationThresholdPercent: z.number(),
  enabled: z.boolean(),
  writebackEnabled: z.boolean(),
  writebackPassword: z.boolean(),
  writebackDisable: z.boolean(),
  writebackDelete: z.boolean(),
  lastRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `PUT /sources/:id/mappings`. */
export const putSourcesByIdMappingsResponse = z.object({
  rules: z.array(z.object({
    objectType: z.enum(['orgUnit', 'user', 'group']),
    sourceAttribute: z.string(),
    targetField: z.string(),
    transform: z.enum(['trim', 'none', 'lowercase']),
    isCorrelation: z.boolean(),
  })),
});

/** `POST /sources/:id/test`. */
export const postSourcesByIdTestResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  sampleCounts: z.object({
    user: z.number().int(),
    group: z.number().int(),
    orgUnit: z.number().int(),
  }).optional(),
  rights: z.array(z.object({
    right: z.enum(['createUser', 'modifyUser', 'moveUser', 'modifyMembership', 'modifyRoleAssignableMembership']),
    status: z.enum(['granted', 'denied', 'unverified']),
    detail: z.string(),
  })).optional(),
  preview: z.object({
    accounts: z.array(z.object({
      anchor: z.string(),
      name: z.string(),
      enabled: z.boolean().nullable(),
      attributes: z.record(z.string(), z.array(z.string())),
    })),
    skipped: z.number(),
    unreadFields: z.array(z.string()),
  }).optional(),
});

/** `POST /sources/:id/run`. */
export const postSourcesByIdRunResponse = z.object({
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
  unresolvedMembers: z.number().int(),
  mappingFailures: z.number().int(),
  mappingFailureReasons: z.array(z.string()),
  cancelState: z.string().nullable(),
  cancelRequestedAt: timestamp.nullable(),
  cancelRequestedByUserId: z.string().nullable(),
  cancelResolvedAt: timestamp.nullable(),
});
