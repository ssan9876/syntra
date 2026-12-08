import { z } from 'zod';

/**
 * What the routes in `automate.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /automate/tasks/actions`. */
export const getAutomateTasksActionsResponse = z.object({
  actions: z.array(z.object({
    key: z.enum(['unlock_account', 'send_password_reset', 'add_group_member', 'remove_group_member']),
    label: z.string(),
    description: z.string(),
    inputs: z.array(z.object({
      key: z.string(),
      type: z.enum(['number', 'date', 'select', 'text', 'textarea', 'multiselect', 'checkbox', 'resourcePicker', 'lookup']),
      label: z.string(),
      dataSource: z.enum(['orgUnit', 'user', 'group', 'person']).optional(),
    })),
  })),
});

/** `GET /automate/tasks`. */
export const getAutomateTasksResponse = z.object({
  tasks: z.array(z.object({
    id: uuid,
    name: z.string(),
    description: z.string().nullable(),
    actionKey: z.enum(['unlock_account', 'send_password_reset', 'add_group_member', 'remove_group_member']),
    actionLabel: z.string(),
    formSchema: z.array(z.object({
      key: z.string(),
      type: z.enum(['number', 'date', 'select', 'text', 'textarea', 'multiselect', 'checkbox', 'resourcePicker', 'lookup']),
      label: z.string(),
      help: z.string().optional(),
      required: z.boolean(),
      options: z.array(z.object({
        value: z.string(),
        label: z.string(),
      })).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      maxLength: z.number().optional(),
      dataSource: z.enum(['orgUnit', 'user', 'group', 'person']).optional(),
      visibleWhen: z.object({
        field: z.string(),
        equals: z.unknown(),
      }).optional(),
    })),
    audienceCondition: z.object({
      all: z.array(z.unknown()).optional(),
      any: z.array(z.unknown()).optional(),
      not: z.unknown().optional(),
      field: z.enum(['contract.department', 'contract.jobTitle', 'contract.costCentre', 'contract.employer', 'contract.location', 'contract.fte', 'person.status', 'user.memberOfGroup', 'user.orgUnit', 'person.hasEntitlement']).optional(),
      op: z.enum(['startsWith', 'equals', 'notEquals', 'in', 'notIn', 'contains', 'isEmpty', 'isNotEmpty', 'greaterThan', 'lessThan']).optional(),
      value: z.unknown().optional(),
    }).nullable(),
    enabled: z.boolean(),
  })),
});

/** `POST /automate/tasks`. */
export const postAutomateTasksResponse = z.object({
  id: uuid,
  name: z.string(),
  description: z.string().nullable(),
  actionKey: z.enum(['unlock_account', 'send_password_reset', 'add_group_member', 'remove_group_member']),
  actionLabel: z.string(),
  formSchema: z.array(z.object({
    key: z.string(),
    type: z.enum(['number', 'date', 'select', 'text', 'textarea', 'multiselect', 'checkbox', 'resourcePicker', 'lookup']),
    label: z.string(),
    help: z.string().optional(),
    required: z.boolean(),
    options: z.array(z.object({
      value: z.string(),
      label: z.string(),
    })).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    maxLength: z.number().optional(),
    dataSource: z.enum(['orgUnit', 'user', 'group', 'person']).optional(),
    visibleWhen: z.object({
      field: z.string(),
      equals: z.unknown(),
    }).optional(),
  })),
  audienceCondition: z.object({
    all: z.array(z.unknown()).optional(),
    any: z.array(z.unknown()).optional(),
    not: z.unknown().optional(),
    field: z.enum(['contract.department', 'contract.jobTitle', 'contract.costCentre', 'contract.employer', 'contract.location', 'contract.fte', 'person.status', 'user.memberOfGroup', 'user.orgUnit', 'person.hasEntitlement']).optional(),
    op: z.enum(['startsWith', 'equals', 'notEquals', 'in', 'notIn', 'contains', 'isEmpty', 'isNotEmpty', 'greaterThan', 'lessThan']).optional(),
    value: z.unknown().optional(),
  }).nullable(),
  enabled: z.boolean(),
});

