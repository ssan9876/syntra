import { beforeEach, describe, expect, it, vi } from 'vitest';

// Fails the Nth `withTenant` call after `arm`, once, so a batch or the main
// transaction can be made to throw part-way through a retention pass.
const fault = vi.hoisted(() => ({ failOn: 0, calls: 0 }));
vi.mock('@syntra/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@syntra/db')>();
  const withTenant = ((tenantId: string, fn: never) => {
    fault.calls += 1;
    if (fault.calls === fault.failOn) return Promise.reject(new Error('connection lost'));
    return actual.withTenant(tenantId, fn);
  }) as typeof actual.withTenant;
  return { ...actual, withTenant };
});

const { prisma, withTenant } = await import('@syntra/db');
const { resetDatabase } = await import('@syntra/db/src/test-support.js');
const { runLifecycleRetention } = await import('./retention.js');

const NOW = new Date('2030-01-01T00:00:00Z');
const OLD = new Date('2029-01-01T00:00:00Z');

let tenantId: string;

const arm = (failOn: number) => {
  fault.calls = 0;
  fault.failOn = failOn;
};

beforeEach(async () => {
  fault.failOn = 0;
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  await withTenant(tenantId, async (tx) => {
    const endpoint = await tx.webhookEndpoint.create({ data: { tenantId, name: 'SIEM', url: 'https://siem.acme.test/hook' } });
    await tx.webhookDelivery.createMany({
      data: Array.from({ length: 5 }, () => ({
        tenantId, endpointId: endpoint.id, event: 'test', payload: {}, nextAttemptAt: OLD, createdAt: OLD, deliveredAt: OLD,
      })),
    });
  });
});

const events = () =>
  withTenant(tenantId, (tx) =>
    tx.auditEvent.findMany({ orderBy: { sequence: 'asc' }, select: { action: true, outcome: true, payload: true } }),
  );

describe('runLifecycleRetention when a transaction fails', () => {
  it('records the rows a failed batch run already removed', async () => {
    // 1: policy read, 2: first batch of 2, 3: second batch, which fails.
    arm(3);
    await expect(runLifecycleRetention(tenantId, NOW, { batchSize: 2 })).rejects.toThrow('connection lost');

    expect(await withTenant(tenantId, (tx) => tx.webhookDelivery.count())).toBe(3);
    expect(await events()).toEqual([
      {
        action: 'lifecycle.retention.prune',
        outcome: 'failure',
        payload: expect.objectContaining({ webhookDeliveriesRemoved: 2, error: 'connection lost' }),
      },
    ]);
  });

  it('keeps the record of the batched deletes when the main transaction fails', async () => {
    // 1: policy, 2-4: webhook batches, 5: logout, 6: challenges, 7-10: attempts,
    // federation, SAML requests, decisions, 11-12: SSO sessions ended and
    // orphaned, 13: SAML sign-out chains, 14: OIDC artifacts, 15: prune event,
    // 16: the main transaction, which fails.
    arm(16);
    await expect(runLifecycleRetention(tenantId, NOW, { batchSize: 2 })).rejects.toThrow('connection lost');

    expect(await withTenant(tenantId, (tx) => tx.webhookDelivery.count())).toBe(0);
    expect(await events()).toEqual([
      {
        action: 'lifecycle.retention.prune',
        outcome: 'success',
        payload: expect.objectContaining({ webhookDeliveriesRemoved: 5 }),
      },
    ]);
  });
});
