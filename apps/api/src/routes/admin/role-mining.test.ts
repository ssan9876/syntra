import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  ROLE_MINING_JOB,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  setPasswordHash,
  type Permission,
} from '@syntra/core';
import { buildTestApp, createFakeScheduler } from '../../test-support.js';

/**
 * The role-mining routes: who may read, run, dismiss and open a suggestion.
 * The analysis itself is covered in core (`role-mining-service.test.ts`); here
 * the suggestions are written directly so each case is about the route.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let scheduler: ReturnType<typeof createFakeScheduler>;
const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);

let openId: string;
let blockedId: string;
let targetId: string;

async function seedAdmin(login: string, permissions: Permission[], scopeOrgUnitId?: string) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
    await setPasswordHash(tx, user.id, PASSWORD_HASH);
    const role = await createRole(tx, `role-${login}`, permissions);
    await assignRole(tx, user.id, role.id, scopeOrgUnitId);
    return user;
  });
}

async function cookieFor(login: string) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login, password: PASSWORD },
  });
  const token = res.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${token}` },
    payload: { password: PASSWORD },
  });
  return `syntra_session=${up.cookies.find((c) => c.name === 'syntra_session')!.value}`;
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: unknown) =>
  ctx.app.inject({
    method,
    url,
    headers: { host: ctx.host, cookie },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

function resource(name: string, key: string) {
  return {
    resourceKind: 'targetEntitlement',
    resourceId: name,
    resourceName: name,
    key,
    holders: 9,
    via: { rule: 0, request: 0, direct: 9, source: 0, unexplained: 0 },
    unknown: 0,
    lacking: 1,
    confidence: 0.9,
    privileged: false,
  };
}

beforeEach(async () => {
  scheduler = createFakeScheduler();
  ctx = await buildTestApp({ scheduler: () => scheduler });
  const seeded = await withTenant(ctx.tenantId, async (tx) => {
    const target = await tx.targetSystem.create({
      data: {
        tenantId: ctx.tenantId,
        name: 'AD',
        config: { url: 'ldaps://ad.example.test', tlsMode: 'ldaps' },
        secretName: 'ad-secret',
      },
    });
    const run = await tx.roleMiningRun.create({
      data: { tenantId: ctx.tenantId, trigger: 'manual', status: 'complete' },
    });
    const condition = { all: [{ field: 'contract.department', op: 'equals', value: 'Finance' }] };
    const open = await tx.roleMiningSuggestion.create({
      data: {
        tenantId: ctx.tenantId,
        runId: run.id,
        rank: 1,
        kind: 'businessRule',
        systemId: target.id,
        systemName: 'AD',
        conditionKey: 'contract.department=finance',
        condition,
        matchCount: 10,
        resources: [resource('fin-read', `businessRule|${target.id}|contract.department=finance|targetEntitlement:fin-read`)],
        gainCount: 1,
        confidence: 0.9,
      },
    });
    const blocked = await tx.roleMiningSuggestion.create({
      data: {
        tenantId: ctx.tenantId,
        runId: run.id,
        rank: 2,
        kind: 'businessRule',
        systemId: target.id,
        systemName: 'AD',
        conditionKey: 'contract.department=payments',
        condition: { all: [{ field: 'contract.department', op: 'equals', value: 'Payments' }] },
        matchCount: 10,
        resources: [resource('pay-raise', `businessRule|${target.id}|contract.department=payments|targetEntitlement:pay-raise`)],
        gainCount: 1,
        confidence: 0.9,
        sodConflicts: [{ ruleId: 'r', ruleName: 'Raise and approve', severity: 'high', resourceId: 'pay-raise', people: 1 }],
        blockedReason: 'sod_conflict',
      },
    });
    return { targetId: target.id, open: open.id, blocked: blocked.id };
  });
  openId = seeded.open;
  blockedId = seeded.blocked;
  targetId = seeded.targetId;
});

describe('role-mining routes', () => {
  it('lists suggestions to a tenant-wide govern.read holder', async () => {
    await seedAdmin('reader', [PERMISSIONS.GOVERN_READ]);
    const res = await call('GET', '/api/admin/govern/role-mining', await cookieFor('reader'));
    expect(res.statusCode).toBe(200);
    const body = res.json() as { suggestions: { id: string }[]; settings: { minGroupSize: number } };
    expect(body.suggestions.map((s) => s.id)).toEqual([openId, blockedId]);
    expect(body.settings.minGroupSize).toBe(10);
  });

  it('refuses an org-unit-scoped govern.read holder', async () => {
    const unit = await withTenant(ctx.tenantId, (tx) =>
      tx.orgUnit.create({ data: { tenantId: ctx.tenantId, name: 'Care' } }),
    );
    await seedAdmin('lead', [PERMISSIONS.GOVERN_READ], unit.id);
    const res = await call('GET', '/api/admin/govern/role-mining', await cookieFor('lead'));
    expect(res.statusCode).toBe(403);
  });

  it('queues a run for govern.manage, and refuses a second while it is queued', async () => {
    await seedAdmin('reader', [PERMISSIONS.GOVERN_READ]);
    expect((await call('POST', '/api/admin/govern/role-mining/runs', await cookieFor('reader'))).statusCode).toBe(403);

    await seedAdmin('manager', [PERMISSIONS.GOVERN_READ, PERMISSIONS.GOVERN_MANAGE]);
    const cookie = await cookieFor('manager');
    const res = await call('POST', '/api/admin/govern/role-mining/runs', cookie);
    expect(res.statusCode).toBe(202);
    const run = (res.json() as { run: { id: string; status: string } }).run;
    expect(run.status).toBe('queued');
    expect(scheduler.enqueued).toEqual([{ name: ROLE_MINING_JOB, data: { tenantId: ctx.tenantId, runId: run.id } }]);

    const again = await call('POST', '/api/admin/govern/role-mining/runs', cookie);
    expect(again.statusCode).toBe(409);
  });

  it('changes the thresholds for govern.manage and refuses an out-of-range one', async () => {
    await seedAdmin('manager', [PERMISSIONS.GOVERN_READ, PERMISSIONS.GOVERN_MANAGE]);
    const cookie = await cookieFor('manager');
    const ok = await call('PUT', '/api/admin/govern/role-mining/settings', cookie, { minGroupSize: 25 });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { settings: { minGroupSize: number } }).settings.minGroupSize).toBe(25);
    const bad = await call('PUT', '/api/admin/govern/role-mining/settings', cookie, { minGroupSize: 1 });
    expect(bad.statusCode).toBe(400);
  });

  it('opens a suggestion only for a holder of the editor’s permission, and never a blocked one', async () => {
    await seedAdmin('reader', [PERMISSIONS.GOVERN_READ]);
    const reader = await call('POST', `/api/admin/govern/role-mining/suggestions/${openId}/open`, await cookieFor('reader'));
    expect(reader.statusCode).toBe(403);

    await seedAdmin('editor', [PERMISSIONS.GOVERN_READ, PERMISSIONS.PROVISION_MANAGE]);
    const cookie = await cookieFor('editor');
    const res = await call('POST', `/api/admin/govern/role-mining/suggestions/${openId}/open`, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      prefill: {
        kind: 'businessRule',
        targetSystemId: targetId,
        name: 'Finance',
        condition: { all: [{ field: 'contract.department', op: 'equals', value: 'Finance' }] },
        entitlementIds: ['fin-read'],
        grantsAccount: true,
      },
    });

    const blocked = await call('POST', `/api/admin/govern/role-mining/suggestions/${blockedId}/open`, cookie);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ type: expect.stringContaining('role-mining-blocked') });
  });

  it('dismisses with a reason for govern.manage, then restores it', async () => {
    await seedAdmin('manager', [PERMISSIONS.GOVERN_READ, PERMISSIONS.GOVERN_MANAGE]);
    const cookie = await cookieFor('manager');
    const empty = await call('POST', `/api/admin/govern/role-mining/suggestions/${openId}/dismiss`, cookie, { reason: ' ' });
    expect(empty.statusCode).toBe(400);
    const res = await call('POST', `/api/admin/govern/role-mining/suggestions/${openId}/dismiss`, cookie, {
      reason: 'Requested per person.',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dismissed: 1 });

    const list = (await call('GET', '/api/admin/govern/role-mining', cookie)).json() as { suggestions: { id: string }[] };
    expect(list.suggestions.map((s) => s.id)).toEqual([blockedId]);

    const dismissals = (await call('GET', '/api/admin/govern/role-mining/dismissals', cookie)).json() as {
      dismissals: { id: string; reason: string }[];
    };
    expect(dismissals.dismissals).toEqual([expect.objectContaining({ reason: 'Requested per person.' })]);
    const restored = await call('DELETE', `/api/admin/govern/role-mining/dismissals/${dismissals.dismissals[0]!.id}`, cookie);
    expect(restored.statusCode).toBe(204);
    const after = (await call('GET', '/api/admin/govern/role-mining', cookie)).json() as { suggestions: { id: string }[] };
    expect(after.suggestions.map((s) => s.id)).toEqual([openId, blockedId]);
  });

  it('answers 404 for a suggestion that does not exist', async () => {
    await seedAdmin('manager', [PERMISSIONS.GOVERN_READ, PERMISSIONS.GOVERN_MANAGE]);
    const res = await call(
      'GET',
      '/api/admin/govern/role-mining/suggestions/00000000-0000-4000-8000-000000000000/people',
      await cookieFor('manager'),
    );
    expect(res.statusCode).toBe(404);
  });
});
