import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { createEndpoint } from '../notify/webhook-service.js';
import { runWebhookJob, type WebhookPoster } from '../notify/webhook-jobs.js';
import { verifyWebhook } from '../notify/webhook-signature.js';
import {
  createLifecycleOperation,
  getLifecycleOperation,
  retryLifecycleOperation,
  transitionLifecycleStep,
} from './operation-service.js';
import { LIFECYCLE_STEP_MANUAL_EVENT } from './handoff-event.js';
import {
  LifecycleStepNotFoundError,
  LifecycleStepOutcomeConflictError,
  recordLifecycleStepOutcome,
} from './handoff.js';

const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
let tenantId: string;
let otherTenantId: string;
let personId: string;
let actorUserId: string;

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  otherTenantId = (await prisma.tenant.create({ data: { name: 'Other', slug: 'other' } })).id;
  ({ personId, actorUserId } = await withTenant(tenantId, async (tx) => ({
    personId: (await tx.person.create({ data: { tenantId, givenName: 'Maya', familyName: 'Okafor' } })).id,
    actorUserId: (
      await tx.user.create({ data: { tenantId, login: 'jira', email: 'jira@acme.test', displayName: 'Jira' } })
    ).id,
  })));
});

/** A mover whose target step waits for a person, as a read-back that did not prove the change leaves it. */
async function moverWaitingForPerson(tenant = tenantId, person = personId) {
  const operation = await createLifecycleOperation({
    tenantId: tenant,
    personId: person,
    kind: 'move',
    idempotencyKey: `move-${randomUUID()}`,
    input: {},
    steps: [{ key: 'targets', title: 'Reconcile and verify target access', required: true }],
    sloMinutes: 60,
  });
  await withTenant(tenant, (tx) =>
    tx.personProvisionReceipt.create({
      data: {
        tenantId: tenant,
        personId: person,
        targetSystemId: randomUUID(),
        targetName: 'Contoso AD',
        requestKey: operation.id,
        status: 'verification_pending',
      },
    }),
  );
  await waitForPerson(tenant, operation.id);
  const step = (await getLifecycleOperation(tenant, operation.id)).steps[0]!;
  return { operationId: operation.id, stepId: step.id };
}

const waitForPerson = (tenant: string, operationId: string) =>
  transitionLifecycleStep(tenant, operationId, 'targets', 'running', {
    message: 'Waiting for the target or for manual verification.',
    responseCategory: 'read_back_incomplete',
  });

const deliveries = (event = LIFECYCLE_STEP_MANUAL_EVENT) =>
  withTenant(tenantId, (tx) => tx.webhookDelivery.findMany({ where: { event }, include: { endpoint: true } }));

const audited = (action: string) =>
  withTenant(tenantId, (tx) => tx.auditEvent.count({ where: { action } }));

describe('the lifecycle-step-manual event', () => {
  it('is written once per attempt, again after a retry, and not on a repeat within an attempt', async () => {
    await withTenant(tenantId, async (tx) => {
      await tx.webhookEndpoint.create({ data: { tenantId, name: 'Jira', url: 'https://jira.example.com/hook', enabled: true, events: ['lifecycle-steps'] } });
      await tx.webhookEndpoint.create({ data: { tenantId, name: 'Approvals', url: 'https://other.example.com/hook', enabled: true, events: ['approvals'] } });
    });
    const { operationId, stepId } = await moverWaitingForPerson();

    // A second receipt update in the same attempt: nothing new.
    await waitForPerson(tenantId, operationId);
    expect(await deliveries()).toHaveLength(1);

    // A retry starts attempt 2; the step needs a person again: a new ticket.
    await retryLifecycleOperation(tenantId, operationId);
    await waitForPerson(tenantId, operationId);
    await waitForPerson(tenantId, operationId);
    const attempts = (await deliveries())
      .map((row) => (row.payload as { data: { attempt: number } }).data.attempt)
      .sort();
    expect(attempts).toEqual([1, 2]);

    const rows = (await deliveries()).filter((row) => (row.payload as { data: { attempt: number } }).data.attempt === 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.endpoint.name).toBe('Jira');
    const payload = rows[0]!.payload as { tenantId: string; requestId: string; data: Record<string, unknown> };
    expect(payload.tenantId).toBe(tenantId);
    expect(payload.requestId).toBe(operationId);
    expect(payload.data).toMatchObject({
      operationId,
      operationKind: 'mover',
      stepId,
      stepName: 'Reconcile and verify target access',
      personId,
      personName: 'Maya Okafor',
      targetName: 'Contoso AD',
    });
    expect(payload.data.dueAt).toEqual(expect.any(String));
    expect(payload.data.consoleUrl).toContain(`/admin/lifecycle-operations/${operationId}`);

    const step = await withTenant(tenantId, (tx) => tx.lifecycleStep.findUniqueOrThrow({ where: { id: stepId } }));
    expect(step.handoffAttempt).toBe(2);
    expect(step.handoffAt).not.toBeNull();
  });

  it('is written for an all-events endpoint and not for a step that is only running', async () => {
    await withTenant(tenantId, (tx) =>
      tx.webhookEndpoint.create({ data: { tenantId, name: 'All', url: 'https://all.example.com/hook', enabled: true, events: [] } }),
    );
    const operation = await createLifecycleOperation({
      tenantId,
      personId,
      kind: 'onboard',
      idempotencyKey: 'hire-1',
      input: {},
      steps: [{ key: 'targets', title: 'Create and verify target access', required: true }],
    });
    await transitionLifecycleStep(tenantId, operation.id, 'targets', 'running');
    expect(await deliveries()).toHaveLength(0);
    await waitForPerson(tenantId, operation.id);
    expect(await deliveries()).toHaveLength(1);
  });

  it('reaches a subscribed endpoint signed with its secret', async () => {
    const endpoint = await withTenant(tenantId, (tx) =>
      createEndpoint(tx, provider, { name: 'ServiceNow', url: 'https://sn.example.com/api/syntra', enabled: true, events: ['lifecycle-steps'] }),
    );
    const { stepId } = await moverWaitingForPerson();

    const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
    const poster: WebhookPoster = async (url, body, headers) => {
      sent.push({ url, body, headers });
      return { status: 200 };
    };
    const now = new Date();
    const result = await runWebhookJob(provider, { tenantId }, { poster, now });
    expect(result.delivered).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://sn.example.com/api/syntra');
    expect(sent[0]!.headers['x-syntra-event']).toBe(LIFECYCLE_STEP_MANUAL_EVENT);
    expect(verifyWebhook(endpoint.secret, sent[0]!.body, sent[0]!.headers['x-syntra-signature']!, now)).toBe(true);
    expect(JSON.parse(sent[0]!.body).data.stepId).toBe(stepId);
  });
});

