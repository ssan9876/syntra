import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  chatLinkCodeResponse,
  notificationPreferencesRequest,
  notificationPreferencesResponse,
} from '@syntra/contracts';
import {
  STEP_UP_MAX_AGE_MS,
  findChatLink,
  isRecentSecondFactor,
  issueLinkCode,
  readNotificationPreference,
  recordEvent,
  saveNotificationPreference,
  unlinkChat,
} from '@syntra/core';
import { ProblemError } from '../plugins/problem-json.js';
import { requireSession } from '../plugins/require-session.js';

/**
 * A person's own notification preferences and their Slack connection.
 *
 * Issuing a link code needs a second factor from the last few minutes, like
 * making an app password: the code connects a Slack account that can approve
 * requests as this person, so a stolen session must not be enough.
 */
export async function registerPortalChatRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireSession('portal'));

  const view = (request: FastifyRequest) =>
    request.db(async (tx) => {
      const preference = await readNotificationPreference(tx, request.session.userId);
      const connection = await tx.chatConnection.findFirst({ select: { slackEnabled: true } });
      const link = await findChatLink(tx, request.session.userId);
      return notificationPreferencesResponse.parse({
        ...preference,
        chatAvailable: connection?.slackEnabled ?? false,
        slack:
          link === null
            ? null
            : { teamId: link.teamId, slackUserId: link.externalUserId, linkedAt: link.createdAt.toISOString() },
      });
    });

  app.get('/notification-preferences', async (request) => view(request));

  app.put('/notification-preferences', async (request) => {
    const body = notificationPreferencesRequest.parse(request.body);
    await request.db(async (tx) => {
      await saveNotificationPreference(tx, request.session.userId, body);
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'notify.preferences_changed',
        targetType: 'User',
        targetId: request.session.userId,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { ...body },
      });
    });
    return view(request);
  });

  app.post(
    '/chat/slack/link-code',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const enabled = await request.db(async (tx) => (await tx.chatConnection.findFirst())?.slackEnabled ?? false);
      if (!enabled) {
        throw new ProblemError(409, 'chat-off', 'Slack is off', 'Slack is not turned on for this organization.');
      }
      if (request.session.viaToken || !isRecentSecondFactor(request.session)) {
        await request.db((tx) =>
          recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'chat.link_code_issued',
            targetType: 'User',
            targetId: request.session.userId,
            outcome: 'failure',
            sourceIp: request.ip,
            payload: { reason: 'step_up_required' },
          }),
        );
        throw new ProblemError(
          403,
          'step-up-required',
          'Confirm it is you first',
          `Connecting Slack needs a sign-in with a second factor from the last ${STEP_UP_MAX_AGE_MS / 60_000} minutes. Sign in again, then retry.`,
        );
      }
      const issued = await request.db(async (tx) => {
        const code = await issueLinkCode(tx, request.session.userId);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'chat.link_code_issued',
          targetType: 'User',
          targetId: request.session.userId,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { provider: 'slack', expiresAt: code.expiresAt.toISOString() },
        });
        return code;
      });
      return reply.code(201).send(
        chatLinkCodeResponse.parse({
          code: issued.code,
          command: `/syntra link ${issued.code}`,
          expiresAt: issued.expiresAt.toISOString(),
        }),
      );
    },
  );

  app.delete('/chat/slack/link', async (request, reply) => {
    await request.db(async (tx) => {
      const removed = await unlinkChat(tx, request.session.userId);
      if (!removed) return;
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'chat.account_unlinked',
        targetType: 'User',
        targetId: request.session.userId,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { provider: 'slack', via: 'portal' },
      });
    });
    return reply.code(204).send();
  });
}
