import { z } from 'zod';

/**
 * What the routes in `targets.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /targets`. */
export const getTargetsResponse = z.object({
  targets: z.array(z.object({
    id: uuid,
    name: z.string(),
    type: z.string(),
    config: z.unknown(),
    pairedDirectorySourceId: z.string().nullable(),
    schedule: z.string().nullable(),
    autoApply: z.boolean(),
    autoConfirmRenames: z.boolean(),
    mirrorOrgUnits: z.boolean(),
    orgUnitRootDn: z.string().nullable(),
    syncPassword: z.boolean(),
    enabled: z.boolean(),
    enforcementMode: z.string(),
    preHireDays: z.number().int(),
    entitlementRevocationDelayDays: z.number().int(),
    disableGraceDays: z.number().int(),
    archiveAfterDays: z.number().int().nullable(),
    deleteAfterDays: z.number().int().nullable(),
    reenableWithoutConfirmationDays: z.number().int(),
    createAccountThresholdPercent: z.number(),
    disableAccountThresholdPercent: z.number(),
    archiveAccountThresholdPercent: z.number(),
    deleteAccountThresholdPercent: z.number(),
    revokeEntitlementThresholdPercent: z.number(),
    deactivateSyntraUserThresholdPercent: z.number(),
    perEntitlementThresholdPercent: z.number(),
    personPopulationDropPercent: z.number(),
    maxContainerCreatesPerRun: z.number().int(),
    maxAttempts: z.number().int(),
    renameEnabled: z.boolean(),
    lastRunAt: timestamp.nullable(),
    lastAppliedRunAt: timestamp.nullable(),
    consecutiveSkippedRuns: z.number().int(),
    lastSkippedAt: timestamp.nullable(),
    lastSkipReason: z.string().nullable(),
    externalWritesPausedAt: timestamp.nullable(),
    externalWritesPausedByUserId: z.string().nullable(),
    externalWritesPauseReason: z.string().nullable(),
    externalWritesPauseExpiresAt: timestamp.nullable(),
    externalWritesResumedAt: timestamp.nullable(),
    externalWritesResumedByUserId: z.string().nullable(),
    maintenanceWindowEnabled: z.boolean(),
    maintenanceWindowDays: z.array(z.number().int()),
    maintenanceWindowStartMinute: z.number().int().nullable(),
    maintenanceWindowDurationMinutes: z.number().int().nullable(),
    placesAccountsInContainers: z.boolean(),
  })),
});

/** `GET /targets/connector-documents`. */
export const getTargetsConnectorDocumentsResponse = z.object({
  documents: z.array(z.object({
    key: z.string(),
    name: z.string(),
    document: z.record(z.string(), z.unknown()),
  })),
});

/** `POST /targets/connector-documents/validate`. */
export const postTargetsConnectorDocumentsValidateResponse = z.object({
  valid: z.boolean(),
  errors: z.array(z.object({
    path: z.string(),
    message: z.string(),
  })),
});

/** `GET /targets/:id/org-unit-mirror`. */
export const getTargetsByIdOrgUnitMirrorResponse = z.object({
  mirrorOrgUnits: z.boolean(),
  placesAccountsInContainers: z.boolean(),
  baseDn: z.string(),
  rootDn: z.string().nullable(),
  rootProblem: z.string().nullable(),
  units: z.array(z.object({
    id: uuid,
    name: z.string(),
    parentId: uuid.nullable(),
    status: z.string(),
    depth: z.number().int(),
    derivedDn: z.string().nullable(),
    row: z.object({
      dn: z.string(),
      source: z.string(),
      state: z.string(),
      previousDn: z.string().nullable(),
    }).nullable(),
    effectiveDn: z.string().nullable(),
    placement: z.enum(['manual', 'mirrored', 'not_mirrored', 'unplaced']),
    problem: z.object({
      kind: z.enum(['name_blank', 'name_too_long', 'cycle', 'duplicate_dn', 'ancestor_problem', 'dn_taken', 'root_invalid']),
      message: z.string(),
    }).nullable(),
    note: z.string().nullable(),
  })),
});

