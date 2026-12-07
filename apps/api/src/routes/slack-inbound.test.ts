import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  assignRole,
  createProduct,
  createRole,
  createSession,
  issueLinkCode,
  linkFromCode,
  masterKeyProviderFor,
  saveSlackSettings,
  signSlackRequest,
  submitRequest,
  upsertWorkflow,
} from '@syntra/core';
import { buildTestApp } from '../test-support.js';

/*
 * Slack's inbound requests against a fake Slack Web API: signed requests that
 * are valid, forged, stale, from somebody not connected, from somebody who is
 * not an approver, from the requester, pressed twice, and sent to the wrong
 * tenant. Every case also checks what was NOT decided.
 */

const SECRET_A = 'test-signing-secret-acme';
const SECRET_B = 'test-signing-secret-beta';
const TOKEN_A = 'xoxb-test-token-acme';
const TOKEN_B = 'xoxb-test-token-beta';
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

// ---- the fake Slack Web API ----------------------------------------------------

let slackServer: Server;
let slackUrl = '';
const slackCalls: { method: string; auth: string | undefined; body: Record<string, unknown> }[] = [];

beforeAll(async () => {
  slackServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      slackCalls.push({ method: (req.url ?? '').split('/').pop()!, auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ts: '1.1' }));
    });
  });
  await new Promise<void>((resolve) => slackServer.listen(0, '127.0.0.1', resolve));
  slackUrl = `http://127.0.0.1:${(slackServer.address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => slackServer.close(() => resolve()));
});

// ---- the world -------------------------------------------------------------------

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let users: Record<'jan' | 'anna' | 'bo', { userId: string; personId: string }>;
let productId: string;

async function seedPerson(tenantId: string, login: string, given: string) {
  return withTenant(tenantId, async (tx) => {
    const person = await tx.person.create({ data: { tenantId, givenName: given, familyName: 'Test' } });
    await tx.contract.create({
      data: { tenantId, personId: person.id, sequence: 1, isPrimary: true, startDate: day('2020-01-01'), department: 'Finance' },
    });
    const user = await tx.user.create({
      data: { tenantId, login, email: `${login}@acme.test`, displayName: `${given} Test`, personId: person.id },
    });
    return { userId: user.id, personId: person.id };
  });
}

async function connect(tenantId: string, userId: string, teamId: string, slackUserId: string) {
  const { code } = await withTenant(tenantId, (tx) => issueLinkCode(tx, userId));
  const outcome = await withTenant(tenantId, (tx) => linkFromCode(tx, { code, teamId, slackUserId }));
  expect(outcome.ok).toBe(true);
}

beforeEach(async () => {
  slackCalls.length = 0;
  ctx = await buildTestApp({ slackApiUrl: slackUrl });
  const tenantId = ctx.tenantId;
  users = {
    jan: await seedPerson(tenantId, 'jan', 'Jan'),
    anna: await seedPerson(tenantId, 'anna', 'Anna'),
    bo: await seedPerson(tenantId, 'bo', 'Bo'),
  };
  const applicationId = await withTenant(tenantId, async (tx) =>
    (await tx.application.create({ data: { tenantId, name: 'Stats', slug: 'stats' } })).id,
  );
  const workflow = await upsertWorkflow(tenantId, null, null, {
    name: 'Jan or Anna decides',
    description: null,
    enabled: true,
    stages: [
      {
        sequence: 1,
        name: 'Finance leads',
        selector: 'person',
        selectorConfig: { personId: users.jan.personId },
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

  await withTenant(tenantId, (tx) =>
    saveSlackSettings(tx, masterKeyProviderFor(ctx.config), {
      enabled: true,
      teamId: 'T0ACME',
      botToken: TOKEN_A,
      signingSecret: SECRET_A,
    }),
  );
});

async function openRequest(subject: 'anna' | 'jan' = 'anna', requester: 'anna' | 'jan' = 'anna'): Promise<string> {
  const outcome = await submitRequest(ctx.tenantId, {
    productId,
    subjectPersonId: users[subject].personId,
    requestedByUserId: users[requester].userId,
    justification: 'Q3 audit',
    formValues: {},
    requestedDurationMinutes: 30 * 1440,
  });
  if (!outcome.ok) throw new Error(`submit refused: ${outcome.reason}`);
  return outcome.requestId;
}

const now = () => String(Math.floor(Date.now() / 1000));

function signedPost(
  path: 'interactions' | 'commands',
  form: Record<string, string>,
  options: { secret?: string; host?: string; timestamp?: string; signature?: string } = {},
) {
  const body = new URLSearchParams(form).toString();
  const timestamp = options.timestamp ?? now();
  return ctx.app.inject({
    method: 'POST',
    url: `/api/chat/slack/${path}`,
    headers: {
      host: options.host ?? ctx.host,
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': options.signature ?? signSlackRequest(options.secret ?? SECRET_A, timestamp, body),
    },
    payload: body,
  });
}

function approve(requestId: string, slackUserId: string, options: { teamId?: string; secret?: string; host?: string; timestamp?: string; signature?: string } = {}) {
  const payload = {
    type: 'block_actions',
    team: { id: options.teamId ?? 'T0ACME' },
    user: { id: slackUserId },
    channel: { id: 'D0DIRECT' },
    message: { ts: '1765000000.000100' },
    actions: [{ action_id: 'syntra_approve', value: requestId }],
  };
  return signedPost('interactions', { payload: JSON.stringify(payload) }, options);
}

const decisions = (tenantId = ctx.tenantId) => withTenant(tenantId, (tx) => tx.approvalDecision.findMany());
const requestStatus = (requestId: string) =>
  withTenant(ctx.tenantId, async (tx) => (await tx.accessRequest.findUniqueOrThrow({ where: { id: requestId } })).status);
const lastCall = () => slackCalls[slackCalls.length - 1];

describe('Slack Approve button', () => {
  it('approves through the same decision call as the portal, audits it as slack, and updates the message', async () => {
    await connect(ctx.tenantId, users.jan.userId, 'T0ACME', 'UJAN');
    const requestId = await openRequest();

    const res = await approve(requestId, 'UJAN');
    expect(res.statusCode).toBe(200);
    expect(await requestStatus(requestId)).not.toBe('pending_approval');
    const [decision] = await decisions();
    expect(decision).toMatchObject({ personId: users.jan.personId, userId: users.jan.userId, decision: 'approve' });

    const audit = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findFirstOrThrow({ where: { action: 'automate.request.decide', targetId: requestId } }),
    );
    expect(audit.actorUserId).toBe(users.jan.userId);
    expect(audit.payload).toMatchObject({ decision: 'approve', decidedVia: 'slack' });

    expect(lastCall()).toMatchObject({ method: 'chat.update', auth: `Bearer ${TOKEN_A}` });
    expect(lastCall()!.body).toMatchObject({ channel: 'D0DIRECT', ts: '1765000000.000100' });
    expect(JSON.stringify(lastCall()!.body.blocks)).toContain('Approved by you.');
    expect(JSON.stringify(lastCall()!.body.blocks)).toContain('Statistics licence for Anna Test');
  });

  it('refuses a bad signature before reading anything, and decides nothing', async () => {
    await connect(ctx.tenantId, users.jan.userId, 'T0ACME', 'UJAN');
    const requestId = await openRequest();
    const res = await approve(requestId, 'UJAN', { signature: `v0=${'0'.repeat(64)}` });
    expect(res.statusCode).toBe(401);
    expect(await decisions()).toEqual([]);
    expect(slackCalls).toEqual([]);

    const forged = await approve(requestId, 'UJAN', { secret: SECRET_B });
    expect(forged.statusCode).toBe(401);
    expect(await decisions()).toEqual([]);
  });

  it('refuses a correctly signed request with a stale timestamp', async () => {
    await connect(ctx.tenantId, users.jan.userId, 'T0ACME', 'UJAN');
    const requestId = await openRequest();
    const res = await approve(requestId, 'UJAN', { timestamp: String(Math.floor(Date.now() / 1000) - 600) });
    expect(res.statusCode).toBe(401);
    expect(await decisions()).toEqual([]);
  });

  it('refuses a signed request from another Slack workspace', async () => {
    await connect(ctx.tenantId, users.jan.userId, 'T0ACME', 'UJAN');
    const requestId = await openRequest();
    const res = await approve(requestId, 'UJAN', { teamId: 'T0OTHER' });
    expect(res.statusCode).toBe(403);
    expect(await decisions()).toEqual([]);
  });

  it('tells a Slack user who never connected Syntra, and decides nothing', async () => {
    const requestId = await openRequest();
    const res = await approve(requestId, 'UNOBODY');
    expect(res.statusCode).toBe(200);
    expect(await decisions()).toEqual([]);
    expect(lastCall()).toMatchObject({ method: 'chat.postEphemeral' });
    expect(lastCall()!.body).toMatchObject({ channel: 'D0DIRECT', user: 'UNOBODY' });
    expect(lastCall()!.body.text).toBe('Your Slack account is not connected to Syntra. Connect it under Security in the portal.');
    const refused = await withTenant(ctx.tenantId, (tx) => tx.auditEvent.findFirst({ where: { action: 'chat.slack_decision_refused' } }));
    expect(refused).toMatchObject({ outcome: 'failure', actorUserId: null });
  });

  it('refuses a connected person who is not an approver on the request', async () => {
    await connect(ctx.tenantId, users.bo.userId, 'T0ACME', 'UBO');
    const requestId = await openRequest();
    const res = await approve(requestId, 'UBO');
    expect(res.statusCode).toBe(200);
    expect(await decisions()).toEqual([]);
    expect(await requestStatus(requestId)).toBe('pending_approval');
    expect(lastCall()!.body.text).toBe('Request is not assigned to you.');
  });

  it('refuses the requester approving their own request', async () => {
    await connect(ctx.tenantId, users.anna.userId, 'T0ACME', 'UANNA');
    // Anna asked for it for herself; the button reached her somehow.
    const requestId = await openRequest('anna', 'anna');
    const res = await approve(requestId, 'UANNA');
    expect(res.statusCode).toBe(200);
    expect(await decisions()).toEqual([]);
    expect(await requestStatus(requestId)).toBe('pending_approval');
    expect(lastCall()!.method).toBe('chat.postEphemeral');
    expect(lastCall()!.body.text).toBe('You cannot decide a request you raised or that is for you.');
  });

  it('records one decision when the button is pressed twice at once, and says who decided', async () => {
    await connect(ctx.tenantId, users.jan.userId, 'T0ACME', 'UJAN');
    const requestId = await openRequest();
    const [first, second] = await Promise.all([approve(requestId, 'UJAN'), approve(requestId, 'UJAN')]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(await decisions()).toHaveLength(1);

    const third = await approve(requestId, 'UJAN');
    expect(third.statusCode).toBe(200);
    expect(await decisions()).toHaveLength(1);
    expect(lastCall()!.method).toBe('chat.update');
    expect(JSON.stringify(lastCall()!.body.blocks)).toContain('Already decided: approved by Jan Test.');
  });

  it('answers 404 while Slack is off for the tenant', async () => {
    await withTenant(ctx.tenantId, (tx) => saveSlackSettings(tx, masterKeyProviderFor(ctx.config), { enabled: false }));
    const requestId = await openRequest();
    const res = await approve(requestId, 'UJAN');
    expect(res.statusCode).toBe(404);
  });

  it("keeps tenants apart: another tenant's secret, host and requests do not cross", async () => {
    const beta = await prisma.tenant.create({ data: { name: 'Beta', slug: 'beta' } });
    const betaHost = 'beta.syntra.test';
    const betaJan = await seedPerson(beta.id, 'jan', 'Jan');
    await withTenant(beta.id, (tx) =>
      saveSlackSettings(tx, masterKeyProviderFor(ctx.config), { enabled: true, teamId: 'T0BETA', botToken: TOKEN_B, signingSecret: SECRET_B }),
    );
    await connect(beta.id, betaJan.userId, 'T0BETA', 'UJAN');
    await connect(ctx.tenantId, users.jan.userId, 'T0ACME', 'UJAN');
    const requestId = await openRequest();

    // Signed for Acme, sent to Beta's host: Beta's secret does not verify it.
    const crossHost = await approve(requestId, 'UJAN', { host: betaHost });
    expect(crossHost.statusCode).toBe(401);

    // Properly signed for Beta, naming Acme's request: not found in Beta.
    const crossRequest = await approve(requestId, 'UJAN', { host: betaHost, teamId: 'T0BETA', secret: SECRET_B });
    expect(crossRequest.statusCode).toBe(200);
    expect(lastCall()).toMatchObject({ method: 'chat.postEphemeral', auth: `Bearer ${TOKEN_B}` });
    expect(lastCall()!.body.text).toBe('Request not found.');

    expect(await decisions()).toEqual([]);
    expect(await decisions(beta.id)).toEqual([]);
    expect(await requestStatus(requestId)).toBe('pending_approval');
  });
});

describe('Slack /syntra command and the portal link code', () => {
  async function portalCookie(userId: string, satisfiedFactor: 'totp' | null) {
    return withTenant(ctx.tenantId, async (tx) => {
      const session = await createSession(
        tx,
        { status: 'allow', userId, mayElevate: false, scope: 'portal', applicationId: null, satisfiedFactor },
        { ip: null, userAgent: null },
      );
      return `syntra_session=${session.token}`;
    });
  }

  it('links the Slack user who types a code the signed-in person was given', async () => {
    const stale = await portalCookie(users.jan.userId, null);
    const refused = await ctx.app.inject({ method: 'POST', url: '/api/portal/chat/slack/link-code', headers: { host: ctx.host, cookie: stale } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().type).toMatch(/step-up-required$/);

    const cookie = await portalCookie(users.jan.userId, 'totp');
    const issued = await ctx.app.inject({ method: 'POST', url: '/api/portal/chat/slack/link-code', headers: { host: ctx.host, cookie } });
    expect(issued.statusCode).toBe(201);
    const { code, command } = issued.json() as { code: string; command: string };
    expect(command).toBe(`/syntra link ${code}`);

    const linked = await signedPost('commands', { team_id: 'T0ACME', user_id: 'UJAN', command: '/syntra', text: `link ${code}` });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toEqual({ response_type: 'ephemeral', text: 'Connected to Syntra as jan.' });

    const reused = await signedPost('commands', { team_id: 'T0ACME', user_id: 'UMALLORY', command: '/syntra', text: `link ${code}` });
    expect(reused.json().text).toBe('Code not valid. Get a new one under Security in the Syntra portal.');

    const prefs = await ctx.app.inject({ method: 'GET', url: '/api/portal/notification-preferences', headers: { host: ctx.host, cookie } });
    expect(prefs.json()).toMatchObject({ mode: 'immediate', chat: false, chatAvailable: true, slack: { teamId: 'T0ACME', slackUserId: 'UJAN' } });

    const unsigned = await signedPost('commands', { team_id: 'T0ACME', user_id: 'UJAN', text: 'unlink' }, { signature: 'v0=bad' });
    expect(unsigned.statusCode).toBe(401);
  });
});

describe('console chat settings', () => {
  it('saves credentials write-only and needs tenant.manage', async () => {
    const { cookie, plain } = await withTenant(ctx.tenantId, async (tx) => {
      const admin = await tx.user.create({ data: { tenantId: ctx.tenantId, login: 'admin', email: 'admin@acme.test', displayName: 'Admin' } });
      const role = await createRole(tx, 'chat-admin', [PERMISSIONS.TENANT_MANAGE]);
      await assignRole(tx, admin.id, role.id);
      const session = await createSession(
        tx,
        { status: 'allow', userId: admin.id, mayElevate: true, scope: 'admin', applicationId: null, satisfiedFactor: null },
        { ip: null, userAgent: null },
      );
      const plainSession = await createSession(
        tx,
        { status: 'allow', userId: users.bo.userId, mayElevate: true, scope: 'admin', applicationId: null, satisfiedFactor: null },
        { ip: null, userAgent: null },
      );
      return { cookie: `syntra_session=${session.token}`, plain: `syntra_session=${plainSession.token}` };
    });
    const headers = { host: ctx.host, cookie };
    expect((await ctx.app.inject({ method: 'GET', url: '/api/admin/chat', headers: { host: ctx.host, cookie: plain } })).statusCode).toBe(403);

    const saved = await ctx.app.inject({
      method: 'PUT',
      url: '/api/admin/chat/slack',
      headers,
      payload: { alertsChannel: 'C0ALERTS', botToken: 'xoxb-test-token-rotated' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().slack).toMatchObject({
      enabled: true,
      teamId: 'T0ACME',
      alertsChannel: 'C0ALERTS',
      botTokenSet: true,
      signingSecretSet: true,
      interactivityUrl: `http://${ctx.host}/api/chat/slack/interactions`,
    });
    expect(saved.body).not.toContain('xoxb-');
    expect(saved.body).not.toContain(SECRET_A);

    const bad = await ctx.app.inject({ method: 'PUT', url: '/api/admin/chat/teams', headers, payload: { enabled: true } });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().errors).toEqual([{ path: 'workflowUrl', message: 'Add the workflow URL before turning Teams on.' }]);

    const test = await ctx.app.inject({ method: 'POST', url: '/api/admin/chat/test', headers, payload: { provider: 'slack' } });
    expect(test.json()).toEqual({ ok: true, message: 'Test message sent to channel C0ALERTS.' });
    expect(lastCall()).toMatchObject({ method: 'chat.postMessage', auth: 'Bearer xoxb-test-token-rotated' });
    expect(lastCall()!.body.channel).toBe('C0ALERTS');
  });
});
