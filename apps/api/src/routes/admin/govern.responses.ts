import { z } from 'zod';

/**
 * What the routes in `govern.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /govern/snapshots`. */
export const getGovernSnapshotsResponse = z.object({
  snapshots: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    kind: z.string(),
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    asOf: timestamp,
    scope: z.unknown(),
    holdingCount: z.number().int(),
    unattributableCount: z.number().int(),
    coverageGapCount: z.number().int(),
    unattributedAccountCount: z.number().int(),
    personCount: z.number().int(),
    personsWithActiveContract: z.number().int(),
    countsByResourceKind: z.unknown(),
    error: z.string().nullable(),
  })),
});

/** `GET /govern/snapshots/:id/rule-candidates`. */
export const getGovernSnapshotsByIdRuleCandidatesResponse = z.object({
  candidates: z.array(z.object({
    field: z.enum(['location', 'jobTitle', 'department', 'employer']),
    value: z.string(),
    resourceKey: z.string(),
    resourceName: z.string(),
    holders: z.number(),
    population: z.number(),
    confidence: z.number(),
    outsideHolders: z.number(),
  })),
});

/** `GET /govern/reports/system`. */
export const getGovernReportsSystemResponse = z.object({
  header: z.object({
    snapshotId: uuid.optional(),
    asOf: timestamp.optional(),
    live: z.boolean(),
    sources: z.array(z.object({
      sourceKind: z.string(),
      sourceId: z.string(),
      sourceName: z.string(),
      lastSuccessfulReadAt: timestamp.nullable(),
      completeness: z.string(),
      staleness: z.string(),
      ageHours: z.number().int().nullable(),
      gapCount: z.number().int(),
    })).optional(),
    coverageGapCount: z.number().int().optional(),
    unattributableCount: z.number().int().optional(),
    unattributedAccountCount: z.number().int().optional(),
    scopeDescription: z.string().optional(),
    computedAt: z.string().optional(),
    exportable: z.boolean().optional(),
    caveat: z.string().optional(),
  }),
  body: z.object({
    rows: z.array(z.object({
      subjectKey: z.string(),
      personId: z.string().nullable(),
      displayName: z.string(),
      bucket: z.enum(['other', 'no_active_contract', 'unattributable', 'unattributed_account']),
      resources: z.array(z.object({
        resourceKind: z.enum(['application', 'targetAccount', 'targetEntitlement', 'syntraGroup', 'syntraRole', 'syntraUser']),
        resourceId: uuid,
        resourceName: z.string(),
        state: z.string(),
        observedAt: timestamp,
        provenance: z.string(),
        lastCertifiedAt: z.string().nullable(),
        lastCertifiedBy: z.string().nullable(),
      })),
    })),
    holderCount: z.object({
      known: z.boolean(),
      reason: z.string().optional(),
      value: z.number().int().optional(),
    }),
    withheldForScope: z.number().optional(),
  }),
});

/** `GET /govern/reports/person/:personId`. */
export const getGovernReportsPersonByPersonIdResponse = z.object({
  header: z.object({
    snapshotId: uuid.optional(),
    asOf: timestamp.optional(),
    live: z.boolean(),
    sources: z.array(z.object({
      sourceKind: z.string(),
      sourceId: z.string(),
      sourceName: z.string(),
      lastSuccessfulReadAt: timestamp.nullable(),
      completeness: z.string(),
      staleness: z.string(),
      ageHours: z.number().int().nullable(),
      gapCount: z.number().int(),
    })).optional(),
    coverageGapCount: z.number().int().optional(),
    unattributableCount: z.number().int().optional(),
    unattributedAccountCount: z.number().int().optional(),
    scopeDescription: z.string().optional(),
    computedAt: z.string().optional(),
    exportable: z.boolean().optional(),
    caveat: z.string().optional(),
  }),
  body: z.object({
    personId: uuid,
    displayName: z.string(),
    accounts: z.array(z.string()),
    holdings: z.array(z.object({
      systemKind: z.string(),
      systemId: z.string(),
      resourceKind: z.enum(['application', 'targetAccount', 'targetEntitlement', 'syntraGroup', 'syntraRole', 'syntraUser']),
      resourceId: z.string(),
      resourceName: z.string(),
      state: z.string(),
      privileged: z.boolean(),
      observedAt: timestamp,
      observedVia: z.string(),
      firstSeenAt: timestamp,
      provenance: z.string(),
      attributions: z.array(z.object({
        kind: z.string(),
        detail: z.record(z.string(), z.unknown()),
      })),
      lastCertifiedAt: z.string().nullable(),
    })),
    dormancy: z.array(z.object({
      userId: uuid,
      login: z.string(),
      lastSuccessfulSignInAt: z.string().nullable(),
      lastAttemptAt: z.string().nullable(),
      dormantDays: z.number().nullable(),
      caveat: z.string(),
    })),
  }),
});

