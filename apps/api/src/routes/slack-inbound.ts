import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  SLACK_APPROVE_ACTION,
  approveFromSlack,
  linkFromCode,
  recordEvent,
  slackApi,
  slackCredentials,
  slackOutcome,
  unlinkChat,
  userForSlack,
  verifySlackSignature,
  type MasterKeyProvider,
  type Scheduler,
} from '@syntra/core';
import { ProblemError } from '../plugins/problem-json.js';

export interface SlackInboundOptions {
  keyProvider: MasterKeyProvider;
  publicUrl: string;
  outboundAllowPrivate: boolean;
  /** Slack's Web API. Only a test changes it, to a fake server. */
  slackApiUrl?: string;
  scheduler?: () => Scheduler | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,8}$/;

/** A Slack interaction, as far as this route reads one. Everything else is ignored. */
const interaction = z.object({
  type: z.string().max(64),
  team: z.object({ id: z.string().regex(SLACK_ID) }),
  user: z.object({ id: z.string().regex(SLACK_ID) }),
  channel: z.object({ id: z.string().regex(SLACK_ID) }).optional(),
  container: z
    .object({ channel_id: z.string().regex(SLACK_ID).optional(), message_ts: z.string().regex(SLACK_TS).optional() })
    .optional(),
  message: z.object({ ts: z.string().regex(SLACK_TS) }).optional(),
  actions: z.array(z.object({ action_id: z.string().max(255), value: z.string().max(255).optional() })).max(5).optional(),
});

/**
 * Slack's two inbound requests: button presses (`/interactions`) and the
 * `/syntra` slash command (`/commands`).
 *
 * UNAUTHENTICATED and public. The tenant comes from the Host header, like
 * every request; nothing in the body is read until the signature verifies
 * against THAT tenant's signing secret, so a payload cannot choose its
 * tenant. Then the workspace in the payload must be the one the tenant
 * configured. A tenant with Slack off answers 404.
 */