/** `POST /targets/:id/org-units/switch-to-mirrored`. */
export const postTargetsByIdOrgUnitsSwitchToMirroredResponse = z.object({
  targetSystemId: uuid,
  switched: z.array(z.object({
    orgUnitId: uuid,
    unitName: z.string(),
    from: z.string(),
    dn: z.string(),
    pendingMoveFrom: z.string().nullable(),
  })),
  skipped: z.array(z.object({
    orgUnitId: uuid,
    unitName: z.string(),
    dn: z.string(),
    reason: z.enum(['dn_taken', 'no_such_row', 'not_manual', 'not_mirroring', 'cannot_derive']),
    message: z.string(),
  })),
});

/** `POST /targets/:id/conflicts/adopt`. */
export const postTargetsByIdConflictsAdoptResponse = z.object({
  results: z.array(z.object({
    personId: uuid,
    adopted: z.boolean(),
    anchor: z.string().nullable(),
    message: z.string().nullable(),
  })),
});

/** `GET /targets/:id/capabilities`. */
export const getTargetsByIdCapabilitiesResponse = z.object({
  type: z.string(),
  metadata: z.object({
    adapterVersion: z.string(),
    connectorApiVersion: z.number().int(),
    channel: z.enum(['stable', 'canary']),
    supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
    rollout: z.enum(['disabled', 'general', 'controlled']),
    deprecationDate: z.string().nullable(),
    certification: z.object({
      contractVersion: z.number().int(),
      status: z.enum(['failed', 'passed', 'partial', 'not-run']),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
      capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
    }),
    type: z.string(),
    displayName: z.string(),
    releases: z.array(z.object({
      adapterVersion: z.string(),
      connectorApiVersion: z.number().int(),
      channel: z.enum(['stable', 'canary']),
      supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
      rollout: z.enum(['disabled', 'general', 'controlled']),
      deprecationDate: z.string().nullable(),
      certification: z.object({
        contractVersion: z.number().int(),
        status: z.enum(['failed', 'passed', 'partial', 'not-run']),
        verifiedAt: z.string().nullable(),
        evidence: z.string(),
        capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
      }),
    })),
  }),
  matrix: z.object({
    version: z.number().int(),
    entries: z.object({
      readAccounts: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      createAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      updateAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      enableAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      disableAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      renameAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      archiveAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      grantEntitlement: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      revokeEntitlement: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      readBack: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      searchEntitlements: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      nestedGroups: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      dynamicGroups: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      roleAssignableGroups: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      deleteAccount: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
      readCredentialExpiry: z.object({
        status: z.enum(['never', 'unsupported', 'available']),
        validation: z.enum(['automated', 'automated+tenant-evidence-required']),
        requiredPermissions: z.array(z.string()),
        note: z.string(),
      }),
    }),
  }).nullable(),
  capabilities: z.object({
    available: z.boolean(),
    readBack: z.boolean(),
    createAccount: z.boolean(),
    updateAccount: z.boolean(),
    disableAccount: z.boolean(),
    manageEntitlements: z.boolean(),
    deleteAccount: z.boolean(),
  }),
  firstSignInPasswordChange: z.enum(['configurable', 'always', 'unsupported']),
});

/** `GET /targets/:id/migrations/native-entra/preview`. */
export const getTargetsByIdMigrationsNativeEntraPreviewResponse = z.object({
  targetId: uuid,
  revision: z.string(),
  from: z.object({
    type: z.literal('httpJson'),
    adapter: z.string(),
  }),
  to: z.object({
    type: z.literal('entraId'),
    adapter: z.string(),
    config: z.record(z.string(), z.unknown()),
  }),
  preserved: z.object({
    targetId: z.boolean(),
    credential: z.boolean(),
    schedule: z.boolean(),
    accountProfile: z.boolean(),
    accounts: z.number().int(),
    entitlements: z.number().int(),
    rules: z.number().int(),
    runs: z.number().int(),
  }),
  capabilityChanges: z.array(z.object({
    capability: z.string(),
    before: z.boolean(),
    after: z.boolean(),
  })),
  warnings: z.array(z.string()),
});

