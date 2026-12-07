import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../directory/user-service.js';
import { createApplication } from './application-service.js';
import { upsertSamlConfig } from './saml-config-service.js';
import { ensureActiveKey } from '../keys/signing-key-service.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { WEBHOOK_MAX_ATTEMPTS } from '../notify/webhook-retry.js';
import { endSessions } from '../auth/end-sessions.js';
import {
  listLogoutDeliveries,
  runLogoutDeliveryJob,
  type SamlLogoutAttemptInput,
  type SamlLogoutSender,
} from './logout-delivery.js';
import {
  FAILED_NO_ANSWER,
  FAILED_NOT_REACHED,
  FAILED_TIMED_OUT,
  SAML_FRONT_CHANNEL_MAX_HOPS,
  SAML_LOGOUT_CHAIN_TTL_MS,
  SKIPPED_NO_BROWSER,
  closeExpiredFrontChannel,
  createSamlLogoutChain,
  enqueueSamlLogouts,
  findFrontChannelDelivery,
  findSamlLogoutChain,
  finishSamlLogoutChain,
  markFrontChannelHopSent,
  nextFrontChannelHop,
  recordFrontChannelAnswer,
} from './saml-logout.js';

const PUBLIC_URL = 'https://acme.test';
const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
const EMAIL = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

let tenantId: string;
let userId: string;
let sessionId: string;

beforeEach(async () => {
  await resetDatabase();
  const tenant = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  tenantId = tenant.id;
  await withTenant(tenantId, async (tx) => {
    const user = await createUser(tx, { login: 'jdoe', email: 'j@acme.test', displayName: 'J Doe' });
    userId = user.id;
    const session = await tx.session.create({
      data: {
        tenantId,
        userId,
        tokenHash: `hash-${randomUUID()}`,
        scope: 'portal',
        absoluteExpiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    sessionId = session.id;
  });
  await ensureActiveKey(tenantId, provider, 'saml');
});

/** A SAML application, and an SSO session this user's session opened with it. */
async function seedSp(
  slug: string,
  slo: { sloUrl?: string | null; sloSoapUrl?: string | null; sloPropagate?: boolean } = {},
  inSession: string | null = null,
) {
  return withTenant(tenantId, async (tx) => {
    const application = await createApplication(tx, { name: `App ${slug}`, slug });
    await upsertSamlConfig(tx, application.id, {
      spEntityId: `https://${slug}.test/metadata`,
      acsUrls: [`https://${slug}.test/acs`],
      defaultAcsUrl: `https://${slug}.test/acs`,
      acsBinding: 'HTTP-POST',
      nameIdFormat: EMAIL,
      nameIdClaim: null,
      spCertificates: [],
      encryptAssertions: false,
      encryptionCertificate: null,
      sloUrl: slo.sloUrl ?? null,
      sloBinding: 'HTTP-POST',
      ...(slo.sloSoapUrl === undefined ? {} : { sloSoapUrl: slo.sloSoapUrl }),
      ...(slo.sloPropagate === undefined ? {} : { sloPropagate: slo.sloPropagate }),
      allowIdpInitiated: false,
      assertionLifetimeMs: 300_000,
    });
    await tx.samlSsoSession.create({
      data: {
        tenantId,
        sessionId: inSession ?? sessionId,
        applicationId: application.id,
        nameId: 'j@acme.test',
        sessionIndex: `_si-${slug}`,
      },
    });
    return application.id;
  });
}

const deliveries = () =>
  withTenant(tenantId, (tx) => tx.logoutDelivery.findMany({ orderBy: { createdAt: 'asc' } }));
const auditActions = async (prefix: string) =>
  (
    await withTenant(tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: { startsWith: prefix } }, orderBy: { sequence: 'asc' } }),
    )
  ).map((event) => event.action);