/** `GET /govern/reports/changes`. */
export const getGovernReportsChangesResponse = z.object({
  header: z.object({
    snapshotId: uuid.optional(),
    asOf: timestamp.optional(),
    live: z.boolean(),
    sources: z.array(z.object({
      sourceKind: z.string(),
      sourceId: z.string(),
      sourceName: z.string(),
      lastSuccessfulReadAt: timestamp.nullable(),
      completeness: z.string(),
      staleness: z.string(),
      ageHours: z.number().int().nullable(),
      gapCount: z.number().int(),
    })).optional(),
    coverageGapCount: z.number().int().optional(),
    unattributableCount: z.number().int().optional(),
    unattributedAccountCount: z.number().int().optional(),
    scopeDescription: z.string().optional(),
    computedAt: z.string().optional(),
    exportable: z.boolean().optional(),
    caveat: z.string().optional(),
  }),
  body: z.object({
    fromSnapshotId: uuid,
    toSnapshotId: uuid,
    snapshotsOverPeriod: z.number().int(),
    limitation: z.string(),
    observedChanges: z.array(z.object({
      subjectKey: z.string(),
      personId: uuid.nullable(),
      resourceName: z.string(),
      change: z.string(),
      explained: z.boolean(),
      auditEventSequence: z.number().int().nullable(),
    })),
    recordedActionsTruncated: z.boolean(),
    recordedActions: z.array(z.object({
      sequence: z.number(),
      action: z.string(),
      occurredAt: z.string(),
      actorUserId: z.string().nullable(),
    })),
    actionsWithNoObservedChange: z.number().int(),
    withheldForScope: z.number().int().optional(),
  }),
});

/** `GET /govern/reports/approval`. */
export const getGovernReportsApprovalResponse = z.object({
  header: z.object({
    snapshotId: uuid.optional(),
    asOf: timestamp.optional(),
    live: z.boolean(),
    sources: z.array(z.object({
      sourceKind: z.string(),
      sourceId: uuid,
      sourceName: z.string(),
      lastSuccessfulReadAt: timestamp.nullable(),
      completeness: z.string(),
      staleness: z.string(),
      ageHours: z.number().int().nullable(),
      gapCount: z.number().int(),
    })).optional(),
    coverageGapCount: z.number().int().optional(),
    unattributableCount: z.number().int().optional(),
    unattributedAccountCount: z.number().int().optional(),
    scopeDescription: z.string().optional(),
    computedAt: z.string().optional(),
    exportable: z.boolean().optional(),
    caveat: z.string().optional(),
  }),
  body: z.object({
    hasApprovalRecord: z.boolean(),
    statement: z.string(),
    attributionKinds: z.array(z.string()),
    requests: z.array(z.object({
      requestId: z.string().nullable(),
      productName: z.string().nullable(),
      requesterName: z.string().nullable(),
      justification: z.string().nullable(),
      endsAt: z.string().nullable(),
      approvers: z.array(z.object({
        personName: z.string(),
        decision: z.string(),
        decidedAt: z.string(),
        comment: z.string().nullable(),
      })),
    })),
  }),
});

