import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant, type Prisma } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  caseInsensitiveEquals,
  escapeLike,
  likeLiteral,
  normalisePaging,
} from './list.js';

describe('normalisePaging', () => {
  it('defaults to the first page of the default size', () => {
    expect(normalisePaging({})).toEqual({
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE,
      skip: 0,
      take: DEFAULT_PAGE_SIZE,
    });
  });

  it('turns page 0 and a negative page into page 1', () => {
    expect(normalisePaging({ page: 0 }).page).toBe(1);
    expect(normalisePaging({ page: -7 }).page).toBe(1);
    expect(normalisePaging({ page: -7 }).skip).toBe(0);
  });

  it('caps the page size at the ceiling', () => {
    const paging = normalisePaging({ pageSize: MAX_PAGE_SIZE + 1 });
    expect(paging.pageSize).toBe(MAX_PAGE_SIZE);
    expect(paging.take).toBe(MAX_PAGE_SIZE);
  });

  it('raises an empty or negative page size to one', () => {
    expect(normalisePaging({ pageSize: 0 }).pageSize).toBe(1);
    expect(normalisePaging({ pageSize: -3 }).pageSize).toBe(1);
  });

  it('treats a non-integer page as its whole part', () => {
    expect(normalisePaging({ page: 2.9, pageSize: 10 })).toEqual({
      page: 2,
      pageSize: 10,
      skip: 10,
      take: 10,
    });
  });

  it('computes skip from the clamped values, not the requested ones', () => {
    expect(normalisePaging({ page: 3, pageSize: MAX_PAGE_SIZE * 2 }).skip).toBe(
      2 * MAX_PAGE_SIZE,
    );
  });
});

describe('likeLiteral', () => {
  it('escapes the wildcard characters and the escape itself', () => {
    expect(likeLiteral('100%_done\\')).toBe('100\\%\\_done\\\\');
  });

  it('leaves ordinary text alone', () => {
    expect(likeLiteral('Marchetti')).toBe('Marchetti');
  });

  it('is what escapeLike always was', () => {
    expect(escapeLike).toBe(likeLiteral);
  });
});

describe('caseInsensitiveEquals and likeLiteral, against PostgreSQL', () => {
  let tenantId: string;

  beforeEach(async () => {
    await resetDatabase();
    tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
    await withTenant(tenantId, async (tx) => {
      for (const [n, login] of ['ada', 'a_a', 'dom\\ada', 'domada'].entries()) {
        await tx.user.create({ data: { tenantId, login, email: `u${n}@acme.test`, displayName: login } });
      }
    });
  });

  const logins = (where: Prisma.UserWhereInput) =>
    withTenant(tenantId, async (tx) =>
      (await tx.user.findMany({ where, select: { login: true }, orderBy: { login: 'asc' } })).map((u) => u.login),
    );

  it('finds the value in any case, and nothing a wildcard would add', async () => {
    expect(await logins({ login: caseInsensitiveEquals('A_A') })).toEqual(['a_a']);
    expect(await logins({ login: caseInsensitiveEquals('ADA') })).toEqual(['ada']);
    expect(await logins({ login: caseInsensitiveEquals('a%') })).toEqual([]);
    expect(await logins({ login: caseInsensitiveEquals('DOM\\ADA') })).toEqual(['dom\\ada']);
    expect(await logins({ login: caseInsensitiveEquals('dom\\') })).toEqual([]);
  });

  it('keeps contains, startsWith and endsWith literal', async () => {
    expect(await logins({ login: { contains: likeLiteral('_'), mode: 'insensitive' } })).toEqual(['a_a']);
    expect(await logins({ login: { startsWith: likeLiteral('A_'), mode: 'insensitive' } })).toEqual(['a_a']);
    expect(await logins({ login: { endsWith: likeLiteral('%A'), mode: 'insensitive' } })).toEqual([]);
    expect(await logins({ login: { contains: likeLiteral('M\\A'), mode: 'insensitive' } })).toEqual(['dom\\ada']);
  });
});