describe('recordLifecycleStepOutcome', () => {
  const complete = (
    ids: { operationId: string; stepId: string },
    outcome: 'completed' | 'failed' = 'completed',
    tenant = tenantId,
    attempt = 1,
  ) =>
    recordLifecycleStepOutcome(tenant, {
      ...ids,
      outcome,
      attempt,
      note: 'Checked in Contoso AD. Ticket ITSM-1042.',
      actorUserId,
      sourceIp: null,
      tokenId: null,
    });

  it('completes the step as Confirm by hand does, and audits it once', async () => {
    const ids = await moverWaitingForPerson();
    const first = await complete(ids);
    expect(first).toMatchObject({ changed: true, stepStatus: 'manual', operationStatus: 'completed', outcome: 'completed' });

    const operation = await getLifecycleOperation(tenantId, ids.operationId);
    expect(operation.steps[0]!.message).toBe('Completed by Jira: Checked in Contoso AD. Ticket ITSM-1042.');
    expect(operation.caseEvents.map((event) => event.kind)).toContain('step_outcome');
    expect(await audited('lifecycle.step.completed')).toBe(1);
  });

  it('answers a repeat of the same outcome with no change and no second audit event', async () => {
    const ids = await moverWaitingForPerson();
    await complete(ids);
    const again = await complete(ids);
    expect(again).toMatchObject({ changed: false, stepStatus: 'manual' });
    expect(await audited('lifecycle.step.completed')).toBe(1);
  });

  it('refuses the other outcome once the step is settled', async () => {
    const ids = await moverWaitingForPerson();
    await complete(ids);
    await expect(complete(ids, 'failed')).rejects.toBeInstanceOf(LifecycleStepOutcomeConflictError);
    expect(await audited('lifecycle.step.failed')).toBe(0);
  });

  it('fails the step and the operation', async () => {
    const ids = await moverWaitingForPerson();
    const failed = await complete(ids, 'failed');
    expect(failed).toMatchObject({ changed: true, stepStatus: 'failed', operationStatus: 'failed' });
    expect((await complete(ids, 'failed')).changed).toBe(false);
    expect(await audited('lifecycle.step.failed')).toBe(1);
  });

  it("refuses an earlier attempt's ticket and settles the current one", async () => {
    const ids = await moverWaitingForPerson();
    await complete(ids, 'failed');
    await retryLifecycleOperation(tenantId, ids.operationId);
    await waitForPerson(tenantId, ids.operationId);

    const stale = complete(ids, 'completed', tenantId, 1);
    await expect(stale).rejects.toBeInstanceOf(LifecycleStepOutcomeConflictError);
    await expect(stale).rejects.toMatchObject({
      message: 'Outcome is for attempt 1 of step "Reconcile and verify target access"; attempt 2 is current.',
      current: { attempt: 2, status: 'running' },
    });
    // The same outcome as attempt 1 had is refused too: it is a different ticket.
    await expect(complete(ids, 'failed', tenantId, 1)).rejects.toBeInstanceOf(LifecycleStepOutcomeConflictError);

    expect(await complete(ids, 'completed', tenantId, 2)).toMatchObject({ changed: true, attempt: 2, stepStatus: 'manual' });
  });

  it('refuses a step that was never handed off', async () => {
    const operation = await createLifecycleOperation({
      tenantId,
      personId,
      kind: 'onboard',
      idempotencyKey: 'hire-2',
      input: {},
      steps: [{ key: 'targets', title: 'Create and verify target access', required: true }],
    });
    await transitionLifecycleStep(tenantId, operation.id, 'targets', 'running');
    await expect(complete({ operationId: operation.id, stepId: operation.steps[0]!.id })).rejects.toBeInstanceOf(
      LifecycleStepOutcomeConflictError,
    );
  });

  it("does not find another tenant's step", async () => {
    const otherPerson = await withTenant(otherTenantId, async (tx) =>
      (await tx.person.create({ data: { tenantId: otherTenantId, givenName: 'Jan', familyName: 'de Vries' } })).id,
    );
    const theirs = await moverWaitingForPerson(otherTenantId, otherPerson);
    await expect(complete(theirs)).rejects.toBeInstanceOf(LifecycleStepNotFoundError);
    const untouched = await getLifecycleOperation(otherTenantId, theirs.operationId);
    expect(untouched.steps[0]!.status).toBe('running');
  });
});