/** `POST /govern/evidence`. */
export const postGovernEvidenceResponse = z.object({
  id: uuid,
  digest: z.string(),
  bundle: z.object({
    header: z.object({
      snapshotId: uuid,
      asOf: timestamp,
      live: z.boolean(),
      sources: z.array(z.object({
        sourceKind: z.string(),
        sourceId: uuid,
        sourceName: z.string(),
        lastSuccessfulReadAt: timestamp.nullable(),
        completeness: z.string(),
        staleness: z.string(),
        ageHours: z.number().int().nullable(),
        gapCount: z.number().int(),
      })),
      coverageGapCount: z.number().int(),
      unattributableCount: z.number().int(),
      unattributedAccountCount: z.number().int(),
      scopeDescription: z.string(),
    }),
    limitations: z.array(z.string()),
    campaignId: z.string().nullable(),
    snapshot: z.object({
      id: uuid,
      asOf: timestamp,
      holdingCount: z.number().int(),
      unattributableCount: z.number().int(),
    }),
    coverage: z.array(z.unknown()),
    items: z.array(z.object({
      id: z.string(),
      subjectKey: z.string(),
      systemId: z.string(),
      resourceKind: z.string(),
      resourceId: z.string(),
      resourceName: z.string(),
      status: z.string(),
      statusReason: z.string().nullable(),
      coverageStatus: z.string(),
      riskFlags: z.array(z.string()),
      observedAt: z.string(),
      holdingSnapshotId: z.string(),
      attributions: z.unknown(),
    })),
    decisions: z.array(z.object({
      id: z.string(),
      itemId: z.string(),
      personId: z.string(),
      decision: z.string(),
      comment: z.string().nullable(),
      decidedAt: z.string(),
      itemOpenedAt: z.string(),
      neverOpened: z.boolean(),
      viaBulk: z.boolean(),
      bulkSize: z.number().nullable(),
      sessionDecisionOrdinal: z.number(),
      coverageAtDecision: z.unknown(),
    })),
    reviewers: z.array(z.object({
      itemId: z.string(),
      personId: z.string(),
      via: z.string(),
      assignedAt: z.string(),
      unassignedAt: z.string().nullable(),
      unassignedReason: z.string().nullable(),
    })),
    notifications: z.array(z.object({
      template: z.string(),
      to: z.string(),
      createdAt: z.string(),
      sentAt: z.string().nullable(),
    })),
    notificationLimitation: z.string().nullable(),
    dispatches: z.array(z.object({
      itemId: z.string().nullable(),
      route: z.string(),
      status: z.string(),
      message: z.string().nullable(),
      sequence: z.number(),
      dispatchedAt: z.string().nullable(),
      confirmedAt: z.string().nullable(),
      appliedAt: z.string().nullable(),
    })),
    chain: z.object({
      fromSequence: z.number().int(),
      toSequence: z.number().int(),
      result: z.string(),
      headSequence: z.number().int(),
      headHash: z.string(),
    }),
    digest: z.string(),
  }),
});

/** `GET /govern/findings`. */
export const getGovernFindingsResponse = z.object({
  findings: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    kind: z.string(),
    severity: z.string(),
    subjectRefType: z.string(),
    subjectRefId: z.string(),
    detail: z.unknown(),
    driftFindingId: z.string().nullable(),
    status: z.string(),
    ownerPersonId: z.string().nullable(),
    dueAt: timestamp.nullable(),
    acceptedReason: z.string().nullable(),
    acceptedUntil: timestamp.nullable(),
    resolvedBySnapshotId: z.string().nullable(),
    resolvedAt: timestamp.nullable(),
    firstSeenAt: timestamp,
    lastSeenAt: timestamp,
  })),
});

/** `GET /govern/remediation`. */
export const getGovernRemediationResponse = z.object({
  items: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    kind: z.string(),
    ownerPersonId: uuid,
    dueAt: timestamp,
    findingId: z.string().nullable(),
    campaignItemId: z.string().nullable(),
    description: z.string(),
    deepLink: z.string(),
    status: z.string(),
    resolutionComment: z.string().nullable(),
    resolvedByUserId: z.string().nullable(),
    resolvedAt: timestamp.nullable(),
    createdAt: timestamp,
  })),
});

/** `GET /govern/orphans`. */
export const getGovernOrphansResponse = z.object({
  proposals: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    systemId: uuid,
    accountRef: z.string(),
    proposedPersonId: uuid,
    method: z.string(),
    confidence: z.number(),
    status: z.string(),
    decidedByUserId: z.string().nullable(),
    decidedAt: timestamp.nullable(),
    decidedReason: z.string().nullable(),
    createdAt: timestamp,
  })),
});

