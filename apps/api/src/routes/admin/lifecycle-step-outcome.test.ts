import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  assignRole,
  createLifecycleOperation,
  createRole,
  createUser,
  issueApiToken,
  retryLifecycleOperation,
  transitionLifecycleStep,
  type Permission,
} from '@syntra/core';
import { buildTestApp } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;

/** A ticket system's service account, holding `permissions`, and a token scoped to `scopes`. */
async function ticketSystem(permissions: Permission[], scopes: string[]) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, {
      login: `jira-${Math.random().toString(36).slice(2, 8)}`,
      email: `jira-${Math.random().toString(36).slice(2, 8)}@acme.test`,
      displayName: 'Jira',
    });
    const role = await createRole(tx, `Ticketing ${user.login}`, permissions);
    await assignRole(tx, user.id, role.id);
    return (await issueApiToken(tx, { userId: user.id, name: 'jira', scopes, expiresAt: null, createdBy: null })).token;
  });
}

/** An operation in `tenantId` whose target step waits for a person. */
async function waitingStep(tenantId: string) {
  const personId = await withTenant(tenantId, async (tx) =>
    (await tx.person.create({ data: { tenantId, givenName: 'Maya', familyName: 'Okafor' } })).id,
  );
  const operation = await createLifecycleOperation({
    tenantId,
    personId,
    kind: 'offboard',
    idempotencyKey: `leave-${personId}`,
    input: {},
    steps: [{ key: 'targets', title: 'Revoke and verify target access', required: true }],
  });
  await transitionLifecycleStep(tenantId, operation.id, 'targets', 'running', {
    responseCategory: 'read_back_incomplete',
  });
  return { operationId: operation.id, stepId: operation.steps[0]!.id };
}

const outcome = (ids: { operationId: string; stepId: string }, token: string, payload: unknown) =>
  ctx.app.inject({
    method: 'POST',
    url: `/api/admin/lifecycle-operations/${ids.operationId}/steps/${ids.stepId}/outcome`,
    headers: { host: ctx.host, authorization: `Bearer ${token}` },
    payload: payload as object,
  });

const audited = () =>
  withTenant(ctx.tenantId, (tx) => tx.auditEvent.count({ where: { action: { startsWith: 'lifecycle.step.' } } }));

beforeEach(async () => {
  ctx = await buildTestApp();
});

afterEach(async () => ctx?.app.close());

describe('POST /lifecycle-operations/:id/steps/:stepId/outcome', () => {
  it('completes the step with a token scoped to lifecycle.steps alone', async () => {
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS], [PERMISSIONS.LIFECYCLE_STEPS]);
    const ids = await waitingStep(ctx.tenantId);

    const res = await outcome(ids, token, { outcome: 'completed', attempt: 1, note: 'Disabled in AD. ITSM-1042.' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ...ids, outcome: 'completed', attempt: 1, changed: true, stepStatus: 'manual', operationStatus: 'completed' });
    expect(await audited()).toBe(1);
  });

  it('answers a repeat with success and writes no second audit event', async () => {
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS], [PERMISSIONS.LIFECYCLE_STEPS]);
    const ids = await waitingStep(ctx.tenantId);
    await outcome(ids, token, { outcome: 'completed', attempt: 1 });

    const again = await outcome(ids, token, { outcome: 'completed', attempt: 1 });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ changed: false, stepStatus: 'manual' });
    expect(await audited()).toBe(1);
  });

  it('refuses the conflicting outcome', async () => {
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS], [PERMISSIONS.LIFECYCLE_STEPS]);
    const ids = await waitingStep(ctx.tenantId);
    await outcome(ids, token, { outcome: 'completed', attempt: 1 });

    const conflict = await outcome(ids, token, { outcome: 'failed', attempt: 1, note: 'Could not reach AD.' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ type: expect.stringMatching(/step-outcome-conflict$/), status: 409, outcome: 'completed' });
    expect(await audited()).toBe(1);
  });

  it("refuses an earlier attempt's ticket and names the current attempt", async () => {
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS], [PERMISSIONS.LIFECYCLE_STEPS]);
    const ids = await waitingStep(ctx.tenantId);
    await outcome(ids, token, { outcome: 'failed', attempt: 1 });
    await retryLifecycleOperation(ctx.tenantId, ids.operationId);
    await transitionLifecycleStep(ctx.tenantId, ids.operationId, 'targets', 'running', {
      responseCategory: 'read_back_incomplete',
    });

    const stale = await outcome(ids, token, { outcome: 'completed', attempt: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      type: expect.stringMatching(/step-outcome-conflict$/),
      detail: 'Outcome is for attempt 1 of step "Revoke and verify target access"; attempt 2 is current.',
      attempt: 2,
    });
    expect((await outcome(ids, token, { outcome: 'completed', attempt: 2 })).json()).toMatchObject({ changed: true, attempt: 2 });
  });

  it('refuses a token without the lifecycle.steps scope', async () => {
    // The account holds both; the token was minted for something else.
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS, PERMISSIONS.PROVISION_MANAGE], [PERMISSIONS.PROVISION_MANAGE]);
    const ids = await waitingStep(ctx.tenantId);

    const res = await outcome(ids, token, { outcome: 'completed', attempt: 1 });
    expect(res.statusCode).toBe(403);
    expect(res.json().detail).toBe(`Requires ${PERMISSIONS.LIFECYCLE_STEPS}`);
    expect(await audited()).toBe(0);
  });

  it('refuses an account whose role lacks lifecycle.steps', async () => {
    const token = await ticketSystem([PERMISSIONS.PROVISION_READ], [PERMISSIONS.LIFECYCLE_STEPS]);
    const ids = await waitingStep(ctx.tenantId);
    expect((await outcome(ids, token, { outcome: 'completed', attempt: 1 })).statusCode).toBe(403);
  });

  it("answers 404 for another tenant's step and leaves it alone", async () => {
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS], [PERMISSIONS.LIFECYCLE_STEPS]);
    const other = (await prisma.tenant.create({ data: { name: 'Fabrikam', slug: 'fabrikam' } })).id;
    const theirs = await waitingStep(other);

    const res = await outcome(theirs, token, { outcome: 'completed', attempt: 1 });
    expect(res.statusCode).toBe(404);
    const step = await withTenant(other, (tx) => tx.lifecycleStep.findUniqueOrThrow({ where: { id: theirs.stepId } }));
    expect(step.status).toBe('running');
  });

  it('refuses an outcome it does not know', async () => {
    const token = await ticketSystem([PERMISSIONS.LIFECYCLE_STEPS], [PERMISSIONS.LIFECYCLE_STEPS]);
    const ids = await waitingStep(ctx.tenantId);
    expect((await outcome(ids, token, { outcome: 'done', attempt: 1 })).statusCode).toBe(400);
  });
});