export async function registerSlackInboundRoutes(app: FastifyInstance, options: SlackInboundOptions): Promise<void> {
  // The raw bytes, because the signature is over them. Encapsulated in this
  // plugin, like the OIDC token endpoint's parser.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'buffer', bodyLimit: 64 * 1024 },
    (_request, body, done) => done(null, body),
  );

  const slack = slackApi({
    ...(options.slackApiUrl ? { baseUrl: options.slackApiUrl } : {}),
    allowPrivateAddresses: options.outboundAllowPrivate,
  });

  // Per Slack user, after the signature is checked: one person pressing
  // buttons or guessing link codes cannot spend the workspace's allowance.
  const slackUserOf = new WeakMap<FastifyRequest, string>();
  const perUser = app.createRateLimit({
    max: 20,
    timeWindow: '1 minute',
    keyGenerator: (request) => `chat-slack-user|${request.tenantId}|${slackUserOf.get(request) ?? ''}`,
  });
  const userAllowed = async (request: FastifyRequest, slackUserId: string): Promise<boolean> => {
    slackUserOf.set(request, slackUserId);
    const outcome = await perUser(request);
    return outcome.isAllowed || !outcome.isExceeded;
  };

  /** Verifies the request and returns the tenant's Slack credentials and the raw body. */
  const verified = async (request: FastifyRequest) => {
    const credentials = await request.db((tx) => slackCredentials(tx, options.keyProvider));
    if (credentials === null) throw new ProblemError(404, 'not-found', 'Not found');
    const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const header = (name: string) => {
      const value = request.headers[name];
      return typeof value === 'string' ? value : undefined;
    };
    const verdict = verifySlackSignature({
      signingSecret: credentials.signingSecret,
      timestamp: header('x-slack-request-timestamp'),
      signature: header('x-slack-signature'),
      rawBody: raw,
    });
    if (verdict !== 'ok') {
      request.log.warn({ tenantId: request.tenantId }, `slack request refused: ${verdict}`);
      throw new ProblemError(401, 'slack-signature', 'Request not verified', 'Slack request signature or timestamp is not valid.');
    }
    return { credentials, form: new URLSearchParams(raw.toString('utf8')) };
  };

  const wrongWorkspace = (request: FastifyRequest, teamId: string) => {
    request.log.warn({ tenantId: request.tenantId }, `slack request refused: workspace ${teamId} is not the configured one`);
    return new ProblemError(403, 'wrong-workspace', 'Wrong workspace', 'Slack workspace is not the one configured for this organization.');
  };

  const limits = { config: { rateLimit: { max: 300, timeWindow: '1 minute' } }, bodyLimit: 64 * 1024 };

  app.post('/interactions', limits, async (request: FastifyRequest, reply: FastifyReply) => {
    const { credentials, form } = await verified(request);
    let parsed: z.infer<typeof interaction>;
    try {
      parsed = interaction.parse(JSON.parse(form.get('payload') ?? ''));
    } catch {
      throw new ProblemError(400, 'bad-payload', 'Payload not understood');
    }
    if (parsed.team.id !== credentials.teamId) throw wrongWorkspace(request, parsed.team.id);

    // Link buttons send an interaction too; Slack only needs to hear 200.
    const action = parsed.actions?.[0];
    if (parsed.type !== 'block_actions' || action?.action_id !== SLACK_APPROVE_ACTION) return reply.code(200).send();
    const requestId = action.value ?? '';
    if (!UUID.test(requestId)) throw new ProblemError(400, 'bad-payload', 'Payload not understood');

    const channel = parsed.channel?.id ?? parsed.container?.channel_id;
    const ts = parsed.message?.ts ?? parsed.container?.message_ts;
    const tell = async (text: string) => {
      if (channel === undefined) return;
      const sent = await slack('chat.postEphemeral', credentials.botToken, { channel, user: parsed.user.id, text });
      if (!sent.ok) request.log.warn({ tenantId: request.tenantId }, `slack reply failed: ${sent.error}`);
    };

    if (!(await userAllowed(request, parsed.user.id))) {
      await tell('Too many requests. Try again in a minute.');
      return reply.code(200).send();
    }

    const outcome = await approveFromSlack(
      request.tenantId,
      { teamId: parsed.team.id, slackUserId: parsed.user.id, requestId, sourceIp: request.ip },
      { scheduler: options.scheduler?.() ?? null, publicUrl: options.publicUrl },
    );
    if (outcome.kind === 'refused') {
      await tell(outcome.text);
    } else if (channel !== undefined && ts !== undefined) {
      const updated = await slack('chat.update', credentials.botToken, {
        channel,
        ts,
        ...slackOutcome(outcome.summary, outcome.text),
      });
      if (!updated.ok) request.log.warn({ tenantId: request.tenantId, requestId }, `slack message update failed: ${updated.error}`);
    }
    return reply.code(200).send();
  });

  app.post('/commands', limits, async (request: FastifyRequest, reply: FastifyReply) => {
    const { credentials, form } = await verified(request);
    const teamId = form.get('team_id') ?? '';
    const slackUserId = form.get('user_id') ?? '';
    if (teamId !== credentials.teamId) throw wrongWorkspace(request, teamId);
    if (!SLACK_ID.test(slackUserId)) throw new ProblemError(400, 'bad-payload', 'Payload not understood');

    const answer = (text: string) => reply.code(200).send({ response_type: 'ephemeral', text });
    const [verb = '', argument = ''] = (form.get('text') ?? '').trim().split(/\s+/, 2);

    if (!(await userAllowed(request, slackUserId))) return answer('Too many requests. Try again in a minute.');

    if (verb.toLowerCase() === 'link') {
      const outcome = await request.db((tx) => linkFromCode(tx, { code: argument, teamId, slackUserId }));
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: outcome.ok ? outcome.userId : null,
          action: 'chat.account_linked',
          targetType: 'User',
          targetId: outcome.ok ? outcome.userId : null,
          outcome: outcome.ok ? 'success' : 'failure',
          sourceIp: request.ip,
          payload: {
            provider: 'slack',
            teamId,
            slackUserId,
            ...(outcome.ok ? { replaced: outcome.replaced } : { reason: outcome.reason }),
          },
        }),
      );
      if (outcome.ok) return answer(`Connected to Syntra as ${outcome.login}.`);
      if (outcome.reason === 'already-linked') {
        return answer(`This Slack account is already connected to ${outcome.login ?? 'another account'}. Disconnect it in Syntra first.`);
      }
      if (outcome.reason === 'account-inactive') return answer('Syntra account is not active.');
      return answer('Code not valid. Get a new one under Security in the Syntra portal.');
    }

    if (verb.toLowerCase() === 'unlink') {
      const removed = await request.db(async (tx) => {
        const user = await userForSlack(tx, teamId, slackUserId);
        if (user === null) return false;
        await unlinkChat(tx, user.userId);
        await recordEvent(tx, {
          actorUserId: user.userId,
          action: 'chat.account_unlinked',
          targetType: 'User',
          targetId: user.userId,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { provider: 'slack', via: 'slack', teamId, slackUserId },
        });
        return true;
      });
      return answer(removed ? 'Disconnected from Syntra.' : 'This Slack account is not connected to Syntra.');
    }

    return answer('Use /syntra link <code>. Get a code under Security in the Syntra portal.');
  });
}
