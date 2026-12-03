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
        payload: { webhookDeliveriesRemoved: 2, logoutDeliveriesRemoved: 1, webauthnChallengesRemoved: 2 },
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