/** `GET /govern/integrity`. */
export const getGovernIntegrityResponse = z.object({
  headSequence: z.number().int(),
  headHash: z.string(),
  lastCheckpoint: z.object({
    sequence: z.number(),
    verifiedAt: timestamp,
    signed: z.boolean(),
    keyId: z.string().nullable(),
    signatureState: z.enum(['none', 'signed_and_verified', 'unsigned_no_signer_configured', 'unsigned_while_signer_configured', 'unknown_key', 'invalid']),
  }).nullable(),
  lastCheck: z.object({
    fromSequence: z.number(),
    toSequence: z.number(),
    result: z.string(),
    startedAt: timestamp,
    mode: z.string(),
  }).nullable(),
  checkpointStatement: z.string(),
  anchoring: z.object({
    configured: z.boolean(),
    lastAnchoredSequence: z.number().nullable(),
    statement: z.string(),
  }),
});

/** `POST /govern/integrity/verify`. */
export const postGovernIntegrityVerifyResponse = z.object({
  fromSequence: z.number().int(),
  toSequence: z.number().int(),
  result: z.enum(['valid', 'broken']),
  brokenAtSequence: z.number().int().nullable(),
  durationMs: z.number(),
  checkpointSequence: z.number().int().nullable(),
  signatureState: z.enum(['signed_and_verified', 'unsigned_no_signer_configured', 'unsigned_while_signer_configured', 'unknown_key', 'invalid']).nullable(),
});

/** `POST /govern/integrity/verify-full`. */
export const postGovernIntegrityVerifyFullResponse = z.object({
  fromSequence: z.number().int(),
  toSequence: z.number().int(),
  result: z.enum(['valid', 'broken']),
  brokenAtSequence: z.number().int().nullable(),
  durationMs: z.number(),
});

/** `POST /govern/dormancy/run`. */
export const postGovernDormancyRunResponse = z.object({
  enqueued: z.string(),
});

/** `GET /govern/settings`. */
export const getGovernSettingsResponse = z.object({
  id: uuid,
  tenantId: uuid,
  snapshotSchedule: z.string().nullable(),
  snapshotRetentionDays: z.number().int(),
  defaultFreshnessSlaHours: z.number().int(),
  maxSnapshotAgeDays: z.number().int(),
  batchThresholdPercent: z.number(),
  perResourceThresholdPercent: z.number(),
  personPopulationDropPercent: z.number(),
  minimumCoveragePercent: z.number(),
  bulkCertifyLimit: z.number().int(),
  dispatchSlaHours: z.number().int(),
  privilegedRecertifyDays: z.number().int(),
  maxExceptionDays: z.number().int(),
  exceptionWarningDays: z.array(z.number().int()),
  minReciprocalDecisions: z.number().int(),
  reciprocityWindowDays: z.number().int(),
  lastAppliedBatchAt: timestamp.nullable(),
  personsWithActiveContractAtLastBatch: z.number().int().nullable(),
  dormancyEnabled: z.boolean(),
  dormantAfterDays: z.number().int(),
  unusedAssignmentAfterDays: z.number().int().nullable(),
  dormancyNewAccountDays: z.number().int(),
  dormancyExcludeServiceAccounts: z.boolean(),
  dormancyExcludeBreakGlass: z.boolean(),
  dormancyExcludedGroupIds: z.array(z.string()),
  lastUseTrackedSince: timestamp,
  lastUseBackfillSequence: z.number().int(),
  lastUseBackfillDoneAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** `GET /govern/campaigns`. */
export const getGovernCampaignsResponse = z.object({
  campaigns: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    description: z.string().nullable(),
    scope: z.unknown(),
    snapshotId: uuid,
    rebasedFromSnapshotId: z.string().nullable(),
    reviewerSelector: z.string(),
    reviewerConfig: z.unknown(),
    fallbackSelector: z.string(),
    fallbackConfig: z.unknown(),
    ownerPersonId: uuid,
    opensAt: timestamp,
    dueAt: timestamp,
    originalDueAt: timestamp,
    extensionCount: z.number().int(),
    recurrence: z.string().nullable(),
    allowBulkCertify: z.boolean(),
    status: z.string(),
    totalItems: z.number(),
    certifiedItems: z.number(),
    revokedItems: z.number(),
    revokeDecidedItems: z.number(),
    dispatchedItems: z.number(),
    failedItems: z.number(),
    mootItems: z.number(),
    undecidedItems: z.number(),
    blockedItems: z.number(),
    requiresChangeItems: z.number(),
    coveragePercent: z.number().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })),
});

/** `POST /govern/campaigns`. */
export const postGovernCampaignsResponse = z.object({
  id: uuid,
});

