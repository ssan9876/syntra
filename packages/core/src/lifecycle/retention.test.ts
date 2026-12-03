import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../directory/user-service.js';
import { createApplication } from '../access/application-service.js';
import { upsertOidcClient } from '../access/oidc-client-service.js';
import { WEBHOOK_MAX_ATTEMPTS } from '../notify/webhook-retry.js';
import { runLifecycleRetention } from './retention.js';

const NOW = new Date('2030-01-01T00:00:00Z');
const OLD = new Date('2029-01-01T00:00:00Z');
const RECENT = new Date('2029-12-30T00:00:00Z');

let tenantId: string;
let userId: string;

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  userId = (
    await withTenant(tenantId, (tx) => createUser(tx, { login: 'a', email: 'a@acme.test', displayName: 'A' }))
  ).id;
});

async function seed() {
  await withTenant(tenantId, async (tx) => {
    const endpoint = await tx.webhookEndpoint.create({ data: { tenantId, name: 'SIEM', url: 'https://siem.acme.test/hook' } });
    const webhook = (over: { createdAt: Date; deliveredAt?: Date; attempts?: number }) =>
      tx.webhookDelivery.create({
        data: { tenantId, endpointId: endpoint.id, event: 'test', payload: {}, nextAttemptAt: over.createdAt, ...over },
      });
    await webhook({ createdAt: OLD, deliveredAt: OLD }); // removed
    await webhook({ createdAt: OLD, attempts: WEBHOOK_MAX_ATTEMPTS }); // removed: given up
    await webhook({ createdAt: OLD, attempts: 1 }); // kept: still retrying
    await webhook({ createdAt: RECENT, deliveredAt: RECENT }); // kept: too recent

    const application = await createApplication(tx, { name: 'CRM', slug: 'crm' });
    const { record: client } = await upsertOidcClient(tx, application.id, {
      clientId: 'crm',
      redirectUris: ['https://rp.acme.test/cb'],
      postLogoutRedirectUris: [],
      grantTypes: ['authorization_code'],
      scopes: ['openid'],
      requirePkce: true,
      clientCredentialsEnabled: false,
      tokenEndpointAuthMethod: 'client_secret_basic',
      idTokenSignedResponseAlg: 'RS256',
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 1_209_600,
    });
    const logout = (over: { createdAt: Date; deliveredAt?: Date; attempts?: number }) =>
      tx.logoutDelivery.create({ data: { tenantId, clientId: client.id, userId, nextAttemptAt: over.createdAt, ...over } });
    await logout({ createdAt: OLD, deliveredAt: OLD }); // removed
    await logout({ createdAt: OLD, attempts: 2 }); // kept: still retrying

    const challenge = (over: { expiresAt: Date; consumedAt?: Date; purpose?: string }) =>
      tx.webAuthnChallenge.create({
        data: { tenantId, userId, purpose: over.purpose ?? 'authenticate', challenge: 'c', ...over },
      });
    await challenge({ expiresAt: new Date(NOW.getTime() + 60_000), consumedAt: RECENT }); // removed: consumed
    await challenge({ expiresAt: RECENT, purpose: 'register' }); // removed: expired
    await challenge({ expiresAt: new Date(NOW.getTime() + 60_000) }); // kept: live
  });
}