/** `POST /targets/:id/migrations/native-entra/apply`. */
export const postTargetsByIdMigrationsNativeEntraApplyResponse = z.object({
  targetId: uuid,
  revision: z.string(),
  from: z.object({
    type: z.literal('httpJson'),
    adapter: z.string(),
  }),
  to: z.object({
    type: z.literal('entraId'),
    adapter: z.string(),
    config: z.record(z.string(), z.unknown()),
  }),
  preserved: z.object({
    targetId: z.boolean(),
    credential: z.boolean(),
    schedule: z.boolean(),
    accountProfile: z.boolean(),
    accounts: z.number().int(),
    entitlements: z.number().int(),
    rules: z.number().int(),
    runs: z.number().int(),
  }),
  capabilityChanges: z.array(z.object({
    capability: z.string(),
    before: z.boolean(),
    after: z.boolean(),
  })),
  warnings: z.array(z.string()),
});

/** `GET /targets/:id/entitlements/search`. */
export const getTargetsByIdEntitlementsSearchResponse = z.object({
  source: z.string(),
  entitlements: z.array(z.object({
    externalId: z.string(),
    dn: z.string().nullable(),
    type: z.string(),
    displayName: z.string(),
    description: z.string().nullable(),
    manageable: z.boolean(),
    unmanageableReason: z.string().nullable(),
    membershipKind: z.string().nullable(),
    groupKind: z.string().nullable(),
    onPremisesSynced: z.boolean(),
    roleAssignable: z.boolean(),
    hasGroupMembers: z.boolean().nullable(),
    writeRefusal: z.string().nullable(),
  })),
});

/** `GET /targets/:id/readiness`. */
export const getTargetsByIdReadinessResponse = z.object({
  current: z.boolean(),
  status: z.string(),
  adapterWarnings: z.array(z.string()),
  message: z.string().nullable().optional(),
  tenantId: z.string().optional(),
  id: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  systemId: z.string().optional(),
  systemKind: z.string().optional(),
  actorUserId: z.string().nullable().optional(),
  configurationFingerprint: z.string().optional(),
  latencyMs: z.number().nullable().optional(),
  checkedAt: timestamp.optional(),
});

/** `GET /targets/:id/health-series`. */
export const getTargetsByIdHealthSeriesResponse = z.object({
  targetSystemId: uuid,
  since: timestamp,
  through: timestamp,
  days: z.number().int(),
  totals: z.object({
    readinessChecks: z.number().int(),
    readinessFailures: z.number().int(),
    authenticationFailures: z.number().int(),
    provisionActions: z.number().int(),
    failedActions: z.number().int(),
    ambiguousActions: z.number().int(),
    throttledActions: z.number().int(),
    retries: z.number().int(),
    readBackChecks: z.number().int(),
    incompleteReadBacks: z.number().int(),
  }),
  series: z.array(z.object({
    date: z.string(),
    readinessChecks: z.number().int(),
    readinessFailures: z.number().int(),
    authenticationFailures: z.number().int(),
    averageLatencyMs: z.number().nullable(),
    p95LatencyMs: z.number().nullable(),
    provisionActions: z.number().int(),
    failedActions: z.number().int(),
    ambiguousActions: z.number().int(),
    throttledActions: z.number().int(),
    retries: z.number().int(),
    readBackChecks: z.number().int(),
    incompleteReadBacks: z.number().int(),
  })),
});