/** `POST /govern/campaigns/preview-scope`. */
export const postGovernCampaignsPreviewScopeResponse = z.object({
  holdings: z.number().int(),
  persons: z.number().int(),
  systems: z.number(),
  sample: z.array(z.object({
    subjectKey: z.string(),
    resourceName: z.string(),
  })),
});

/** `POST /govern/campaigns/preview-reviewers`. */
export const postGovernCampaignsPreviewReviewersResponse = z.object({
  resolved: z.number().int(),
  viaFallback: z.number().int(),
  blocked: z.number().int(),
  blockedSample: z.array(z.object({
    subjectKey: z.string(),
    resourceName: z.string(),
    reason: z.string(),
  })),
});

/** `POST /govern/campaigns/:id/start`. */
export const postGovernCampaignsByIdStartResponse = z.object({
  status: z.string(),
  itemCount: z.number().int(),
  blockedCount: z.number().int(),
});

/** `POST /govern/campaigns/:id/revocations`. */
export const postGovernCampaignsByIdRevocationsResponse = z.object({
  batchId: uuid,
  status: z.string(),
  requiresConfirmation: z.boolean(),
  blockedReason: z.string().nullable(),
});

/** `GET /govern/batches/:id`. */
export const getGovernBatchesByIdResponse = z.object({
  batch: z.object({
    id: uuid,
    tenantId: uuid,
    campaignId: uuid,
    status: z.string(),
    proposedCount: z.number().int(),
    skippedCount: z.number().int(),
    dispatchedCount: z.number().int(),
    confirmedCount: z.number().int(),
    appliedCount: z.number().int(),
    failedCount: z.number().int(),
    requiresChangeCount: z.number().int(),
    cancelledCount: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    confirmedByUserId: z.string().nullable(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    error: z.string().nullable(),
  }),
  dispatches: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    batchId: uuid,
    itemId: uuid.nullable(),
    holdingDescriptor: z.unknown(),
    route: z.string(),
    status: z.string(),
    grantId: z.string().nullable(),
    revocationOrderId: z.string().nullable(),
    remediationItemId: z.string().nullable(),
    message: z.string().nullable(),
    sequence: z.number().int(),
    dispatchedAt: timestamp.nullable(),
    confirmedAt: timestamp.nullable(),
    appliedAt: timestamp.nullable(),
  })),
  withheldOutOfScope: z.number().int(),
});

/** `POST /govern/batches/:id/confirm`. */
export const postGovernBatchesByIdConfirmResponse = z.object({
  status: z.string(),
  dispatched: z.number().int(),
  requiresChange: z.number().int(),
  failed: z.number().int(),
});

/** `GET /govern/sod/functions`. */
export const getGovernSodFunctionsResponse = z.object({
  functions: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    description: z.string().nullable(),
    ownerPersonId: uuid.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    resources: z.array(z.object({
      tenantId: z.string(),
      id: z.string(),
      resourceId: z.string(),
      systemId: z.string(),
      resourceKind: z.string(),
      functionId: z.string(),
    })),
  })),
});

/** `POST /govern/sod/functions`. */
export const postGovernSodFunctionsResponse = z.object({
  id: uuid,
});

/** `GET /govern/sod/rules`. */
export const getGovernSodRulesResponse = z.object({
  rules: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    functionAId: uuid,
    functionBId: uuid,
    severity: z.string(),
    rationale: z.string(),
    exceptionWorkflowId: z.string().nullable(),
    enabled: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
    functionA: z.object({
      id: uuid,
      tenantId: uuid,
      name: z.string(),
      description: z.string().nullable(),
      ownerPersonId: uuid.nullable(),
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    functionB: z.object({
      id: uuid,
      tenantId: uuid,
      name: z.string(),
      description: z.string().nullable(),
      ownerPersonId: uuid.nullable(),
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  })),
});

/** `POST /govern/sod/rules/preview`. */
export const postGovernSodRulesPreviewResponse = z.object({
  violatingPersons: z.number().int(),
  sample: z.array(z.object({
    personId: z.string(),
    displayName: z.string(),
  })),
  unevaluableSubjects: z.number().int(),
});

/** `GET /govern/sod/violations`. */
export const getGovernSodViolationsResponse = z.object({
  violations: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    ruleId: uuid,
    personId: uuid,
    holdingsA: z.unknown(),
    holdingsB: z.unknown(),
    contractsA: z.unknown(),
    contractsB: z.unknown(),
    severity: z.string(),
    status: z.string(),
    exceptionId: z.string().nullable(),
    firstSeenAt: timestamp,
    lastSeenAt: timestamp,
    lastSnapshotId: uuid,
    rule: z.object({
      id: uuid,
      name: z.string(),
      rationale: z.string(),
    }),
  })),
});