describe('runLifecycleRetention: delivery and challenge rows', () => {
  it('removes finished deliveries past notificationRetentionDays and dead challenges, and records the counts', async () => {
    await seed();

    const dry = await runLifecycleRetention(tenantId, NOW, { dryRun: true });
    expect(dry).toMatchObject({ webhookDeliveriesRemoved: 2, logoutDeliveriesRemoved: 1, webauthnChallengesRemoved: 2 });
    expect(await withTenant(tenantId, (tx) => tx.webhookDelivery.count())).toBe(4);

    const report = await runLifecycleRetention(tenantId, NOW);
    expect(report).toMatchObject({ webhookDeliveriesRemoved: 2, logoutDeliveriesRemoved: 1, webauthnChallengesRemoved: 2 });

    const left = await withTenant(tenantId, async (tx) => ({
      webhooks: await tx.webhookDelivery.findMany({ select: { attempts: true, deliveredAt: true } }),
      logouts: await tx.logoutDelivery.findMany({ select: { attempts: true } }),
      challenges: await tx.webAuthnChallenge.findMany({ select: { consumedAt: true, expiresAt: true } }),
      event: await tx.auditEvent.findFirstOrThrow({ where: { action: 'lifecycle.retention.run' } }),
    }));
    expect(left.webhooks).toHaveLength(2);
    expect(left.logouts).toEqual([{ attempts: 2 }]);
    expect(left.challenges).toEqual([{ consumedAt: null, expiresAt: new Date(NOW.getTime() + 60_000) }]);
    expect(left.event.payload).toMatchObject({ webhookDeliveriesRemoved: 2, logoutDeliveriesRemoved: 1, webauthnChallengesRemoved: 2 });
    const prune = await withTenant(tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'lifecycle.retention.prune' }, select: { outcome: true, payload: true } }),
    );
    expect(prune).toEqual([
      {
        outcome: 'success',
        payload: expect.objectContaining({ webhookDeliveriesRemoved: 2, logoutDeliveriesRemoved: 1, webauthnChallengesRemoved: 2 }),
      },
    ]);
  });

  it('deletes in batches until a short batch', async () => {
    await withTenant(tenantId, async (tx) => {
      const endpoint = await tx.webhookEndpoint.create({ data: { tenantId, name: 'SIEM', url: 'https://siem.acme.test/hook' } });
      await tx.webhookDelivery.createMany({
        data: Array.from({ length: 7 }, () => ({
          tenantId, endpointId: endpoint.id, event: 'test', payload: {}, nextAttemptAt: OLD, createdAt: OLD, deliveredAt: OLD,
        })),
      });
    });
    const report = await runLifecycleRetention(tenantId, NOW, { batchSize: 3 });
    expect(report.webhookDeliveriesRemoved).toBe(7);
    expect(await withTenant(tenantId, (tx) => tx.webhookDelivery.count())).toBe(0);
  });
});