/** `PUT /automate/tasks/:id`. */
export const putAutomateTasksByIdResponse = z.object({
  id: uuid,
  name: z.string(),
  description: z.string().nullable(),
  actionKey: z.enum(['unlock_account', 'send_password_reset', 'add_group_member', 'remove_group_member']),
  actionLabel: z.string(),
  formSchema: z.array(z.object({
    key: z.string(),
    type: z.enum(['number', 'date', 'select', 'text', 'textarea', 'multiselect', 'checkbox', 'resourcePicker', 'lookup']),
    label: z.string(),
    help: z.string().optional(),
    required: z.boolean(),
    options: z.array(z.object({
      value: z.string(),
      label: z.string(),
    })).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    maxLength: z.number().optional(),
    dataSource: z.enum(['orgUnit', 'user', 'group', 'person']).optional(),
    visibleWhen: z.object({
      field: z.string(),
      equals: z.unknown(),
    }).optional(),
  })),
  audienceCondition: z.object({
    all: z.array(z.unknown()).optional(),
    any: z.array(z.unknown()).optional(),
    not: z.unknown().optional(),
    field: z.enum(['contract.department', 'contract.jobTitle', 'contract.costCentre', 'contract.employer', 'contract.location', 'contract.fte', 'person.status', 'user.memberOfGroup', 'user.orgUnit', 'person.hasEntitlement']).optional(),
    op: z.enum(['startsWith', 'equals', 'notEquals', 'in', 'notIn', 'contains', 'isEmpty', 'isNotEmpty', 'greaterThan', 'lessThan']).optional(),
    value: z.unknown().optional(),
  }).nullable(),
  enabled: z.boolean(),
});

/** `GET /automate/tasks/:id/runs`. */
export const getAutomateTasksByIdRunsResponse = z.object({
  runs: z.array(z.object({
    tenantId: z.string(),
    id: z.string(),
    createdAt: timestamp,
    message: z.string(),
    outcome: z.string(),
    taskId: z.string(),
    runByUserId: z.string(),
    subjectUserId: z.string().nullable(),
    values: z.unknown(),
  })),
});

/** `GET /automate/products`. */
export const getAutomateProductsResponse = z.object({
  products: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    slug: z.string(),
    description: z.string().nullable(),
    category: z.string().nullable(),
    iconUrl: z.string().nullable(),
    requestInstructions: z.string().nullable(),
    kind: z.string(),
    audienceCondition: z.unknown(),
    workflowId: uuid,
    formSchema: z.unknown(),
    durationMode: z.string(),
    defaultDurationDays: z.number().int().nullable(),
    maxDurationDays: z.number().int().nullable(),
    defaultDurationMinutes: z.number().int().nullable(),
    maxDurationMinutes: z.number().int().nullable(),
    ownerPersonId: z.string().nullable(),
    ownerGroupId: z.string().nullable(),
    status: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    grants: z.array(z.object({
      id: uuid,
      tenantId: uuid,
      productId: uuid,
      resourceType: z.string(),
      resourceId: uuid,
      targetSystemId: z.string().nullable(),
      optional: z.boolean(),
    })),
  })),
});

/** `POST /automate/products/audience-preview`. */
export const postAutomateProductsAudiencePreviewResponse = z.object({
  matched: z.number().int(),
  total: z.number().int(),
  sample: z.array(z.object({
    personId: uuid,
    displayName: z.string(),
  })),
});

/** `GET /automate/workflows`. */
export const getAutomateWorkflowsResponse = z.object({
  workflows: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    description: z.string().nullable(),
    enabled: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
    stages: z.array(z.object({
      name: z.string(),
      tenantId: z.string(),
      id: z.string(),
      onTimeout: z.string(),
      sequence: z.number(),
      workflowId: z.string(),
      selector: z.string(),
      selectorConfig: z.unknown(),
      quorum: z.string(),
      fallbackSelector: z.string().nullable(),
      fallbackConfig: z.unknown(),
      slaHours: z.number(),
      escalationSelector: z.string().nullable(),
      escalationConfig: z.unknown(),
      expiryHours: z.number().nullable(),
    })),
    productCount: z.number().int(),
  })),
});

/** `POST /automate/workflows`. */
export const postAutomateWorkflowsResponse = z.object({
  id: uuid,
});