describe('enqueueSamlLogouts', () => {
  it('queues SOAP, front-channel and nothing by what each application has', async () => {
    await seedSp('soap', { sloSoapUrl: 'https://soap.test/slo', sloUrl: 'https://soap.test/slo-web' });
    await seedSp('web', { sloUrl: 'https://web.test/slo' });
    await seedSp('none');
    await seedSp('off', { sloUrl: 'https://off.test/slo', sloPropagate: false });

    const chainId = randomUUID();
    const counts = await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId }),
    );
    expect(counts).toEqual({ back: 1, front: 1, skipped: 0 });

    const rows = await deliveries();
    expect(rows.map((r) => [r.channel, r.chainId, r.nameId, r.sessionIndex, r.clientId])).toEqual([
      ['back', null, 'j@acme.test', '_si-soap', null],
      ['front', chainId, 'j@acme.test', '_si-web', null],
    ]);
    // Every SSO session of the ended Syntra session is closed, sent to or not.
    const open = await withTenant(tenantId, (tx) => tx.samlSsoSession.count({ where: { endedAt: null } }));
    expect(open).toBe(0);
  });

  it('records a front-channel application as skipped when there is no browser', async () => {
    const applicationId = await seedSp('web', { sloUrl: 'https://web.test/slo' });
    const counts = await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId: null }),
    );
    expect(counts).toEqual({ back: 0, front: 0, skipped: 1 });
    const [row] = await deliveries();
    expect(row).toMatchObject({ skipped: true, attempts: WEBHOOK_MAX_ATTEMPTS, lastError: SKIPPED_NO_BROWSER });
    expect(await auditActions('saml.logout')).toEqual(['saml.logout_skipped']);

    const listed = await withTenant(tenantId, (tx) => listLogoutDeliveries(tx, applicationId));
    expect(listed).toMatchObject([{ protocol: 'saml', channel: 'front', state: 'skipped' }]);
  });

  it('leaves another session alone', async () => {
    const other = await withTenant(tenantId, (tx) =>
      tx.session.create({
        data: {
          tenantId,
          userId,
          tokenHash: `hash-${randomUUID()}`,
          scope: 'portal',
          absoluteExpiresAt: new Date(Date.now() + 3_600_000),
        },
      }),
    );
    await seedSp('web', { sloSoapUrl: 'https://web.test/soap' }, other.id);
    const counts = await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId: null }),
    );
    expect(counts).toEqual({ back: 0, front: 0, skipped: 0 });
  });
});

describe('endSessions', () => {
  it('tells the SAML applications on an administrator revoke, and skips the browser ones', async () => {
    await seedSp('soap', { sloSoapUrl: 'https://soap.test/slo' });
    await seedSp('web', { sloUrl: 'https://web.test/slo' });
    const result = await withTenant(tenantId, (tx) =>
      endSessions(tx, userId, { trigger: 'admin', actorUserId: null }),
    );
    expect(result.samlLogouts).toEqual({ back: 1, front: 0, skipped: 1 });
  });

  it('attaches the browser ones to the sign-out chain when one is given', async () => {
    await seedSp('web', { sloUrl: 'https://web.test/slo' });
    const chainId = randomUUID();
    const result = await withTenant(tenantId, (tx) =>
      endSessions(tx, userId, { trigger: 'logout', onlySessionId: sessionId, samlChainId: chainId }),
    );
    expect(result.samlLogouts).toEqual({ back: 0, front: 1, skipped: 0 });
  });
});

