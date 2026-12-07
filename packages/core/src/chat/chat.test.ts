import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { createProduct } from '../automate/catalog-service.js';
import { upsertWorkflow } from '../automate/workflow-service.js';
import { submitRequest } from '../automate/request-service.js';
import { saveSlackSettings, saveTeamsSettings, readChatConnection } from './connection-service.js';
import { issueLinkCode, linkFromCode, saveNotificationPreference, unlinkChat } from './link-service.js';
import { CHAT_MAX_ATTEMPTS, runChatAlertsJob, runChatDeliveryJob } from './chat-jobs.js';
import { slackApi, type SlackApi, type SlackCallResult } from './slack-api.js';
import { SLACK_APPROVE_ACTION } from './messages.js';
import type { PostAttempt, WebhookPoster } from '../notify/webhook-jobs.js';

/*
 * The chat outbox end to end in core: who gets a Slack copy, what the sender
 * posts to (a fake) Slack, what it does with failures, linking codes, and the
 * channel alerts. The inbound Slack endpoint is tested in apps/api.
 */

const provider = localMasterKeyProvider(Buffer.alloc(32, 5));
const PUBLIC_URL = 'https://acme.syntra.test';
const BOT_TOKEN = 'xoxb-test-token';
const SIGNING_SECRET = 'test-signing-secret';
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const later = () => new Date(Date.now() + 5_000);

let tenantId: string;
let jan: { personId: string; userId: string };
let anna: { personId: string; userId: string };
let productId: string;

async function person(name: string) {
  return withTenant(tenantId, async (tx) => {
    const p = await tx.person.create({ data: { tenantId, givenName: name, familyName: 'Test' } });
    await tx.contract.create({
      data: { tenantId, personId: p.id, sequence: 1, isPrimary: true, startDate: day('2020-01-01'), department: 'Finance' },
    });
    const u = await tx.user.create({
      data: { tenantId, login: name.toLowerCase(), email: `${name.toLowerCase()}@acme.test`, displayName: `${name} Test`, personId: p.id },
    });
    return { personId: p.id, userId: u.id };
  });
}

/** A fake Slack Web API that records each call and answers from a script. */
function fakeSlack(...answers: SlackCallResult[]): SlackApi & { calls: { method: string; token: string; body: Record<string, unknown> }[] } {
  const calls: { method: string; token: string; body: Record<string, unknown> }[] = [];
  let i = 0;
  const fn: SlackApi = async (method, token, body) => {
    calls.push({ method, token, body });
    return answers[Math.min(i++, answers.length - 1)] ?? { ok: true, data: { ok: true, ts: '1.1' } };
  };
  return Object.assign(fn, { calls });
}

async function turnSlackOn(extra: { alertsChannel?: string } = {}) {
  await withTenant(tenantId, (tx) =>
    saveSlackSettings(tx, provider, {
      enabled: true,
      teamId: 'T0ACME',
      botToken: BOT_TOKEN,
      signingSecret: SIGNING_SECRET,
      ...(extra.alertsChannel ? { alertsChannel: extra.alertsChannel } : {}),
    }),
  );
}

async function connect(userId: string, slackUserId: string) {
  const { code } = await withTenant(tenantId, (tx) => issueLinkCode(tx, userId));
  const outcome = await withTenant(tenantId, (tx) => linkFromCode(tx, { code, teamId: 'T0ACME', slackUserId }));
  expect(outcome.ok).toBe(true);
}

async function open() {
  const outcome = await submitRequest(tenantId, {
    productId,
    subjectPersonId: anna.personId,
    requestedByUserId: anna.userId,
    justification: 'Q3 audit',
    formValues: {},
    requestedDurationMinutes: 30 * 1440,
  });
  if (!outcome.ok) throw new Error(`submit refused: ${outcome.reason}`);
  return outcome.requestId;
}

