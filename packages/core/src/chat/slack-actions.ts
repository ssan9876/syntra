import { Prisma, withTenant } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { DecisionRefusedError, recordDecision, type DecisionOptions } from '../automate/decision-service.js';
import { displayNames } from '../automate/notify.js';
import { userForSlack } from './link-service.js';

/**
 * What pressing Approve in Slack came to.
 *
 *   decided   the decision was recorded; the message is updated
 *   already   it had been decided before; the message is updated to say by whom
 *   refused   nothing happened; only the person who pressed is told why
 */
export type SlackApproveOutcome =
  | { kind: 'decided'; summary: string; text: string }
  | { kind: 'already'; summary: string; text: string }
  | { kind: 'refused'; reason: string; text: string };

export interface SlackApproveInput {
  /** From the verified payload: `team.id`, already compared with the connection's. */
  teamId: string;
  /** From the verified payload: `user.id`. */
  slackUserId: string;
  /** From the button's value, already checked to be a UUID. */
  requestId: string;
  sourceIp: string | null;
}

async function refuse(
  tenantId: string,
  actorUserId: string | null,
  input: SlackApproveInput,
  reason: string,
  text: string,
): Promise<SlackApproveOutcome> {
  await withTenant(tenantId, (tx) =>
    recordEvent(tx, {
      actorUserId,
      action: 'chat.slack_decision_refused',
      targetType: 'AccessRequest',
      targetId: input.requestId,
      outcome: 'failure',
      sourceIp: input.sourceIp,
      payload: { reason, decidedVia: 'slack', slackUserId: input.slackUserId, teamId: input.teamId },
    }),
  );
  return { kind: 'refused', reason, text };
}

/** Who decided a request that is no longer open, in one sentence. */
async function decidedText(tenantId: string, requestId: string, status: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const last = await tx.approvalDecision.findFirst({
      where: { step: { requestId } },
      orderBy: { decidedAt: 'desc' },
      select: { personId: true, decision: true },
    });
    if (status === 'cancelled') return 'Withdrawn by the requester.';
    if (status === 'expired') return 'Expired without a decision.';
    if (status === 'blocked_no_approver') return 'Request has no approver. An administrator decides it in the console.';
    if (last === null) return status === 'rejected' ? 'Refused automatically.' : 'Already decided.';
    const names = await displayNames(tx, { personIds: [last.personId] });
    const who = names.get(`person:${last.personId}`) ?? 'an approver';
    if (status === 'rejected') {
      return last.decision === 'reject' ? `Already decided: refused by ${who}.` : 'Refused automatically.';
    }
    return `Already decided: approved by ${who}.`;
  });
}

/**
 * The Approve button. Makes the SAME `recordDecision` call the portal makes,
 * for the Syntra account the pressing Slack user connected themselves, and
 * nothing the portal would not do: approving there needs no reason and no
 * step-up, which is why approving here is allowed at all. Refusing needs a
 * reason, so refusing opens Syntra.
 */
export async function approveFromSlack(
  tenantId: string,
  input: SlackApproveInput,
  options: DecisionOptions = {},
): Promise<SlackApproveOutcome> {
  const context = await withTenant(tenantId, async (tx) => {
    const user = await userForSlack(tx, input.teamId, input.slackUserId);
    if (user === null) return { user: null, request: null, summary: '' } as const;
    const request = await tx.accessRequest.findUnique({
      where: { id: input.requestId },
      select: { id: true, status: true, subjectPersonId: true, product: { select: { name: true } } },
    });
    if (request === null) return { user, request: null, summary: '' } as const;
    const names = await displayNames(tx, { personIds: [request.subjectPersonId] });
    const summary = `${request.product?.name ?? 'Requested access'} for ${names.get(`person:${request.subjectPersonId}`) ?? 'a person'}`;
    const step = await tx.approvalStep.findFirst({ where: { requestId: request.id, status: 'open' }, select: { id: true } });
    const mine =
      step === null || user.personId === null
        ? null
        : await tx.approvalDecision.findFirst({ where: { stepId: step.id, personId: user.personId }, select: { id: true } });
    return { user, request, summary, stepId: step?.id ?? null, alreadyMine: mine !== null } as const;
  });

  if (context.user === null) {
    return refuse(
      tenantId,
      null,
      input,
      'not-linked',
      'Your Slack account is not connected to Syntra. Connect it under Security in the portal.',
    );
  }
  const { user } = context;
  if (user.status !== 'active') {
    return refuse(tenantId, user.userId, input, 'account-inactive', 'Your Syntra account is not active.');
  }
  if (user.personId === null) {
    return refuse(tenantId, user.userId, input, 'no-person', 'Your Syntra account is not linked to a person record.');
  }
  if (context.request === null) {
    return refuse(tenantId, user.userId, input, 'not-found', 'Request not found.');
  }
  if (context.request.status !== 'pending_approval') {
    return { kind: 'already', summary: context.summary, text: await decidedText(tenantId, context.request.id, context.request.status) };
  }
  if (context.alreadyMine) {
    return { kind: 'already', summary: context.summary, text: 'You already approved this request.' };
  }

  // A second press while the first is still being recorded. The key is unique
  // per (step, account), so exactly one press goes on to decide.
  const claimKey = `${context.stepId}:${user.userId}`;
  try {
    await withTenant(tenantId, (tx) =>
      tx.chatEventKey.create({ data: { tenantId, kind: 'decision', key: claimKey } }),
    );
  } catch (cause) {
    if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2002') {
      return { kind: 'already', summary: context.summary, text: 'You already approved this request.' };
    }
    throw cause;
  }

  try {
    const result = await recordDecision(
      tenantId,
      {
        requestId: context.request.id,
        deciderPersonId: user.personId,
        deciderUserId: user.userId,
        decision: 'approve',
        comment: null,
        shortenedToMinutes: null,
        sourceIp: input.sourceIp,
        decidedVia: 'slack',
      },
      options,
    );
    return {
      kind: 'decided',
      summary: context.summary,
      text: result.status === 'pending_approval' ? 'Approved by you. Waiting for the next approver.' : 'Approved by you.',
    };
  } catch (cause) {
    await withTenant(tenantId, (tx) => tx.chatEventKey.deleteMany({ where: { kind: 'decision', key: claimKey } }));
    if (cause instanceof DecisionRefusedError) {
      if (cause.code === 'not-open') {
        const status = await withTenant(tenantId, (tx) =>
          tx.accessRequest.findUniqueOrThrow({ where: { id: input.requestId }, select: { status: true } }),
        );
        return { kind: 'already', summary: context.summary, text: await decidedText(tenantId, input.requestId, status.status) };
      }
      return refuse(tenantId, user.userId, input, cause.code, cause.message);
    }
    throw cause;
  }
}
