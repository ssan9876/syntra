import type { TenantClient } from '@syntra/db';
import { enqueueWebhooks } from '../notify/webhook-service.js';

/**
 * The webhook event a ticket system subscribes to, in the `lifecycle-steps`
 * group of `WEBHOOK_EVENT_GROUPS`.
 */
export const LIFECYCLE_STEP_MANUAL_EVENT = 'lifecycle-step-manual';

/** Where a mail or a ticket points. Relative when no public URL is configured. */
export function lifecycleOperationUrl(operationId: string, publicUrl?: string): string {
  return `${publicBase(publicUrl)}/admin/lifecycle-operations/${operationId}`;
}

/** The API call that closes a handed-off step. Relative when no public URL is configured. */
export function lifecycleStepOutcomeUrl(operationId: string, stepId: string, publicUrl?: string): string {
  return `${publicBase(publicUrl)}/api/admin/lifecycle-operations/${operationId}/steps/${stepId}/outcome`;
}

function publicBase(publicUrl?: string): string {
  return (publicUrl ?? process.env.PUBLIC_URL ?? '').replace(/\/$/, '');
}

/** The words HR and ticket systems use for the three operation kinds. */
export function lifecyclePhase(kind: string): string {
  switch (kind) {
    case 'onboard':
      return 'joiner';
    case 'move':
      return 'mover';
    case 'offboard':
      return 'leaver';
    default:
      return kind;
  }
}

/**
 * Whether a step waits for a person.
 *
 * In this codebase that is one state: the target step is `running` and the
 * target's read-back did not prove the change (`read_back_incomplete`). The
 * receipt behind it is `verification_pending`, the console lists it as
 * awaiting verification, and an operator settles it with **Record observed
 * state** and **Confirm by hand**, which moves the step to `manual`. `manual`
 * is the RESOLVED state, not the waiting one.
 */
export function stepNeedsPerson(step: { status: string; responseCategory: string | null }): boolean {
  return step.status === 'running' && step.responseCategory === 'read_back_incomplete';
}

/** The `data` of a `lifecycle-step-manual` delivery. */
export interface LifecycleStepManualData {
  operationId: string;
  /** `joiner`, `mover` or `leaver`; any other operation kind as stored. */
  operationKind: string;
  /** The stored kind: `onboard`, `move`, `offboard`. */
  lifecycleKind: string;
  /** The operation attempt this ticket is for. Send it back with the outcome. */
  attempt: number;
  stepId: string;
  stepKey: string;
  stepName: string;
  /** What the step says now, for the ticket's description. */
  message: string | null;
  personId: string | null;
  personName: string | null;
  /** The first target waiting for verification, or null. */
  targetId: string | null;
  targetName: string | null;
  targets: { id: string; name: string }[];
  /** The service-level deadline, when the lifecycle policy set one. */
  dueAt: string | null;
  consoleUrl: string;
  /** Where to POST `{ "outcome": "completed" | "failed", "attempt": <attempt> }`. */
  outcomeUrl: string;
}

/**
 * Writes the `lifecycle-step-manual` delivery for a step, once per attempt.
 *
 * Called inside the transaction that moved the step, so the step update and
 * the delivery commit together. The claim is the `handoffAttempt` column,
 * set with a conditional update: a second transition into the same state in
 * the same attempt, or two workers racing, find it already at this attempt
 * and write nothing. A retry increments the operation's attempt, so a step
 * that needs a person again opens a new ticket. Returns whether this call
 * wrote it.
 */
export async function announceStepNeedsPerson(
  tx: TenantClient,
  operation: { id: string; kind: string; attempt: number; personId: string | null; sloDeadlineAt: Date | null },
  step: { id: string; key: string; title: string; message: string | null },
  options: { now?: Date; publicUrl?: string } = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  const claimed = await tx.lifecycleStep.updateMany({
    where: {
      id: step.id,
      OR: [{ handoffAttempt: null }, { handoffAttempt: { lt: operation.attempt } }],
    },
    data: { handoffAttempt: operation.attempt, handoffAt: now },
  });
  if (claimed.count === 0) return false;

  const [person, receipts] = await Promise.all([
    operation.personId
      ? tx.person.findFirst({ where: { id: operation.personId }, select: { givenName: true, familyName: true } })
      : null,
    tx.personProvisionReceipt.findMany({
      where: { requestKey: operation.id, status: 'verification_pending' },
      select: { targetSystemId: true, targetName: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const targets = [
    ...new Map(receipts.map((receipt) => [receipt.targetSystemId, { id: receipt.targetSystemId, name: receipt.targetName }])).values(),
  ];
  const data: LifecycleStepManualData = {
    operationId: operation.id,
    operationKind: lifecyclePhase(operation.kind),
    lifecycleKind: operation.kind,
    attempt: operation.attempt,
    stepId: step.id,
    stepKey: step.key,
    stepName: step.title,
    message: step.message,
    personId: operation.personId,
    personName: person ? `${person.givenName} ${person.familyName}` : null,
    targetId: targets[0]?.id ?? null,
    targetName: targets[0]?.name ?? null,
    targets,
    dueAt: operation.sloDeadlineAt?.toISOString() ?? null,
    consoleUrl: lifecycleOperationUrl(operation.id, options.publicUrl),
    outcomeUrl: lifecycleStepOutcomeUrl(operation.id, step.id, options.publicUrl),
  };
  await enqueueWebhooks(
    tx,
    [
      {
        event: LIFECYCLE_STEP_MANUAL_EVENT,
        requestId: operation.id,
        // Nobody was mailed. The ticket system decides who it is for.
        recipients: [],
        data: data as unknown as Record<string, unknown>,
      },
    ],
    now,
  );
  return true;
}
