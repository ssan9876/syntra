import { Prisma, withTenant } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { stepNeedsPerson } from './handoff-event.js';
import { transitionLifecycleStepIn } from './operation-service.js';

/**
 * How a ticket system closes a step it was handed.
 *
 * `completed` is the API's word for what the console calls **Confirm by
 * hand**: the step becomes `manual`, the same resolved status the console's
 * observation form writes, through the same `transitionLifecycleStep`.
 * `failed` fails the step, which fails the operation and puts it in front of
 * its owner.
 */
export const lifecycleStepOutcomes = ['completed', 'failed'] as const;
export type LifecycleStepOutcome = (typeof lifecycleStepOutcomes)[number];

export class LifecycleStepNotFoundError extends Error {
  constructor() {
    super('Lifecycle step not found.');
    this.name = 'LifecycleStepNotFoundError';
  }
}

/** The step is not waiting for a person, or already has the other outcome. */
export class LifecycleStepOutcomeConflictError extends Error {
  constructor(
    message: string,
    readonly current: { status: string; outcome: LifecycleStepOutcome | null; attempt: number },
  ) {
    super(message);
    this.name = 'LifecycleStepOutcomeConflictError';
  }
}

export interface RecordLifecycleStepOutcomeInput {
  operationId: string;
  stepId: string;
  outcome: LifecycleStepOutcome;
  /** The operation attempt the ticket was opened for: `attempt` in the webhook. */
  attempt: number;
  note: string | null;
  actorUserId: string;
  sourceIp: string | null;
  /** The API token the request came with, for the audit row. */
  tokenId?: string | null;
}

export interface LifecycleStepOutcomeResult {
  operationId: string;
  operationStatus: string;
  stepId: string;
  stepStatus: string;
  outcome: LifecycleStepOutcome;
  attempt: number;
  /** False when the step already had this outcome and nothing was written. */
  changed: boolean;
}

/** The outcome a settled step already has, read from its status. */
function outcomeOf(status: string): LifecycleStepOutcome | null {
  if (status === 'manual' || status === 'succeeded') return 'completed';
  if (status === 'failed') return 'failed';
  return null;
}

/**
 * Completes or fails a handed-off step.
 *
 * Idempotent on the outcome: asking again for the outcome the step already
 * has answers `changed: false` and writes nothing, not even an audit row. A
 * ticket system retries its callbacks, and each retry is not a new decision.
 * Asking for the OTHER outcome is refused; the step was settled another way,
 * in the console or by a later read-back, and the ticket is out of date.
 *
 * Acts on the operation's current attempt only. A ticket opened for an
 * earlier attempt is refused: a retry reset the step, and if it needs a
 * person again a new ticket was opened for the new attempt.
 *
 * The step row is locked first, so two identical callbacks arriving together
 * write one transition and one audit row between them.
 */
export async function recordLifecycleStepOutcome(
  tenantId: string,
  input: RecordLifecycleStepOutcomeInput,
): Promise<LifecycleStepOutcomeResult> {
  return withTenant(tenantId, async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM "LifecycleStep"
      WHERE id = ${input.stepId}::uuid AND "operationId" = ${input.operationId}::uuid
      FOR UPDATE`);
    if (locked.length === 0) throw new LifecycleStepNotFoundError();
    const step = await tx.lifecycleStep.findUniqueOrThrow({
      where: { id: input.stepId },
      include: { operation: { select: { status: true, attempt: true } } },
    });
    const current = outcomeOf(step.status);
    const attempt = step.operation.attempt;
    const state = { status: step.status, outcome: current, attempt };
    const unchanged = (): LifecycleStepOutcomeResult => ({
      operationId: input.operationId,
      operationStatus: step.operation.status,
      stepId: step.id,
      stepStatus: step.status,
      outcome: input.outcome,
      attempt,
      changed: false,
    });

    // A ticket for an earlier attempt is out of date: the retry that started
    // this attempt reset the step.
    if (input.attempt !== attempt) {
      throw new LifecycleStepOutcomeConflictError(
        `Outcome is for attempt ${input.attempt} of step "${step.title}"; attempt ${attempt} is current.`,
        state,
      );
    }
    // Only a step Syntra handed off in this attempt can be closed from
    // outside. Anything else is a step no ticket was opened for.
    if (step.handoffAttempt !== attempt) {
      throw new LifecycleStepOutcomeConflictError(`Step "${step.title}" is not waiting for a person.`, state);
    }
    if (!stepNeedsPerson(step)) {
      if (current === input.outcome) return unchanged();
      throw new LifecycleStepOutcomeConflictError(
        current === null
          ? `Step "${step.title}" is not waiting for a person. Its status is ${step.status}.`
          : `Step "${step.title}" is already ${current}.`,
        state,
      );
    }

    const actor = await tx.user.findFirst({ where: { id: input.actorUserId }, select: { displayName: true } });
    const by = actor?.displayName ?? 'API token';
    const verb = input.outcome === 'completed' ? 'Completed' : 'Failed';
    const message = input.note ? `${verb} by ${by}: ${input.note}` : `${verb} by ${by}.`;
    const evidence = {
      ...(step.evidence !== null && typeof step.evidence === 'object' && !Array.isArray(step.evidence)
        ? (step.evidence as Prisma.JsonObject)
        : {}),
      handoff: {
        outcome: input.outcome,
        attempt,
        note: input.note,
        actorUserId: input.actorUserId,
        tokenId: input.tokenId ?? null,
      },
    };
    const operation = await transitionLifecycleStepIn(
      tx,
      tenantId,
      input.operationId,
      step.key,
      input.outcome === 'completed' ? 'manual' : 'failed',
      { message, evidence: evidence as Prisma.InputJsonValue },
    );
    await tx.lifecycleCaseEvent.create({
      data: {
        tenantId,
        operationId: input.operationId,
        kind: 'step_outcome',
        actorUserId: input.actorUserId,
        message,
        metadata: { stepId: step.id, stepKey: step.key, outcome: input.outcome, attempt },
      },
    });
    await recordEvent(tx, {
      actorUserId: input.actorUserId,
      action: `lifecycle.step.${input.outcome}`,
      targetType: 'lifecycle_operation',
      targetId: input.operationId,
      outcome: 'success',
      sourceIp: input.sourceIp,
      payload: {
        stepId: step.id,
        stepKey: step.key,
        outcome: input.outcome,
        attempt,
        note: input.note,
        tokenId: input.tokenId ?? null,
      },
    });
    const updated = operation.steps.find((candidate) => candidate.id === step.id);
    return {
      operationId: operation.id,
      operationStatus: operation.status,
      stepId: step.id,
      stepStatus: updated?.status ?? step.status,
      outcome: input.outcome,
      attempt,
      changed: true,
    };
  });
}