const deliveries = () => withTenant(tenantId, (tx) => tx.chatDelivery.findMany({ orderBy: { createdAt: 'asc' } }));

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  jan = await person('Jan');
  anna = await person('Anna');
  const applicationId = await withTenant(tenantId, async (tx) =>
    (await tx.application.create({ data: { tenantId, name: 'Stats', slug: 'stats' } })).id,
  );
  const workflow = await upsertWorkflow(tenantId, null, null, {
    name: 'Jan decides',
    description: null,
    enabled: true,
    stages: [
      {
        sequence: 1,
        name: 'Jan',
        selector: 'person',
        selectorConfig: { personId: jan.personId },
        quorum: 'any',
        fallbackSelector: null,
        fallbackConfig: {},
        slaHours: 48,
        onTimeout: 'remind',
        escalationSelector: null,
        escalationConfig: {},
        expiryHours: null,
      },
    ],
  });
  productId = (
    await createProduct(tenantId, null, {
      name: 'Statistics licence',
      slug: 'statistics-licence',
      kind: 'application',
      grants: [{ resourceType: 'application', resourceId: applicationId }],
      audienceCondition: { field: 'contract.department', op: 'equals', value: 'Finance' },
      workflowId: workflow.id,
      formSchema: [],
      durationMode: 'requesterChoice',
      defaultDurationMinutes: 30 * 1440,
      maxDurationMinutes: 90 * 1440,
      ownerPersonId: null,
      ownerGroupId: null,
      status: 'active',
    })
  ).id;
});

describe('the chat connection', () => {
  it('is off by default and never reads back a credential', async () => {
    const before = await withTenant(tenantId, (tx) => readChatConnection(tx));
    expect(before.slack.enabled).toBe(false);
    expect(before.teams.enabled).toBe(false);
    await turnSlackOn();
    const after = await withTenant(tenantId, (tx) => readChatConnection(tx));
    expect(after.slack).toEqual({ enabled: true, teamId: 'T0ACME', alertsChannel: null, botTokenSet: true, signingSecretSet: true });
    expect(JSON.stringify(after)).not.toContain(BOT_TOKEN);
    expect(JSON.stringify(after)).not.toContain(SIGNING_SECRET);
  });

  it('refuses to turn Slack on without its credentials, and Teams without an https URL', async () => {
    await expect(withTenant(tenantId, (tx) => saveSlackSettings(tx, provider, { enabled: true, teamId: 'T0ACME' }))).rejects.toThrow(
      /bot token/,
    );
    await expect(
      withTenant(tenantId, (tx) =>
        saveTeamsSettings(tx, provider, { enabled: true, workflowUrl: 'http://example.com/hook' }, { allowPrivateNetworks: true }),
      ),
    ).rejects.toThrow(/https/);
  });
});

describe('linking a Slack account', () => {
  it('spends a code once and refuses an expired one', async () => {
    const { code } = await withTenant(tenantId, (tx) => issueLinkCode(tx, jan.userId));
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const first = await withTenant(tenantId, (tx) => linkFromCode(tx, { code: code.toLowerCase(), teamId: 'T0ACME', slackUserId: 'UJAN' }));
    expect(first).toMatchObject({ ok: true, userId: jan.userId, login: 'jan' });
    const again = await withTenant(tenantId, (tx) => linkFromCode(tx, { code, teamId: 'T0ACME', slackUserId: 'UJAN' }));
    expect(again).toEqual({ ok: false, reason: 'invalid-code' });

    const stale = await withTenant(tenantId, (tx) => issueLinkCode(tx, anna.userId, new Date(Date.now() - 11 * 60_000)));
    const expired = await withTenant(tenantId, (tx) => linkFromCode(tx, { code: stale.code, teamId: 'T0ACME', slackUserId: 'UANNA' }));
    expect(expired).toEqual({ ok: false, reason: 'invalid-code' });
  });

  it('will not move a Slack account that is already connected to somebody else', async () => {
    await connect(jan.userId, 'USHARED');
    const { code } = await withTenant(tenantId, (tx) => issueLinkCode(tx, anna.userId));
    const outcome = await withTenant(tenantId, (tx) => linkFromCode(tx, { code, teamId: 'T0ACME', slackUserId: 'USHARED' }));
    expect(outcome).toEqual({ ok: false, reason: 'already-linked', login: 'jan' });
  });

  it('a code from one tenant does nothing in another', async () => {
    const { code } = await withTenant(tenantId, (tx) => issueLinkCode(tx, jan.userId));
    const other = (await prisma.tenant.create({ data: { name: 'Other', slug: 'other' } })).id;
    const outcome = await withTenant(other, (tx) => linkFromCode(tx, { code, teamId: 'T0ACME', slackUserId: 'UJAN' }));
    expect(outcome).toEqual({ ok: false, reason: 'invalid-code' });
  });
});

