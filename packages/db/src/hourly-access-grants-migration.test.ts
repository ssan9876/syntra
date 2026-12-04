import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './client.js';
import { withTenant } from './with-tenant.js';
import { resetDatabase } from './test-support.js';

const sql = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../prisma/migrations/20261204000100_hourly_access_grants/migration.sql',
  ),
  'utf8',
);

/** The per-tenant backfill alone: the columns and CHECKs already exist in the test schema. */
const backfill = sql.match(/DO \$\$[\s\S]*?END \$\$;/)![0];

/** Run as `prisma migrate deploy` runs it: as syntra_app, no tenant bound. */
const applyUnbound = () => prisma.$executeRawUnsafe(backfill);

describe('the hourly access grants migration', () => {
  let tenantIds: string[];

  beforeEach(async () => {
    await resetDatabase();
    const tenants = await Promise.all(
      ['Acme', 'Globex'].map((name, i) =>
        prisma.tenant.create({ data: { name, slug: `${name.toLowerCase()}-${i}` } }),
      ),
    );
    tenantIds = tenants.map((t) => t.id);
    for (const tenantId of tenantIds) {
      await withTenant(tenantId, async (tx) => {
        const person = await tx.person.create({
          data: { tenantId, givenName: 'Anna', familyName: 'Novak' },
        });
        const user = await tx.user.create({
          data: { tenantId, login: 'anna', email: 'anna@example.test', displayName: 'Anna Novak' },
        });
        const workflow = await tx.approvalWorkflow.create({ data: { tenantId, name: 'Manager' } });
        // Written as the pre-migration code wrote them: days only. The mode
        // is `permanent` because the minutes CHECK, already in the test
        // schema, requires minutes for the other two.
        const fixed = await tx.product.create({
          data: {
            tenantId,
            name: 'Fixed',
            slug: 'fixed',
            kind: 'application',
            workflowId: workflow.id,
            durationMode: 'permanent',
            defaultDurationDays: 14,
            maxDurationDays: 30,
          },
        });
        const permanent = await tx.product.create({
          data: { tenantId, name: 'Permanent', slug: 'permanent', kind: 'application', workflowId: workflow.id },
        });
        await tx.accessRequest.create({
          data: {
            tenantId,
            productId: fixed.id,
            subjectPersonId: person.id,
            requestedByUserId: user.id,
            requestedDurationDays: 7,
          },
        });
        await tx.accessRequest.create({
          data: {
            tenantId,
            productId: permanent.id,
            subjectPersonId: person.id,
            requestedByUserId: user.id,
          },
        });
      });
    }
  });

  it('multiplies every day value by 1440, in every tenant', async () => {
    await applyUnbound();

    for (const tenantId of tenantIds) {
      const products = await withTenant(tenantId, (tx) =>
        tx.product.findMany({ orderBy: { slug: 'asc' } }),
      );
      expect(
        products.map((p) => [p.slug, p.defaultDurationMinutes, p.maxDurationMinutes]),
      ).toEqual([
        ['fixed', 14 * 1440, 30 * 1440],
        ['permanent', null, null],
      ]);
      const requests = await withTenant(tenantId, (tx) =>
        tx.accessRequest.findMany({ orderBy: { requestedDurationDays: 'asc' } }),
      );
      expect(requests.map((r) => r.requestedDurationMinutes).sort()).toEqual([7 * 1440, null]);
      // The day columns are left as they were.
      expect(requests.map((r) => r.requestedDurationDays).sort()).toEqual([7, null]);
    }
  });

  it('is idempotent, and leaves a value already in minutes alone', async () => {
    const tenantId = tenantIds[0]!;
    await withTenant(tenantId, (tx) =>
      tx.product.updateMany({ where: { slug: 'fixed' }, data: { defaultDurationMinutes: 240 } }),
    );
    await applyUnbound();
    await applyUnbound();
    const fixed = await withTenant(tenantId, (tx) =>
      tx.product.findFirstOrThrow({ where: { slug: 'fixed' } }),
    );
    expect(fixed.defaultDurationMinutes).toBe(240);
    expect(fixed.maxDurationMinutes).toBe(30 * 1440);
  });
});