/** `POST /automate/workflows/resolution-preview`. */
export const postAutomateWorkflowsResolutionPreviewResponse = z.object({
  stages: z.array(z.object({
    sequence: z.number(),
    name: z.string(),
    selector: z.enum(['group', 'person', 'role', 'resourceOwner', 'manager', 'managerChain', 'productOwner']),
    quorum: z.enum(['any', 'all']),
    usedFallback: z.boolean(),
    approvers: z.array(z.object({
      personId: z.string(),
      displayName: z.string(),
      via: z.string(),
    })),
    dropped: z.array(z.object({
      personId: z.string(),
      displayName: z.string(),
      reason: z.enum(['subject', 'submitter', 'no_user', 'inactive_user', 'no_active_contract']),
    })),
    blocked: z.boolean(),
  })),
});

/** `GET /automate/requests`. */
export const getAutomateRequestsResponse = z.object({
  requests: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    productId: uuid.nullable(),
    subjectPersonId: uuid,
    requestedByUserId: uuid,
    requestedByPersonId: uuid.nullable(),
    origin: z.string(),
    resourceType: z.string().nullable(),
    resourceId: z.string().nullable(),
    justification: z.string().nullable(),
    formValues: z.unknown(),
    requestedDurationDays: z.number().int().nullable(),
    requestedDurationMinutes: z.number().int().nullable(),
    replacesGrantId: z.string().nullable(),
    status: z.string(),
    statusReason: z.string().nullable(),
    submittedAt: timestamp,
    decidedAt: timestamp.nullable(),
    fulfilledAt: timestamp.nullable(),
    dispatchedAt: timestamp.nullable(),
    product: z.object({
      name: z.string(),
    }).nullable(),
    items: z.array(z.object({
      id: uuid,
      tenantId: uuid,
      requestId: uuid,
      resourceType: z.string(),
      resourceId: uuid,
      targetSystemId: z.string().nullable(),
      status: z.string(),
      provisionActionId: z.string().nullable(),
      grantId: z.string().nullable(),
      message: z.string().nullable(),
    })),
  })),
});

/** `POST /automate/requests/:id/decide`. */
export const postAutomateRequestsByIdDecideResponse = z.object({
  status: z.enum(['pending_approval', 'blocked_no_approver', 'approved', 'awaiting_fulfilment', 'fulfilled', 'partially_fulfilled', 'fulfilment_failed', 'rejected', 'cancelled', 'expired']),
});

/** `GET /automate/sweeps`. */
export const getAutomateSweepsResponse = z.object({
  sweeps: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    expireCount: z.number().int(),
    lapseCount: z.number().int(),
    reviewFlagCount: z.number().int(),
    personsWithActiveContract: z.number().int(),
    personsUnprocessable: z.number().int(),
    internalGrantsInTenant: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    confirmedByUserId: z.string().nullable(),
    error: z.string().nullable(),
  })),
});

/** `POST /automate/sweeps`. */
export const postAutomateSweepsResponse = z.object({
  id: uuid,
  status: z.string(),
  requiresConfirmation: z.boolean(),
  blockedReason: z.string().nullable(),
});

/** `POST /automate/sweeps/:id/apply`. */
export const postAutomateSweepsByIdApplyResponse = z.object({
  status: z.string(),
  applied: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
});

/** `GET /automate/settings`. */
export const getAutomateSettingsResponse = z.object({
  id: uuid,
  tenantId: uuid,
  sweepSchedule: z.string().nullable(),
  sweepThresholdPercent: z.number(),
  perProductSweepThresholdPercent: z.number(),
  personPopulationDropPercent: z.number(),
  fulfilmentSlaHours: z.number().int(),
  expiryWarningDays: z.array(z.number().int()),
  preHireHorizonDays: z.number().int(),
  maxDelegationDays: z.number().int(),
  maxApprovers: z.number().int(),
  delegatedBulkLimit: z.number().int(),
  lastAppliedSweepAt: timestamp.nullable(),
  personsWithActiveContractAtLastSweep: z.number().int().nullable(),
  grantExpiryHoldMinimum: z.number().int(),
  grantExpiryHeldAt: timestamp.nullable(),
  grantExpiryHeldCount: z.number().int().nullable(),
  grantExpiryReleasedThrough: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