describe('runLifecycleRetention: protocol rows', () => {
  const SOON = new Date(NOW.getTime() + 60_000);
  const HOUR_AGO = new Date(NOW.getTime() - 3_600_000); // expired, inside the one-day grace
  const IDS = {
    app: '00000000-0000-4000-8000-0000000000a1',
    idp: '00000000-0000-4000-8000-0000000000b1',
    gone: '00000000-0000-4000-8000-0000000000c1',
  };
  const bytes = Buffer.from('x');

  async function seedProtocol() {
    return withTenant(tenantId, async (tx) => {
      let n = 0;
      const attempt = (over: { expiresAt: Date; consumedAt?: Date }) =>
        tx.authAttempt.create({ data: { tenantId, userId, tokenHash: `t${n++}`, requiredOutcome: 'require_mfa', ...over } });
      await attempt({ expiresAt: SOON, consumedAt: RECENT }); // removed: consumed
      await attempt({ expiresAt: OLD }); // removed: long expired
      await attempt({ expiresAt: HOUR_AGO }); // kept: in the grace day
      await attempt({ expiresAt: SOON }); // kept: live

      await tx.secret.create({
        data: { tenantId, name: 'federation/verifier/old', ciphertext: bytes, iv: bytes, tag: bytes, wrappedDek: bytes, dekIv: bytes, dekTag: bytes },
      });
      const federation = (over: { expiresAt: Date; consumedAt?: Date; verifierName?: string }) =>
        tx.federationRequest.create({
          data: { tenantId, upstreamIdpId: IDS.idp, state: `s${n++}`, browserBinding: 'b', returnTo: '/', ...over },
        });
      await federation({ expiresAt: OLD, verifierName: 'federation/verifier/old' }); // removed, with its secret
      await federation({ expiresAt: SOON }); // kept

      const saml = (over: { expiresAt: Date; consumedAt?: Date }) =>
        tx.samlAuthnRequest.create({
          data: { tenantId, applicationId: IDS.app, handle: `h${n++}`, acsUrl: 'https://sp.acme.test/acs', browserBinding: 'b', ...over },
        });
      await saml({ expiresAt: SOON, consumedAt: RECENT }); // removed
      await saml({ expiresAt: HOUR_AGO }); // kept: in the grace day

      const decision = (over: { expiresAt: Date; consumedAt?: Date }) =>
        tx.authorizationDecision.create({ data: { tenantId, userId, clientId: 'crm', interactionUid: `i${n++}`, ...over } });
      await decision({ expiresAt: OLD }); // removed
      await decision({ expiresAt: SOON }); // kept

      const session = (over: { absoluteExpiresAt: Date; revokedAt?: Date }) =>
        tx.session.create({ data: { tenantId, userId, tokenHash: `session${n++}`, scope: 'portal', ...over } });
      const live = await session({ absoluteExpiresAt: SOON });
      const revoked = await session({ absoluteExpiresAt: SOON, revokedAt: RECENT });
      const expired = await session({ absoluteExpiresAt: RECENT });
      const sso = (sessionId: string, endedAt?: Date) =>
        tx.samlSsoSession.create({
          data: { tenantId, sessionId, applicationId: IDS.app, nameId: 'a@acme.test', sessionIndex: `x${n++}`, ...(endedAt ? { endedAt } : {}) },
        });
      await sso(live.id, RECENT); // removed: ended
      const keep = await sso(live.id); // kept: its session is live
      await sso(revoked.id); // removed: session revoked
      await sso(expired.id); // removed: session expired
      await sso(IDS.gone); // removed: session deleted

      const artifact = (over: { expiresAt?: Date; consumedAt?: Date }) =>
        tx.oidcArtifact.create({ data: { tenantId, model: 'AuthorizationCode', artifactId: `a${n++}`, payload: {}, ...over } });
      await artifact({ expiresAt: HOUR_AGO }); // removed: expired
      await artifact({ expiresAt: SOON, consumedAt: RECENT }); // kept: consumed but unexpired, the replay record
      await artifact({}); // kept: no expiry
      return { keepSso: keep.id };
    });
  }

  it('removes consumed and long-expired rows and SSO sessions with no live session', async () => {
    const { keepSso } = await seedProtocol();
    const expected = {
      authAttemptsRemoved: 2,
      federationRequestsRemoved: 1,
      samlAuthnRequestsRemoved: 1,
      authorizationDecisionsRemoved: 1,
      samlSsoSessionsRemoved: 4,
      oidcArtifactsRemoved: 1,
    };

    expect(await runLifecycleRetention(tenantId, NOW, { dryRun: true, batchSize: 2 })).toMatchObject(expected);
    expect(await withTenant(tenantId, (tx) => tx.samlSsoSession.count())).toBe(5);

    expect(await runLifecycleRetention(tenantId, NOW, { batchSize: 2 })).toMatchObject(expected);
    const left = await withTenant(tenantId, async (tx) => ({
      attempts: await tx.authAttempt.count(),
      federation: await tx.federationRequest.count(),
      secrets: await tx.secret.count({ where: { name: 'federation/verifier/old' } }),
      saml: await tx.samlAuthnRequest.count(),
      decisions: await tx.authorizationDecision.count(),
      artifacts: await tx.oidcArtifact.count(),
      sso: (await tx.samlSsoSession.findMany({ select: { id: true } })).map((r) => r.id),
      prune: await tx.auditEvent.findFirstOrThrow({ where: { action: 'lifecycle.retention.prune' } }),
    }));
    expect(left).toMatchObject({ attempts: 2, federation: 1, secrets: 0, saml: 1, decisions: 1, artifacts: 2, sso: [keepSso] });
    expect(left.prune.payload).toMatchObject(expected);
  });
});
