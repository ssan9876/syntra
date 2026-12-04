import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantClient } from '@syntra/db';

const enqueueWebhooks = vi.fn(async () => 1);
vi.mock('../notify/webhook-service.js', () => ({ enqueueWebhooks }));

const {
  LIFECYCLE_STEP_MANUAL_EVENT,
  announceStepNeedsPerson,
  lifecycleOperationUrl,
  lifecyclePhase,
  lifecycleStepOutcomeUrl,
  stepNeedsPerson,
} = await import('./handoff-event.js');
const { WEBHOOK_EVENT_GROUPS, eventMatches } = await import('../notify/webhook-event.js');

/** No database: the claim, the lookups and the fan-out are stand-ins. */
function fakeTx(options: { claimed: number }) {
  return {
    lifecycleStep: { updateMany: vi.fn(async () => ({ count: options.claimed })) },
    person: { findFirst: vi.fn(async () => ({ givenName: 'Maya', familyName: 'Okafor' })) },
    personProvisionReceipt: {
      findMany: vi.fn(async () => [
        { targetSystemId: 'target-ad', targetName: 'Contoso AD' },
        { targetSystemId: 'target-ad', targetName: 'Contoso AD' },
        { targetSystemId: 'target-mail', targetName: 'Mail' },
      ]),
    },
  } as unknown as TenantClient;
}

const operation = {
  id: '0e514d5c-0000-4000-8000-000000000001',
  kind: 'offboard',
  attempt: 1,
  personId: '0e514d5c-0000-4000-8000-000000000002',
  sloDeadlineAt: new Date('2026-12-04T16:00:00.000Z'),
};
const step = {
  id: '0e514d5c-0000-4000-8000-000000000003',
  key: 'targets',
  title: 'Revoke and verify target access',
  message: 'Waiting for the target or for manual verification.',
};

beforeEach(() => enqueueWebhooks.mockClear());

describe('stepNeedsPerson', () => {
  it('is a running target step whose read-back did not prove the change', () => {
    expect(stepNeedsPerson({ status: 'running', responseCategory: 'read_back_incomplete' })).toBe(true);
  });

  it('is not a step that is running, settled by hand, or failed', () => {
    expect(stepNeedsPerson({ status: 'running', responseCategory: null })).toBe(false);
    expect(stepNeedsPerson({ status: 'manual', responseCategory: 'read_back_incomplete' })).toBe(false);
    expect(stepNeedsPerson({ status: 'failed', responseCategory: 'read_back_incomplete' })).toBe(false);
  });
});

describe('lifecyclePhase', () => {
  it('names the three kinds as joiner, mover and leaver', () => {
    expect(lifecyclePhase('onboard')).toBe('joiner');
    expect(lifecyclePhase('move')).toBe('mover');
    expect(lifecyclePhase('offboard')).toBe('leaver');
    expect(lifecyclePhase('bulk_retry')).toBe('bulk_retry');
  });
});

describe('urls', () => {
  it('builds the console and callback urls on the public url', () => {
    expect(lifecycleOperationUrl('op', 'https://id.contoso.com/')).toBe('https://id.contoso.com/admin/lifecycle-operations/op');
    expect(lifecycleStepOutcomeUrl('op', 'st', 'https://id.contoso.com')).toBe(
      'https://id.contoso.com/api/admin/lifecycle-operations/op/steps/st/outcome',
    );
  });
});

describe('announceStepNeedsPerson', () => {
  it('writes one delivery with the payload a ticket needs', async () => {
    const tx = fakeTx({ claimed: 1 });
    const now = new Date('2026-12-04T15:00:00.000Z');
    expect(await announceStepNeedsPerson(tx, operation, step, { now, publicUrl: 'https://id.contoso.com' })).toBe(true);
    expect(enqueueWebhooks).toHaveBeenCalledTimes(1);
    const [, events, at] = enqueueWebhooks.mock.calls[0] as unknown as [unknown, { event: string; requestId: string; recipients: string[]; data: Record<string, unknown> }[], Date];
    expect(at).toBe(now);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: LIFECYCLE_STEP_MANUAL_EVENT, requestId: operation.id, recipients: [] });
    expect(events[0]!.data).toEqual({
      operationId: operation.id,
      operationKind: 'leaver',
      lifecycleKind: 'offboard',
      attempt: 1,
      stepId: step.id,
      stepKey: 'targets',
      stepName: 'Revoke and verify target access',
      message: 'Waiting for the target or for manual verification.',
      personId: operation.personId,
      personName: 'Maya Okafor',
      targetId: 'target-ad',
      targetName: 'Contoso AD',
      targets: [
        { id: 'target-ad', name: 'Contoso AD' },
        { id: 'target-mail', name: 'Mail' },
      ],
      dueAt: '2026-12-04T16:00:00.000Z',
      consoleUrl: `https://id.contoso.com/admin/lifecycle-operations/${operation.id}`,
      outcomeUrl: `https://id.contoso.com/api/admin/lifecycle-operations/${operation.id}/steps/${step.id}/outcome`,
    });
  });

  it('writes nothing when the step was already announced in this attempt', async () => {
    // The claim is the `handoffAttempt` column. A second receipt update in
    // the same attempt finds it set and the update matches no row.
    const tx = fakeTx({ claimed: 0 });
    expect(await announceStepNeedsPerson(tx, operation, step)).toBe(false);
    expect(enqueueWebhooks).not.toHaveBeenCalled();
  });

  it('claims a step not yet announced in this attempt, and records the attempt', async () => {
    const tx = fakeTx({ claimed: 1 });
    const retried = { ...operation, attempt: 2 };
    await announceStepNeedsPerson(tx, retried, step);
    expect((tx as unknown as { lifecycleStep: { updateMany: ReturnType<typeof vi.fn> } }).lifecycleStep.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: step.id, OR: [{ handoffAttempt: null }, { handoffAttempt: { lt: 2 } }] },
        data: expect.objectContaining({ handoffAttempt: 2 }),
      }),
    );
    const [, events] = enqueueWebhooks.mock.calls[0] as unknown as [unknown, { data: Record<string, unknown> }[]];
    expect(events[0]!.data.attempt).toBe(2);
  });
});

describe('the lifecycle-alerts group', () => {
  it('holds the four alert templates and not the step event', () => {
    for (const template of ['lifecycle-failed', 'lifecycle-access-blocked', 'lifecycle-overdue', 'lifecycle-escalated']) {
      expect(eventMatches(['lifecycle-alerts'], template)).toBe(true);
    }
    expect(eventMatches(['lifecycle-alerts'], LIFECYCLE_STEP_MANUAL_EVENT)).toBe(false);
    expect(eventMatches(['lifecycle-alerts'], 'lifecycle-assigned')).toBe(false);
  });
});

describe('the lifecycle-steps group', () => {
  it('holds the event and nothing else', () => {
    expect(WEBHOOK_EVENT_GROUPS['lifecycle-steps'].templates).toEqual([LIFECYCLE_STEP_MANUAL_EVENT]);
    expect(eventMatches(['lifecycle-steps'], LIFECYCLE_STEP_MANUAL_EVENT)).toBe(true);
    expect(eventMatches(['lifecycle-steps'], 'lifecycle-failed')).toBe(false);
    expect(eventMatches(['lifecycle-*'], LIFECYCLE_STEP_MANUAL_EVENT)).toBe(true);
  });
});