describe('runLogoutDeliveryJob, SAML', () => {
  const recordingSender = (answer: (input: SamlLogoutAttemptInput) => Awaited<ReturnType<SamlLogoutSender>>) => {
    const calls: SamlLogoutAttemptInput[] = [];
    const sender: SamlLogoutSender = async (input) => {
      calls.push(input);
      return answer(input);
    };
    return { calls, sender };
  };

  it('sends a back-channel logout with the tenant SAML key and audits the delivery', async () => {
    await seedSp('soap', { sloSoapUrl: 'https://soap.test/slo' });
    await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId: null }),
    );
    const { calls, sender } = recordingSender(() => ({ requestId: '_req1', status: 200, delivered: true }));

    const result = await runLogoutDeliveryJob(tenantId, provider, { publicUrl: PUBLIC_URL, samlSender: sender });
    expect(result).toEqual({ delivered: 1, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      idpEntityId: 'https://acme.test/saml/idp',
      destination: 'https://soap.test/slo',
      spEntityId: 'https://soap.test/metadata',
      nameId: 'j@acme.test',
      sessionIndex: '_si-soap',
      nameIdFormat: EMAIL,
    });
    expect(calls[0]!.key.privateKeyPem).toContain('PRIVATE KEY');
    const [row] = await deliveries();
    expect(row).toMatchObject({ requestId: '_req1', lastStatus: 200 });
    expect(row!.deliveredAt).not.toBeNull();
    expect(await auditActions('saml.logout')).toEqual(['saml.logout_delivered']);
  });

  it('retries a transient failure and spends a permanent one with a failure audit', async () => {
    await seedSp('soap', { sloSoapUrl: 'https://soap.test/slo' });
    await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId: null }),
    );

    const transient = recordingSender(() => ({
      requestId: '_r1', status: 503, delivered: false, error: 'Service provider answered HTTP 503.', permanent: false,
    }));
    expect(await runLogoutDeliveryJob(tenantId, provider, { publicUrl: PUBLIC_URL, samlSender: transient.sender }))
      .toEqual({ delivered: 0, failed: 1 });
    let [row] = await deliveries();
    expect(row!.attempts).toBe(1);
    expect(row!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(await auditActions('saml.logout')).toEqual([]);

    const permanent = recordingSender(() => ({
      requestId: '_r2', status: 200, delivered: false, error: 'LogoutResponse Issuer is not x.', permanent: true,
    }));
    await runLogoutDeliveryJob(tenantId, provider, {
      publicUrl: PUBLIC_URL,
      samlSender: permanent.sender,
      now: new Date(row!.nextAttemptAt.getTime() + 1000),
    });
    [row] = await deliveries();
    expect(row!.attempts).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(row!.lastError).toBe('LogoutResponse Issuer is not x.');
    expect(await auditActions('saml.logout')).toEqual(['saml.logout_failed']);
  });

  it('never claims a front-channel row', async () => {
    await seedSp('web', { sloUrl: 'https://web.test/slo' });
    await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId: randomUUID() }),
    );
    const { calls, sender } = recordingSender(() => ({ requestId: '_x', status: 200, delivered: true }));
    const result = await runLogoutDeliveryJob(tenantId, provider, { publicUrl: PUBLIC_URL, samlSender: sender });
    expect(result).toEqual({ delivered: 0, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it('closes front-channel rows whose sign-out ran out of time', async () => {
    await seedSp('web', { sloUrl: 'https://web.test/slo' });
    await seedSp('web2', { sloUrl: 'https://web2.test/slo' });
    const now = new Date();
    await withTenant(tenantId, (tx) =>
      enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId: randomUUID(), now }),
    );
    const [first] = await deliveries();
    await withTenant(tenantId, (tx) => markFrontChannelHopSent(tx, first!.id, '_sent'));

    const later = new Date(now.getTime() + SAML_LOGOUT_CHAIN_TTL_MS + 1000);
    await runLogoutDeliveryJob(tenantId, provider, { publicUrl: PUBLIC_URL, now: later });
    const rows = await deliveries();
    expect(rows.map((r) => [r.attempts, r.lastError])).toEqual([
      [WEBHOOK_MAX_ATTEMPTS, FAILED_TIMED_OUT],
      [WEBHOOK_MAX_ATTEMPTS, FAILED_NOT_REACHED],
    ]);
    expect(await auditActions('saml.logout')).toEqual(['saml.logout_failed', 'saml.logout_failed']);
    // Idempotent: a second pass finds nothing open.
    expect(await withTenant(tenantId, (tx) => closeExpiredFrontChannel(tx, later))).toBe(0);
  });
});

