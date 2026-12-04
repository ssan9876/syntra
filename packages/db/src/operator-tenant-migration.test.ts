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
    '../prisma/migrations/20261202100000_operator_tenant/migration.sql',
  ),
  'utf8',
);

/** Everything after the column and index, which the test schema already has. */
const dataStatements = sql.slice(sql.indexOf('UPDATE "Tenant"'));

/** Run as `prisma migrate deploy` runs it: as syntra_app, no tenant bound. */
const apply = async () => {
  const update = dataStatements.slice(0, dataStatements.indexOf(';') + 1);
  const block = dataStatements.match(/DO \$\$[\s\S]*?END \$\$;/)![0];
  await prisma.$executeRawUnsafe(update);
  await prisma.$executeRawUnsafe(block);
};

describe('the operator tenant migration', () => {
  let first: string;
  let second: string;

  beforeEach(async () => {
    await resetDatabase();
    first = (
      await prisma.tenant.create({
        data: { name: 'First', slug: 'first', createdAt: new Date('2026-01-01T00:00:00Z') },
      })
    ).id;
    second = (
      await prisma.tenant.create({
        data: { name: 'Second', slug: 'second', createdAt: new Date('2026-02-01T00:00:00Z') },
      })
    ).id;
    for (const id of [first, second]) {
      await withTenant(id, async (tx) => {
        await tx.role.create({
          data: {
            tenantId: id,
            name: 'Owner',
            builtIn: true,
            permissions: ['deployment.manage', 'tenant.manage'],
          },
        });
        const user = await tx.user.create({
          data: { tenantId: id, login: 'a', email: 'a@x.test', displayName: 'A' },
        });
        await tx.apiToken.create({
          data: {
            tenantId: id,
            userId: user.id,
            name: 't',
            tokenHash: `hash-${id}`,
            scopes: ['deployment.manage', 'audit.read'],
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
      });
    }
  });

  it('makes the oldest tenant the operator and strips deployment.manage from the others', async () => {
    await apply();

    const tenants = await prisma.tenant.findMany({ orderBy: { createdAt: 'asc' } });
    expect(tenants.map((t) => [t.slug, t.operator])).toEqual([
      ['first', true],
      ['second', false],
    ]);

    const roleOf = (id: string) =>
      withTenant(id, (tx) => tx.role.findFirstOrThrow({ where: { name: 'Owner' } }));
    const tokenOf = (id: string) => withTenant(id, (tx) => tx.apiToken.findFirstOrThrow());

    expect((await roleOf(first)).permissions).toContain('deployment.manage');
    expect((await tokenOf(first)).scopes).toContain('deployment.manage');
    expect((await roleOf(second)).permissions).toEqual(['tenant.manage']);
    expect((await tokenOf(second)).scopes).toEqual(['audit.read']);
  });

  it('allows only one operator tenant', async () => {
    await apply();
    await expect(
      prisma.tenant.update({ where: { id: second }, data: { operator: true } }),
    ).rejects.toThrow();
  });
});