/** `POST /targets/:id/external-write-stop`. */
export const postTargetsByIdExternalWriteStopResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  pairedDirectorySourceId: z.string().nullable(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  enabled: z.boolean(),
  externalWritesPausedAt: timestamp.nullable(),
  externalWritesPausedByUserId: uuid.nullable(),
  externalWritesPauseReason: z.string().nullable(),
  externalWritesPauseExpiresAt: timestamp.nullable(),
  externalWritesResumedAt: timestamp.nullable(),
  externalWritesResumedByUserId: z.string().nullable(),
  maintenanceWindowEnabled: z.boolean(),
  maintenanceWindowDays: z.array(z.number().int()),
  maintenanceWindowStartMinute: z.number().int().nullable(),
  maintenanceWindowDurationMinutes: z.number().int().nullable(),
  adapterChannel: z.string(),
  adapterVersionPin: z.string().nullable(),
  adapterRollbackVersion: z.string().nullable(),
  adapterSelectionChangedAt: timestamp.nullable(),
  adapterSelectionChangedByUserId: z.string().nullable(),
  adapterSelectionReason: z.string().nullable(),
  deprecationOverrideVersion: z.string().nullable(),
  deprecationOverrideReason: z.string().nullable(),
  deprecationOverrideAt: timestamp.nullable(),
  deprecationOverrideExpiresAt: timestamp.nullable(),
  deprecationOverrideByUserId: z.string().nullable(),
  enforcementMode: z.string(),
  preHireDays: z.number().int(),
  entitlementRevocationDelayDays: z.number().int(),
  disableGraceDays: z.number().int(),
  archiveAfterDays: z.number().int().nullable(),
  deleteAfterDays: z.number().int().nullable(),
  reenableWithoutConfirmationDays: z.number().int(),
  createAccountThresholdPercent: z.number(),
  disableAccountThresholdPercent: z.number(),
  archiveAccountThresholdPercent: z.number(),
  deleteAccountThresholdPercent: z.number(),
  revokeEntitlementThresholdPercent: z.number(),
  deactivateSyntraUserThresholdPercent: z.number(),
  perEntitlementThresholdPercent: z.number(),
  personPopulationDropPercent: z.number(),
  maxContainerCreatesPerRun: z.number().int(),
  maxAttempts: z.number().int(),
  concurrency: z.number().int(),
  renameEnabled: z.boolean(),
  autoConfirmRenames: z.boolean(),
  syncPassword: z.boolean(),
  mirrorOrgUnits: z.boolean(),
  orgUnitRootDn: z.string().nullable(),
  lastRunAt: timestamp.nullable(),
  lastAppliedRunAt: timestamp.nullable(),
  consecutiveSkippedRuns: z.number().int(),
  lastSkippedAt: timestamp.nullable(),
  lastSkipReason: z.string().nullable(),
  expiryRunRequestedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `POST /targets/:id/external-write-resume`. */
export const postTargetsByIdExternalWriteResumeResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  type: z.string(),
  config: z.unknown(),
  secretName: z.string(),
  pairedDirectorySourceId: z.string().nullable(),
  schedule: z.string().nullable(),
  autoApply: z.boolean(),
  enabled: z.boolean(),
  externalWritesPausedAt: timestamp.nullable(),
  externalWritesPausedByUserId: z.string().nullable(),
  externalWritesPauseReason: z.string().nullable(),
  externalWritesPauseExpiresAt: timestamp.nullable(),
  externalWritesResumedAt: timestamp.nullable(),
  externalWritesResumedByUserId: uuid.nullable(),
  maintenanceWindowEnabled: z.boolean(),
  maintenanceWindowDays: z.array(z.number().int()),
  maintenanceWindowStartMinute: z.number().int().nullable(),
  maintenanceWindowDurationMinutes: z.number().int().nullable(),
  adapterChannel: z.string(),
  adapterVersionPin: z.string().nullable(),
  adapterRollbackVersion: z.string().nullable(),
  adapterSelectionChangedAt: timestamp.nullable(),
  adapterSelectionChangedByUserId: z.string().nullable(),
  adapterSelectionReason: z.string().nullable(),
  deprecationOverrideVersion: z.string().nullable(),
  deprecationOverrideReason: z.string().nullable(),
  deprecationOverrideAt: timestamp.nullable(),
  deprecationOverrideExpiresAt: timestamp.nullable(),
  deprecationOverrideByUserId: z.string().nullable(),
  enforcementMode: z.string(),
  preHireDays: z.number().int(),
  entitlementRevocationDelayDays: z.number().int(),
  disableGraceDays: z.number().int(),
  archiveAfterDays: z.number().int().nullable(),
  deleteAfterDays: z.number().int().nullable(),
  reenableWithoutConfirmationDays: z.number().int(),
  createAccountThresholdPercent: z.number(),
  disableAccountThresholdPercent: z.number(),
  archiveAccountThresholdPercent: z.number(),
  deleteAccountThresholdPercent: z.number(),
  revokeEntitlementThresholdPercent: z.number(),
  deactivateSyntraUserThresholdPercent: z.number(),
  perEntitlementThresholdPercent: z.number(),
  personPopulationDropPercent: z.number(),
  maxContainerCreatesPerRun: z.number().int(),
  maxAttempts: z.number().int(),
  concurrency: z.number().int(),
  renameEnabled: z.boolean(),
  autoConfirmRenames: z.boolean(),
  syncPassword: z.boolean(),
  mirrorOrgUnits: z.boolean(),
  orgUnitRootDn: z.string().nullable(),
  lastRunAt: timestamp.nullable(),
  lastAppliedRunAt: timestamp.nullable(),
  consecutiveSkippedRuns: z.number().int(),
  lastSkippedAt: timestamp.nullable(),
  lastSkipReason: z.string().nullable(),
  expiryRunRequestedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `GET /provision/external-write-stop`. */
export const getProvisionExternalWriteStopResponse = z.object({
  active: z.boolean(),
  pausedAt: timestamp.nullable(),
  pausedByUserId: uuid.nullable(),
  pauseReason: z.string().nullable(),
  pauseExpiresAt: timestamp.nullable(),
  resumedAt: timestamp.nullable(),
  resumedByUserId: z.string().nullable(),
});

/** `POST /provision/external-write-stop`. */
export const postProvisionExternalWriteStopResponse = z.object({
  active: z.boolean(),
  pausedAt: timestamp.nullable(),
  pausedByUserId: uuid.nullable(),
  pauseReason: z.string().nullable(),
  pauseExpiresAt: timestamp.nullable(),
  resumedAt: timestamp.nullable(),
  resumedByUserId: z.string().nullable(),
});

/** `POST /provision/external-write-resume`. */
export const postProvisionExternalWriteResumeResponse = z.object({
  active: z.boolean(),
  pausedAt: timestamp.nullable(),
  pausedByUserId: z.string().nullable(),
  pauseReason: z.string().nullable(),
  pauseExpiresAt: timestamp.nullable(),
  resumedAt: timestamp.nullable(),
  resumedByUserId: uuid.nullable(),
});

/** `GET /targets/:id/adapter`. */
export const getTargetsByIdAdapterResponse = z.object({
  targetId: uuid,
  type: z.string(),
  selection: z.object({
    channel: z.string(),
    pinnedVersion: z.string().nullable(),
    rollbackVersion: z.string().nullable(),
    changedAt: timestamp.nullable(),
    changedByUserId: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  effective: z.object({
    source: z.enum(['stable', 'canary', 'pin']),
    release: z.object({
      adapterVersion: z.string(),
      connectorApiVersion: z.number().int(),
      channel: z.enum(['stable', 'canary']),
      supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
      rollout: z.enum(['disabled', 'general', 'controlled']),
      deprecationDate: z.string().nullable(),
      certification: z.object({
        contractVersion: z.number().int(),
        status: z.enum(['failed', 'passed', 'partial', 'not-run']),
        verifiedAt: z.string().nullable(),
        evidence: z.string(),
        capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
      }),
    }),
  }).nullable(),
  resolutionError: z.string().nullable(),
  releases: z.array(z.object({
    adapterVersion: z.string(),
    connectorApiVersion: z.number().int(),
    channel: z.enum(['stable', 'canary']),
    supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
    rollout: z.enum(['disabled', 'general', 'controlled']),
    deprecationDate: z.string().nullable(),
    certification: z.object({
      contractVersion: z.number().int(),
      status: z.enum(['failed', 'passed', 'partial', 'not-run']),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
      capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
    }),
  })),
  capabilities: z.array(z.object({
    capability: z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement']),
    certified: z.boolean(),
    refusal: z.string().nullable(),
  })),
  warnings: z.array(z.string()),
  writesBlockedReason: z.string().nullable(),
  deprecationOverride: z.object({
    version: z.string(),
    reason: z.string().nullable(),
    grantedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    grantedByUserId: z.string().nullable(),
    active: z.boolean(),
  }).nullable(),
});

/** `PUT /targets/:id/adapter`. */
export const putTargetsByIdAdapterResponse = z.object({
  targetId: uuid,
  type: z.string(),
  selection: z.object({
    channel: z.string(),
    pinnedVersion: z.string().nullable(),
    rollbackVersion: z.string().nullable(),
    changedAt: timestamp.nullable(),
    changedByUserId: uuid.nullable(),
    reason: z.string().nullable(),
  }),
  effective: z.object({
    source: z.enum(['stable', 'canary', 'pin']),
    release: z.object({
      adapterVersion: z.string(),
      connectorApiVersion: z.number().int(),
      channel: z.enum(['stable', 'canary']),
      supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
      rollout: z.enum(['disabled', 'general', 'controlled']),
      deprecationDate: z.string().nullable(),
      certification: z.object({
        contractVersion: z.number().int(),
        status: z.enum(['failed', 'passed', 'partial', 'not-run']),
        verifiedAt: z.string().nullable(),
        evidence: z.string(),
        capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
      }),
    }),
  }).nullable(),
  resolutionError: z.string().nullable(),
  releases: z.array(z.object({
    adapterVersion: z.string(),
    connectorApiVersion: z.number().int(),
    channel: z.enum(['stable', 'canary']),
    supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
    rollout: z.enum(['disabled', 'general', 'controlled']),
    deprecationDate: z.string().nullable(),
    certification: z.object({
      contractVersion: z.number().int(),
      status: z.enum(['failed', 'passed', 'partial', 'not-run']),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
      capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
    }),
  })),
  capabilities: z.array(z.object({
    capability: z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement']),
    certified: z.boolean(),
    refusal: z.string().nullable(),
  })),
  warnings: z.array(z.string()),
  writesBlockedReason: z.string().nullable(),
  deprecationOverride: z.object({
    version: z.string(),
    reason: z.string().nullable(),
    grantedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    grantedByUserId: z.string().nullable(),
    active: z.boolean(),
  }).nullable(),
});

/** `GET /targets/:id/entitlements`. */
export const getTargetsByIdEntitlementsResponse = z.object({
  entitlements: z.array(z.object({
    type: z.string(),
    tenantId: z.string(),
    id: z.string(),
    status: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    description: z.string().nullable(),
    targetSystemId: z.string(),
    displayName: z.string(),
    externalId: z.string(),
    lastSeenAt: timestamp.nullable(),
    dn: z.string().nullable(),
    holderCount: z.number(),
    requestable: z.boolean(),
    manageable: z.boolean(),
    unmanageableReason: z.string().nullable(),
    membershipKind: z.string().nullable(),
    groupKind: z.string().nullable(),
    onPremisesSynced: z.boolean(),
    roleAssignable: z.boolean(),
    hasGroupMembers: z.boolean().nullable(),
    writeRefusal: z.string().nullable(),
    privileged: z.boolean(),
  })),
});

/** `POST /targets/:id/accounts/:personId/adopt`. */
export const postTargetsByIdAccountsByPersonIdAdoptResponse = z.object({
  adopted: z.boolean(),
  anchor: z.string().nullable(),
  dn: z.string().nullable(),
});

/** `GET /targets/:id/accounts/:personId/adoption-candidate`. */
export const getTargetsByIdAccountsByPersonIdAdoptionCandidateResponse = z.object({
  anchor: z.string(),
  dn: z.string(),
  attributes: z.record(z.string(), z.array(z.string())),
  correlationKey: z.string(),
  matchedBy: z.enum(['name', 'email']),
});

/** `POST /targets/:id/adapter/deprecation-override`. */
export const postTargetsByIdAdapterDeprecationOverrideResponse = z.object({
  targetId: z.string(),
  type: z.string(),
  selection: z.object({
    channel: z.string(),
    pinnedVersion: z.string().nullable(),
    rollbackVersion: z.string().nullable(),
    changedAt: timestamp.nullable(),
    changedByUserId: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  effective: z.object({
    source: z.enum(['stable', 'canary', 'pin']),
    release: z.object({
      adapterVersion: z.string(),
      connectorApiVersion: z.number(),
      channel: z.enum(['stable', 'canary']),
      supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
      rollout: z.enum(['disabled', 'general', 'controlled']),
      deprecationDate: z.string().nullable(),
      certification: z.object({
        contractVersion: z.number(),
        status: z.enum(['failed', 'passed', 'partial', 'not-run']),
        verifiedAt: z.string().nullable(),
        evidence: z.string(),
        capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
      }),
    }),
  }).nullable(),
  resolutionError: z.string().nullable(),
  releases: z.array(z.object({
    adapterVersion: z.string(),
    connectorApiVersion: z.number(),
    channel: z.enum(['stable', 'canary']),
    supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
    rollout: z.enum(['disabled', 'general', 'controlled']),
    deprecationDate: z.string().nullable(),
    certification: z.object({
      contractVersion: z.number(),
      status: z.enum(['failed', 'passed', 'partial', 'not-run']),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
      capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
    }),
  })),
  capabilities: z.array(z.object({
    capability: z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement']),
    certified: z.boolean(),
    refusal: z.string().nullable(),
  })),
  warnings: z.array(z.string()),
  writesBlockedReason: z.string().nullable(),
  deprecationOverride: z.object({
    version: z.string(),
    reason: z.string().nullable(),
    grantedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    grantedByUserId: z.string().nullable(),
    active: z.boolean(),
  }).nullable(),
});

/** `POST /targets/:id/adapter/deprecation-override/clear`. */
export const postTargetsByIdAdapterDeprecationOverrideClearResponse = z.object({
  targetId: z.string(),
  type: z.string(),
  selection: z.object({
    channel: z.string(),
    pinnedVersion: z.string().nullable(),
    rollbackVersion: z.string().nullable(),
    changedAt: timestamp.nullable(),
    changedByUserId: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  effective: z.object({
    source: z.enum(['stable', 'canary', 'pin']),
    release: z.object({
      adapterVersion: z.string(),
      connectorApiVersion: z.number(),
      channel: z.enum(['stable', 'canary']),
      supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
      rollout: z.enum(['disabled', 'general', 'controlled']),
      deprecationDate: z.string().nullable(),
      certification: z.object({
        contractVersion: z.number(),
        status: z.enum(['failed', 'passed', 'partial', 'not-run']),
        verifiedAt: z.string().nullable(),
        evidence: z.string(),
        capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
      }),
    }),
  }).nullable(),
  resolutionError: z.string().nullable(),
  releases: z.array(z.object({
    adapterVersion: z.string(),
    connectorApiVersion: z.number(),
    channel: z.enum(['stable', 'canary']),
    supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
    rollout: z.enum(['disabled', 'general', 'controlled']),
    deprecationDate: z.string().nullable(),
    certification: z.object({
      contractVersion: z.number(),
      status: z.enum(['failed', 'passed', 'partial', 'not-run']),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
      capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
    }),
  })),
  capabilities: z.array(z.object({
    capability: z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement']),
    certified: z.boolean(),
    refusal: z.string().nullable(),
  })),
  warnings: z.array(z.string()),
  writesBlockedReason: z.string().nullable(),
  deprecationOverride: z.object({
    version: z.string(),
    reason: z.string().nullable(),
    grantedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    grantedByUserId: z.string().nullable(),
    active: z.boolean(),
  }).nullable(),
});

/** `POST /targets/:id/adapter/rollback`. */
export const postTargetsByIdAdapterRollbackResponse = z.object({
  targetId: z.string(),
  type: z.string(),
  selection: z.object({
    channel: z.string(),
    pinnedVersion: z.string().nullable(),
    rollbackVersion: z.string().nullable(),
    changedAt: timestamp.nullable(),
    changedByUserId: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  effective: z.object({
    source: z.enum(['stable', 'canary', 'pin']),
    release: z.object({
      adapterVersion: z.string(),
      connectorApiVersion: z.number(),
      channel: z.enum(['stable', 'canary']),
      supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
      rollout: z.enum(['disabled', 'general', 'controlled']),
      deprecationDate: z.string().nullable(),
      certification: z.object({
        contractVersion: z.number(),
        status: z.enum(['failed', 'passed', 'partial', 'not-run']),
        verifiedAt: z.string().nullable(),
        evidence: z.string(),
        capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
      }),
    }),
  }).nullable(),
  resolutionError: z.string().nullable(),
  releases: z.array(z.object({
    adapterVersion: z.string(),
    connectorApiVersion: z.number(),
    channel: z.enum(['stable', 'canary']),
    supportState: z.enum(['unavailable', 'supported', 'preview', 'deprecated']),
    rollout: z.enum(['disabled', 'general', 'controlled']),
    deprecationDate: z.string().nullable(),
    certification: z.object({
      contractVersion: z.number(),
      status: z.enum(['failed', 'passed', 'partial', 'not-run']),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
      capabilities: z.array(z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement'])),
    }),
  })),
  capabilities: z.array(z.object({
    capability: z.enum(['create_container', 'move_container', 'create_account', 'update_account', 'enable_account', 'disable_account', 'archive_account', 'delete_account', 'rename_account', 'grant_entitlement', 'revoke_entitlement']),
    certified: z.boolean(),
    refusal: z.string().nullable(),
  })),
  warnings: z.array(z.string()),
  writesBlockedReason: z.string().nullable(),
  deprecationOverride: z.object({
    version: z.string(),
    reason: z.string().nullable(),
    grantedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    grantedByUserId: z.string().nullable(),
    active: z.boolean(),
  }).nullable(),
});

/** `GET /targets/:id/conflicts/adoption-preview`. */
export const getTargetsByIdConflictsAdoptionPreviewResponse = z.object({
  accounts: z.array(z.object({
    personId: z.string(),
    givenName: z.string(),
    familyName: z.string(),
    businessEmail: z.string().nullable(),
    correlationKey: z.string(),
    candidate: z.object({
      anchor: z.string(),
      dn: z.string(),
      attributes: z.record(z.string(), z.array(z.string())),
      correlationKey: z.string(),
      matchedBy: z.enum(['name', 'email']),
    }).nullable(),
  })),
});

/** `POST /targets/:id/entitlements/refresh`. */
export const postTargetsByIdEntitlementsRefreshResponse = z.object({
  present: z.number(),
  missing: z.number(),
  unidentifiable: z.number(),
});

/** `PUT /targets/:id/placements/:personId`. */
export const putTargetsByIdPlacementsByPersonIdResponse = z.object({
  moved: z.boolean(),
  message: z.string(),
});

/** `POST /targets/test`. */
export const postTargetsTestResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  sampleCounts: z.object({
    orgUnit: z.number(),
    user: z.number(),
    group: z.number(),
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
