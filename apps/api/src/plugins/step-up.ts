import type { FastifyRequest } from 'fastify';
import { isRecentElevation, recordEvent, STEP_UP_MAX_AGE_MS } from '@syntra/core';
import { ProblemError } from './problem-json.js';

export interface StepUpRefusal {
  /** The audit action the refused operation would have written. */
  action: string;
  targetType: string;
  targetId: string | null;
  payload?: Record<string, unknown>;
  /** What was refused, as the start of a sentence: "Restoring a backup". */
  doing: string;
}

/**
 * Refuses unless the session was elevated within `STEP_UP_MAX_AGE_MS`. A
 * token never passes: it has no elevation to be recent. The refusal is
 * audited as a failure of the operation it stopped.
 */
export async function requireRecentElevation(
  request: FastifyRequest,
  refusal: StepUpRefusal,
): Promise<void> {
  if (!request.session.viaToken && isRecentElevation(request.session)) return;
  await request.db((tx) =>
    recordEvent(tx, {
      actorUserId: request.session.userId,
      action: refusal.action,
      targetType: refusal.targetType,
      targetId: refusal.targetId,
      outcome: 'failure',
      sourceIp: request.ip,
      payload: { ...refusal.payload, reason: 'step_up_required' },
    }),
  );
  throw new ProblemError(
    403,
    'step-up-required',
    'Confirm it is you first',
    `${refusal.doing} needs a console session from the last ${STEP_UP_MAX_AGE_MS / 60_000} minutes. Elevate again, then retry.`,
  );
}
