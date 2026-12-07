import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  chatSettingsResponse,
  chatSlackSettingsRequest,
  chatTeamsSettingsRequest,
  chatTestRequest,
  chatTestResponse,
} from '@syntra/contracts';
import {
  CHAT_MAX_ATTEMPTS,
  ChatConnectionError,
  PERMISSIONS,
  httpPoster,
  readChatConnection,
  recordEvent,
  renderChatMessage,
  saveSlackSettings,
  saveTeamsSettings,
  slackApi,
  slackCredentials,
  teamsWorkflowUrl,
  toSlack,
  toTeams,
  classifyStatus,
  type MasterKeyProvider,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';

export interface ChatRouteOptions {
  keyProvider: MasterKeyProvider;
  /** From `OUTBOUND_ALLOW_PRIVATE`. */
  outboundAllowPrivate: boolean;
  publicUrl: string;
  /** Slack's Web API. Only a test changes it, to a fake server. */
  slackApiUrl?: string;
}

/**
 * Chat settings: the Slack app and the Teams channel a tenant posts to, and a
 * test message. `tenant.manage`, like webhooks: the same notifications, sent
 * somewhere else.
 */
export async function registerAdminChatRoutes(app: FastifyInstance, options: ChatRouteOptions): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));
  const manage = { preHandler: requirePermission(PERMISSIONS.TENANT_MANAGE) };
  const provider = options.keyProvider;
  const slack = slackApi({
    ...(options.slackApiUrl ? { baseUrl: options.slackApiUrl } : {}),
    allowPrivateAddresses: options.outboundAllowPrivate,
  });

  const asProblem = (cause: unknown): never => {
    if (cause instanceof ChatConnectionError) {
      throw new ProblemError(422, 'invalid-chat-settings', 'Chat settings not saved', cause.message, {
        errors: [{ path: cause.field, message: cause.message }],
      });
    }
    throw cause;
  };

  const settings = async (request: FastifyRequest) => {
    const origin = `${new URL(options.publicUrl).protocol}//${request.headers.host ?? new URL(options.publicUrl).host}`;
    return request.db(async (tx) => {
      const view = await readChatConnection(tx);
      const linkedAccounts = await tx.chatAccountLink.count({ where: { provider: 'slack' } });
      const [pending, failing, lastFailure] = await Promise.all([
        tx.chatDelivery.count({ where: { sentAt: null, attempts: { lt: CHAT_MAX_ATTEMPTS } } }),
        tx.chatDelivery.count({ where: { sentAt: null, attempts: { gte: CHAT_MAX_ATTEMPTS } } }),
        tx.chatDelivery.findFirst({
          where: { sentAt: null, lastError: { not: null } },
          orderBy: { createdAt: 'desc' },
          select: { lastError: true, createdAt: true },
        }),
      ]);
      return chatSettingsResponse.parse({
        slack: {
          ...view.slack,
          linkedAccounts,
          interactivityUrl: `${origin}/api/chat/slack/interactions`,
          slashCommandUrl: `${origin}/api/chat/slack/commands`,
        },
        teams: view.teams,
        deliveries: {
          pending,
          failing,
          lastError: lastFailure?.lastError ?? null,
          lastErrorAt: lastFailure?.createdAt.toISOString() ?? null,
        },
      });
    });
  };

  app.get('/chat', manage, async (request) => settings(request));

  app.put('/chat/slack', manage, async (request) => {
    const body = chatSlackSettingsRequest.parse(request.body);
    await request
      .db(async (tx) => {
        const view = await saveSlackSettings(tx, provider, body);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'chat.slack_configured',
          targetType: 'ChatConnection',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          // Which credentials changed, never their values.
          payload: {
            enabled: view.slack.enabled,
            teamId: view.slack.teamId,
            alertsChannel: view.slack.alertsChannel,
            botTokenChanged: body.botToken !== undefined,
            signingSecretChanged: body.signingSecret !== undefined,
          },
        });
      })
      .catch(asProblem);
    return settings(request);
  });

  app.put('/chat/teams', manage, async (request) => {
    const body = chatTeamsSettingsRequest.parse(request.body);
    await request
      .db(async (tx) => {
        const view = await saveTeamsSettings(tx, provider, body, { allowPrivateNetworks: options.outboundAllowPrivate });
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'chat.teams_configured',
          targetType: 'ChatConnection',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { enabled: view.teams.enabled, workflowUrlChanged: body.workflowUrl !== undefined },
        });
      })
      .catch(asProblem);
    return settings(request);
  });

  app.post(
    '/chat/test',
    {
      ...manage,
      // Each press is a real message in somebody's channel.
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    },
    async (request) => {
      const { provider: chat } = chatTestRequest.parse(request.body);
      const found = await request.db(async (tx) => ({
        slack: chat === 'slack' ? await slackCredentials(tx, provider) : null,
        teamsUrl: chat === 'teams' ? await teamsWorkflowUrl(tx, provider) : null,
        caller: await tx.user.findUniqueOrThrow({ where: { id: request.session.userId }, select: { displayName: true } }),
        link: await tx.chatAccountLink.findFirst({
          where: { userId: request.session.userId, provider: 'slack' },
          select: { externalUserId: true },
        }),
      }));
      const message = renderChatMessage('chat-test', { sentBy: found.caller.displayName }, { requestId: null, publicUrl: options.publicUrl });

      let result: { ok: boolean; message: string };
      if (chat === 'slack') {
        if (found.slack === null) {
          result = { ok: false, message: 'Slack is off. Turn it on and save first.' };
        } else {
          const where = found.slack.alertsChannel ?? found.link?.externalUserId ?? null;
          if (where === null) {
            const check = await slack('auth.test', found.slack.botToken, {});
            result = check.ok
              ? { ok: true, message: 'Bot token works. Add an alerts channel or connect your own Slack account to receive a test message.' }
              : { ok: false, message: `Bot token was refused by Slack: ${check.error}.` };
          } else {
            const target = found.slack.alertsChannel !== null ? `channel ${where}` : 'your Slack account';
            const sent = await slack('chat.postMessage', found.slack.botToken, { channel: where, ...toSlack(message) });
            result = sent.ok
              ? { ok: true, message: `Test message sent to ${target}.` }
              : { ok: false, message: `Test message to ${target} was not sent: ${sent.error}.` };
          }
        }
      } else if (found.teamsUrl === null) {
        result = { ok: false, message: 'Teams is off. Turn it on and save first.' };
      } else {
        const posted = await httpPoster(options.outboundAllowPrivate)(
          found.teamsUrl,
          JSON.stringify(toTeams(message)),
          { 'content-type': 'application/json', 'user-agent': 'Syntra' },
          10_000,
        );
        const delivered = 'status' in posted && classifyStatus(posted.status) === 'delivered';
        result = delivered
          ? { ok: true, message: 'Test message sent to the Teams channel.' }
          : {
              ok: false,
              message: `Test message to the Teams channel was not sent: ${'error' in posted ? posted.error : `HTTP ${posted.status}`}.`,
            };
      }

      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'chat.test_message',
          targetType: 'ChatConnection',
          targetId: null,
          outcome: result.ok ? 'success' : 'failure',
          sourceIp: request.ip,
          payload: { provider: chat, ...(result.ok ? {} : { error: result.message }) },
        }),
      );
      if (!result.ok) request.log.warn({ tenantId: request.tenantId, provider: chat }, `chat test message failed: ${result.message}`);
      return chatTestResponse.parse(result);
    },
  );
}