describe('the chat outbox', () => {
  it('writes a Slack copy only for a recipient who asked for one and connected Slack', async () => {
    await turnSlackOn();
    await open();
    expect(await deliveries()).toHaveLength(0);

    await connect(jan.userId, 'UJAN');
    await open();
    expect(await deliveries()).toHaveLength(0);

    await withTenant(tenantId, (tx) => saveNotificationPreference(tx, jan.userId, { chat: true }));
    await open();
    const rows = await deliveries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'slack', kind: 'direct', userId: jan.userId, destination: 'UJAN', template: 'automate-stage-opened' });
  });

  it('writes nothing while Slack is off, whatever the person chose', async () => {
    await turnSlackOn();
    await connect(jan.userId, 'UJAN');
    await withTenant(tenantId, (tx) => saveNotificationPreference(tx, jan.userId, { chat: true }));
    await withTenant(tenantId, (tx) => saveSlackSettings(tx, provider, { enabled: false }));
    await open();
    expect(await deliveries()).toHaveLength(0);
  });

  it('posts an approval with its Approve button through the Slack API and marks it sent', async () => {
    await turnSlackOn();
    await connect(jan.userId, 'UJAN');
    await withTenant(tenantId, (tx) => saveNotificationPreference(tx, jan.userId, { chat: true }));
    const requestId = await open();

    const slack = fakeSlack();
    const result = await runChatDeliveryJob(provider, { tenantId }, { slack, now: later(), publicUrl: PUBLIC_URL });
    expect(result).toEqual({ sent: 1, failed: 0, abandoned: 0 });
    expect(slack.calls).toHaveLength(1);
    expect(slack.calls[0]!.method).toBe('chat.postMessage');
    expect(slack.calls[0]!.token).toBe(BOT_TOKEN);
    expect(slack.calls[0]!.body.channel).toBe('UJAN');
    const blocks = JSON.stringify(slack.calls[0]!.body.blocks);
    expect(blocks).toContain(SLACK_APPROVE_ACTION);
    expect(blocks).toContain(requestId);
    expect(blocks).not.toContain('@acme.test');
    expect((await deliveries())[0]!.sentAt).not.toBeNull();
  });

  it('does not write to a Slack account disconnected after the message was queued', async () => {
    await turnSlackOn();
    await connect(jan.userId, 'UJAN');
    await withTenant(tenantId, (tx) => saveNotificationPreference(tx, jan.userId, { chat: true }));
    await open();
    await withTenant(tenantId, (tx) => unlinkChat(tx, jan.userId));

    const slack = fakeSlack();
    const result = await runChatDeliveryJob(provider, { tenantId }, { slack, now: later() });
    expect(result.abandoned).toBe(1);
    expect(slack.calls).toHaveLength(0);
    expect((await deliveries())[0]).toMatchObject({ sentAt: null, attempts: CHAT_MAX_ATTEMPTS, lastError: 'Slack account no longer connected.' });
  });

  it('retries a rate limit later and gives up at once on a revoked token', async () => {
    await turnSlackOn();
    await connect(jan.userId, 'UJAN');
    await withTenant(tenantId, (tx) => saveNotificationPreference(tx, jan.userId, { chat: true }));
    await open();
    const now = later();

    const limited = await runChatDeliveryJob(provider, { tenantId }, {
      slack: fakeSlack({ ok: false, error: 'ratelimited', retry: true, retryAfterMs: 120_000 }),
      now,
    });
    expect(limited).toEqual({ sent: 0, failed: 1, abandoned: 0 });
    const [row] = await deliveries();
    expect(row).toMatchObject({ attempts: 1, lastError: 'ratelimited' });
    expect(row!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(now.getTime() + 120_000);

    const revoked = await runChatDeliveryJob(provider, { tenantId }, {
      slack: fakeSlack({ ok: false, error: 'token_revoked', retry: false }),
      now: new Date(now.getTime() + 3_600_000),
    });
    expect(revoked).toEqual({ sent: 0, failed: 0, abandoned: 1 });
    expect((await deliveries())[0]).toMatchObject({ attempts: CHAT_MAX_ATTEMPTS, lastError: 'token_revoked' });
  });
});