/** `GET /govern/sod/graph`. */
export const getGovernSodGraphResponse = z.object({
  findings: z.array(z.object({
    tenantId: z.string(),
    id: z.string(),
    status: z.string(),
    kind: z.string(),
    ownerPersonId: z.string().nullable(),
    lastSeenAt: timestamp,
    resolvedAt: timestamp.nullable(),
    dueAt: timestamp.nullable(),
    detail: z.unknown(),
    firstSeenAt: timestamp,
    subjectRefType: z.string(),
    subjectRefId: z.string(),
    severity: z.string(),
    driftFindingId: z.string().nullable(),
    acceptedReason: z.string().nullable(),
    acceptedUntil: timestamp.nullable(),
    resolvedBySnapshotId: z.string().nullable(),
  })),
});

/** `GET /govern/campaigns/:id`. */
export const getGovernCampaignsByIdResponse = z.object({
  campaign: z.object({
    name: z.string(),
    tenantId: z.string(),
    id: z.string(),
    status: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    description: z.string().nullable(),
    fallbackSelector: z.string(),
    fallbackConfig: z.unknown(),
    ownerPersonId: z.string(),
    scope: z.unknown(),
    dueAt: timestamp,
    snapshotId: z.string(),
    rebasedFromSnapshotId: z.string().nullable(),
    reviewerSelector: z.string(),
    reviewerConfig: z.unknown(),
    opensAt: timestamp,
    originalDueAt: timestamp,
    extensionCount: z.number(),
    recurrence: z.string().nullable(),
    allowBulkCertify: z.boolean(),
    totalItems: z.number(),
    certifiedItems: z.number(),
    revokedItems: z.number(),
    revokeDecidedItems: z.number(),
    dispatchedItems: z.number(),
    failedItems: z.number(),
    mootItems: z.number(),
    undecidedItems: z.number(),
    blockedItems: z.number(),
    requiresChangeItems: z.number(),
    coveragePercent: z.number().nullable(),
  }),
  counts: z.object({
    total: z.number(),
    certified: z.number(),
    revoked: z.number(),
    revokeDecided: z.number(),
    dispatched: z.number(),
    failed: z.number(),
    requiresChange: z.number(),
    moot: z.number(),
    undecided: z.number(),
    blocked: z.number(),
  }),
  coverage: z.object({
    percent: z.number().nullable(),
    denominator: z.number(),
    statement: z.string(),
  }),
  signals: z.array(z.object({
    tenantId: z.string(),
    id: z.string(),
    personId: z.string(),
    campaignId: z.string(),
    itemsAssigned: z.number(),
    itemsDecided: z.number(),
    certifiedShare: z.number(),
    medianIntervalMs: z.number(),
    bulkShare: z.number(),
    largestBurst: z.number(),
    largestBurstMs: z.number(),
    neverOpenedShare: z.number(),
    computedAt: timestamp,
  })),
});

/** `POST /govern/campaigns/:id/rebase`. */
export const postGovernCampaignsByIdRebaseResponse = z.object({
  reopened: z.number(),
  kept: z.number(),
  untouched: z.number(),
});