describe('browser sign-out chain', () => {
  async function chainWith(count: number) {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(await seedSp(`web${i}`, { sloUrl: `https://web${i}.test/slo` }));
    }
    const chainId = randomUUID();
    await withTenant(tenantId, async (tx) => {
      await enqueueSamlLogouts(tx, tenantId, { userId, sessionIds: [sessionId], chainId });
      await createSamlLogoutChain(tx, tenantId, { id: chainId, userId, sessionId, browserBinding: 'digest-a' });
    });
    return { chainId, applicationIds: ids };
  }

  it('is found only with the browser binding it was started with', async () => {
    const { chainId } = await chainWith(1);
    await withTenant(tenantId, async (tx) => {
      expect(await findSamlLogoutChain(tx, chainId, 'digest-a')).not.toBeNull();
      expect(await findSamlLogoutChain(tx, chainId, 'digest-b')).toBeNull();
      expect(await findSamlLogoutChain(tx, chainId, null)).toBeNull();
    });
  });

  it('visits each application in turn and reports the ones not signed out', async () => {
    const { chainId, applicationIds } = await chainWith(3);
    const outcome = await withTenant(tenantId, async (tx) => {
      // First: answered.
      const a = (await nextFrontChannelHop(tx, chainId, null))!;
      expect(a.applicationId).toBe(applicationIds[0]);
      expect(await markFrontChannelHopSent(tx, a.deliveryId, '_a')).toBe(true);
      expect(await markFrontChannelHopSent(tx, a.deliveryId, '_a2')).toBe(false);
      expect((await findFrontChannelDelivery(tx, '_a'))?.id).toBe(a.deliveryId);
      await recordFrontChannelAnswer(tx, { deliveryId: a.deliveryId, delivered: true, error: null, sourceIp: null });
      expect(await findFrontChannelDelivery(tx, '_a')).toBeNull();

      // Second: the browser came back without an answer.
      const b = (await nextFrontChannelHop(tx, chainId, null))!;
      expect(b.applicationId).toBe(applicationIds[1]);
      await markFrontChannelHopSent(tx, b.deliveryId, '_b');
      const c = (await nextFrontChannelHop(tx, chainId, null))!;
      expect(c.applicationId).toBe(applicationIds[2]);

      // Third: never sent before the end.
      return finishSamlLogoutChain(tx, chainId, null);
    });
    expect(outcome.notSignedOut.sort()).toEqual([applicationIds[1], applicationIds[2]].sort());
    const rows = await deliveries();
    expect(rows.map((r) => [r.deliveredAt !== null, r.lastError])).toEqual([
      [true, null],
      [false, FAILED_NO_ANSWER],
      [false, FAILED_NOT_REACHED],
    ]);
    expect(await auditActions('saml.logout')).toEqual([
      'saml.logout_delivered',
      'saml.logout_failed',
      'saml.logout_failed',
    ]);
    const chain = await withTenant(tenantId, (tx) => tx.samlLogoutChain.findUniqueOrThrow({ where: { id: chainId } }));
    expect(chain.finishedAt).not.toBeNull();
  });

  it(`stops after ${SAML_FRONT_CHANNEL_MAX_HOPS} applications`, async () => {
    const { chainId } = await chainWith(SAML_FRONT_CHANNEL_MAX_HOPS + 1);
    const visited = await withTenant(tenantId, async (tx) => {
      let count = 0;
      for (;;) {
        const hop = await nextFrontChannelHop(tx, chainId, null);
        if (hop === null) break;
        await markFrontChannelHopSent(tx, hop.deliveryId, `_h${count}`);
        await recordFrontChannelAnswer(tx, { deliveryId: hop.deliveryId, delivered: true, error: null, sourceIp: null });
        count += 1;
      }
      return count;
    });
    expect(visited).toBe(SAML_FRONT_CHANNEL_MAX_HOPS);
    const rows = await deliveries();
    expect(rows.filter((r) => r.deliveredAt === null)).toHaveLength(1);
    expect(rows.at(-1)!.lastError).toMatch(/more than 8 applications/);
  });
});