describe('channel alerts', () => {
  it('posts a new incident to the Slack channel and to Teams once, not again on the next pass', async () => {
    await turnSlackOn({ alertsChannel: 'C0ALERTS' });
    await withTenant(tenantId, (tx) =>
      saveTeamsSettings(tx, provider, { enabled: true, workflowUrl: 'https://example.com/workflows/abc' }, { allowPrivateNetworks: true }),
    );
    await withTenant(tenantId, (tx) =>
      tx.notificationOutbox.create({
        data: { tenantId, template: 'automate-stage-opened', to: 'jan@acme.test', attempts: 5, lastError: 'connection refused' },
      }),
    );

    expect(await runChatAlertsJob({ tenantId }, { publicUrl: PUBLIC_URL, now: later() })).toEqual({ announced: 1 });
    const rows = await deliveries();
    expect(rows.map((r) => [r.provider, r.kind, r.destination, r.template])).toEqual([
      ['slack', 'channel', 'C0ALERTS', 'chat-incident'],
      ['teams', 'channel', '', 'chat-incident'],
    ]);
    expect((rows[0]!.vars as Record<string, string>).title).toBe('1 email not delivered');
    expect(JSON.stringify(rows[0]!.vars)).not.toContain('jan@acme.test');

    expect(await runChatAlertsJob({ tenantId }, { publicUrl: PUBLIC_URL, now: later() })).toEqual({ announced: 0 });
    expect(await deliveries()).toHaveLength(2);

    const teams: WebhookPoster & { calls: string[] } = Object.assign(
      async (_url: string, body: string): Promise<PostAttempt> => {
        teams.calls.push(body);
        return { status: 202 };
      },
      { calls: [] as string[] },
    );
    const slack = fakeSlack();
    const sent = await runChatDeliveryJob(provider, { tenantId }, { slack, teamsPoster: teams, now: later(), publicUrl: PUBLIC_URL });
    expect(sent).toEqual({ sent: 2, failed: 0, abandoned: 0 });
    expect(slack.calls[0]!.body.channel).toBe('C0ALERTS');
    expect(teams.calls[0]).toContain('AdaptiveCard');
    expect(teams.calls[0]).toContain(`${PUBLIC_URL}/admin/operations`);
  });

  it('posts nothing when no alerts channel is set', async () => {
    await turnSlackOn();
    await withTenant(tenantId, (tx) =>
      tx.notificationOutbox.create({ data: { tenantId, template: 'automate-stage-opened', to: 'jan@acme.test', attempts: 5 } }),
    );
    expect(await runChatAlertsJob({ tenantId }, { now: later() })).toEqual({ announced: 0 });
  });
});

describe('the Slack Web API client', () => {
  let server: Server;
  let base = '';
  const seen: { path: string; auth: string | undefined; body: string }[] = [];

  beforeEach(async () => {
    seen.length = 0;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({ path: req.url ?? '', auth: req.headers.authorization, body });
        if (req.url?.endsWith('/chat.update')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'message_not_found' }));
        } else if (req.url?.endsWith('/auth.test')) {
          res.writeHead(429, { 'retry-after': '30' }).end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ts: '1.2', channel: 'D1' }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('posts JSON with the bot token and classifies Slack answers', async () => {
    const api = slackApi({ baseUrl: base, allowPrivateAddresses: true });
    expect(await api('chat.postMessage', BOT_TOKEN, { channel: 'U1', text: 'hi' })).toEqual({
      ok: true,
      data: { ok: true, ts: '1.2', channel: 'D1' },
    });
    expect(seen[0]).toEqual({ path: '/api/chat.postMessage', auth: `Bearer ${BOT_TOKEN}`, body: '{"channel":"U1","text":"hi"}' });
    expect(await api('chat.update', BOT_TOKEN, {})).toEqual({ ok: false, error: 'message_not_found', retry: false });
    expect(await api('auth.test', BOT_TOKEN, {})).toEqual({ ok: false, error: 'ratelimited', retry: true, retryAfterMs: 30_000 });
  });

  it('refuses a private address unless the deployment allows one', async () => {
    const api = slackApi({ baseUrl: base, allowPrivateAddresses: false });
    const result = await api('chat.postMessage', BOT_TOKEN, {});
    expect(result.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });
});