/** `GET /govern/evidence/:id`. */
export const getGovernEvidenceByIdResponse = z.object({
  bundle: z.object({
    header: z.object({
      snapshotId: z.string(),
      asOf: z.string(),
      live: z.boolean(),
      sources: z.array(z.object({
        sourceKind: z.string(),
        sourceId: z.string(),
        sourceName: z.string(),
        lastSuccessfulReadAt: z.string().nullable(),
        completeness: z.string(),
        staleness: z.string(),
        ageHours: z.number().nullable(),
        gapCount: z.number(),
      })),
      coverageGapCount: z.number(),
      unattributableCount: z.number(),
      unattributedAccountCount: z.number(),
      scopeDescription: z.string(),
    }),
    limitations: z.array(z.string()),
    campaignId: z.string().nullable(),
    snapshot: z.unknown(),
    coverage: z.unknown(),
    items: z.array(z.object({
      id: z.string(),
      subjectKey: z.string(),
      systemId: z.string(),
      resourceKind: z.string(),
      resourceId: z.string(),
      resourceName: z.string(),
      status: z.string(),
      statusReason: z.string().nullable(),
      coverageStatus: z.string(),
      riskFlags: z.array(z.string()),
      observedAt: z.string(),
      holdingSnapshotId: z.string(),
      attributions: z.unknown(),
    })),
    decisions: z.array(z.object({
      id: z.string(),
      itemId: z.string(),
      personId: z.string(),
      decision: z.string(),
      comment: z.string().nullable(),
      decidedAt: z.string(),
      itemOpenedAt: z.string(),
      neverOpened: z.boolean(),
      viaBulk: z.boolean(),
      bulkSize: z.number().nullable(),
      sessionDecisionOrdinal: z.number(),
      coverageAtDecision: z.unknown(),
    })),
    reviewers: z.array(z.object({
      itemId: z.string(),
      personId: z.string(),
      via: z.string(),
      assignedAt: z.string(),
      unassignedAt: z.string().nullable(),
      unassignedReason: z.string().nullable(),
    })),
    notifications: z.array(z.object({
      template: z.string(),
      to: z.string(),
      createdAt: z.string(),
      sentAt: z.string().nullable(),
    })),
    notificationLimitation: z.string().nullable(),
    dispatches: z.array(z.object({
      itemId: z.string().nullable(),
      route: z.string(),
      status: z.string(),
      message: z.string().nullable(),
      sequence: z.number(),
      dispatchedAt: z.string().nullable(),
      confirmedAt: z.string().nullable(),
      appliedAt: z.string().nullable(),
    })),
    chain: z.object({
      fromSequence: z.number(),
      toSequence: z.number(),
      result: z.string(),
      headSequence: z.number(),
      headHash: z.string(),
    }),
    digest: z.string(),
  }),
  digestMatches: z.boolean(),
});

/** `POST /govern/snapshots`. */
export const postGovernSnapshotsResponse = z.object({
  snapshotId: z.string(),
  status: z.enum(['failed', 'complete']),
  holdingCount: z.number(),
  unattributableCount: z.number(),
  coverageGapCount: z.number(),
  eventCount: z.number(),
});

/** `GET /govern/snapshots/:id`. */
export const getGovernSnapshotsByIdResponse = z.object({
  snapshot: z.object({
    id: z.string(),
    asOf: timestamp,
    status: z.literal('complete'),
    holdingCount: z.number(),
    unattributableCount: z.number(),
    coverageGapCount: z.number(),
    unattributedAccountCount: z.number(),
    personsWithActiveContract: z.number(),
    sources: z.array(z.object({
      staleness: z.enum(['fresh', 'stale']),
      ageHours: z.number().nullable(),
      sourceKind: z.enum(['directorySource', 'targetSystem', 'syntraInternal']),
      sourceId: z.string(),
      sourceName: z.string(),
      lastRunId: z.string().nullable(),
      lastSuccessfulReadAt: timestamp.nullable(),
      lastAttemptedReadAt: timestamp.nullable(),
      completeness: z.enum(['complete', 'partial', 'unread']),
      freshnessSlaHours: z.number(),
      gapCount: z.number(),
    })),
  }),
  gapsByKind: z.array(z.object({
    kind: z.string(),
    _count: z.object({
      _all: z.number(),
    }),
  })),
});

/** `GET /govern/snapshots/:id/coverage`. */
export const getGovernSnapshotsByIdCoverageResponse = z.object({
  gaps: z.array(z.object({
    tenantId: z.string(),
    id: z.string(),
    kind: z.string(),
    resourceId: z.string().nullable(),
    reason: z.string(),
    personId: z.string().nullable(),
    systemKind: z.string().nullable(),
    systemId: z.string().nullable(),
    snapshotId: z.string(),
    accountRef: z.string().nullable(),
    sourceRunId: z.string().nullable(),
  })),
});

/** `POST /govern/sod/rules`. */
export const postGovernSodRulesResponse = z.object({
  id: z.string(),
});

/** `POST /govern/sod/violations/:id/except`. */
export const postGovernSodViolationsByIdExceptResponse = z.object({
  id: z.string(),
  status: z.string(),
});

/** `POST /govern/sources/:kind/:id/refresh`. */
export const postGovernSourcesByKindByIdRefreshResponse = z.object({
  enqueued: z.string(),
  owner: z.string(),
});
