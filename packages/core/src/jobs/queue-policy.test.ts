import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createScheduler, LONG_RUNNING_QUEUE } from './scheduler.js';
import { registerSyncJobs, SYNC_JOB } from '../sync/jobs.js';
import { PERSON_IMPORT_JOB, registerPersonImportJobs } from '../person-source/jobs.js';
import { PROVISION_JOB, registerProvisionJobs } from '../provision/jobs.js';
import { PERSON_PROVISION_JOB } from '../provision/person-receipts.js';
import { EXPORT_JOB, EXPORT_SWEEP_JOB, registerExportJobs } from '../exports/export-service.js';
import { registerWebhookJobs, WEBHOOK_DELIVER_JOB } from '../notify/webhook-jobs.js';
import { LOGOUT_DELIVER_JOB, registerLogoutJobs } from '../access/logout-jobs.js';
import { AUDIT_STREAM_JOB, registerAuditStreamJobs } from '../siem/stream-jobs.js';
import { AUTOMATE_OUTBOX_JOB, AUTOMATE_TICK_JOB, registerAutomateJobs } from '../automate/jobs.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import type { Transport } from '../notify/notification-service.js';

const boss = vi.hoisted(() => ({
  start: vi.fn(), stop: vi.fn(), createQueue: vi.fn(), updateQueue: vi.fn(), work: vi.fn(),
  on: vi.fn(), send: vi.fn(), schedule: vi.fn(),
}));
vi.mock('pg-boss', () => ({ PgBoss: vi.fn(function () { return boss; }) }));
beforeEach(() => { vi.resetAllMocks(); });

const provider = {} as MasterKeyProvider;
const transport = {} as Transport;
const tenantId = '11111111-1111-4111-8111-111111111111';
const scopeId = '22222222-2222-4222-8222-222222222222';

async function startAll() {
  const scheduler = createScheduler('postgresql://unused');
  registerSyncJobs(scheduler, provider);
  registerPersonImportJobs(scheduler, provider);
  registerProvisionJobs(scheduler, provider, transport);
  registerExportJobs(scheduler, provider);
  registerWebhookJobs(scheduler, provider);
  registerLogoutJobs(scheduler, provider);
  registerAuditStreamJobs(scheduler, provider, { host: 'syntra.test', version: 'test' });
  registerAutomateJobs(scheduler, transport);
  await scheduler.start();
  return scheduler;
}

const queueOptions = (name: string) => boss.updateQueue.mock.calls.find(([queue]) => queue === name)?.[1];
const createOptions = (name: string) => boss.createQueue.mock.calls.find(([queue]) => queue === name)?.[1];
const workOptions = (name: string) => boss.work.mock.calls.find(([queue]) => queue === name)?.[1];

describe('queue policies', () => {
  it.each([SYNC_JOB, PERSON_IMPORT_JOB, PROVISION_JOB])('%s runs for hours, with a heartbeat, one per scope', async (name) => {
    await startAll();
    expect(createOptions(name)).toMatchObject({
      retryLimit: 3,
      expireInSeconds: LONG_RUNNING_QUEUE.expireInSeconds,
      heartbeatSeconds: LONG_RUNNING_QUEUE.heartbeatSeconds,
    });
    expect(queueOptions(name)).toEqual({
      retryLimit: 3,
      retryBackoff: true,
      expireInSeconds: 6 * 60 * 60,
      heartbeatSeconds: 5 * 60,
    });
    expect(workOptions(name)).toEqual({ localConcurrency: 4, groupConcurrency: 1 });
  });

  it('keeps the long expiry under the 24-hour pg-boss cap', () => {
    expect(LONG_RUNNING_QUEUE.expireInSeconds).toBeLessThanOrEqual(24 * 60 * 60);
  });

  it('groups a sync or import job by tenant and source, and a provisioning run by tenant and target', async () => {
    const scheduler = await startAll();
    await scheduler.enqueue(SYNC_JOB, { tenantId, sourceId: scopeId, runId: 'r1' });
    await scheduler.enqueue(PERSON_IMPORT_JOB, { tenantId, sourceId: scopeId });
    await scheduler.enqueue(PROVISION_JOB, { tenantId, targetSystemId: scopeId }, { startAfterSeconds: 5 });
    await scheduler.schedule(PROVISION_JOB, '0 1 * * *', { tenantId, targetSystemId: scopeId }, `${tenantId}/${scopeId}`);

    const group = { id: `${tenantId}/${scopeId}` };
    expect(boss.send.mock.calls.map((call) => [call[0], call[2]])).toEqual([
      [SYNC_JOB, { group }],
      [PERSON_IMPORT_JOB, { group }],
      [PROVISION_JOB, { group, startAfter: 5 }],
    ]);
    expect(boss.schedule).toHaveBeenCalledWith(PROVISION_JOB, '0 1 * * *', expect.anything(), { key: `${tenantId}/${scopeId}`, group });
  });

  it('does not group person provisioning or exports, which claim their own rows', async () => {
    const scheduler = await startAll();
    expect(workOptions(PERSON_PROVISION_JOB)).toEqual({ localConcurrency: 4 });
    expect(queueOptions(PERSON_PROVISION_JOB)).toMatchObject({ expireInSeconds: 6 * 60 * 60, heartbeatSeconds: 300 });
    expect(workOptions(EXPORT_JOB)).toEqual({ localConcurrency: 2 });
    expect(queueOptions(EXPORT_JOB)).toMatchObject({ expireInSeconds: 2 * 60 * 60, heartbeatSeconds: 300 });

    await scheduler.enqueue(EXPORT_JOB, { tenantId, exportId: scopeId });
    expect(boss.send).toHaveBeenCalledWith(EXPORT_JOB, expect.anything(), {});
  });

  it.each([WEBHOOK_DELIVER_JOB, LOGOUT_DELIVER_JOB, AUDIT_STREAM_JOB, AUTOMATE_OUTBOX_JOB])(
    '%s runs tenants side by side, one job per tenant',
    async (name) => {
      const scheduler = await startAll();
      expect(workOptions(name)).toEqual({ localConcurrency: 4, groupConcurrency: 1 });
      expect(queueOptions(name)).toMatchObject({ expireInSeconds: 15 * 60, heartbeatSeconds: null });
      await scheduler.enqueue(name, { tenantId });
      expect(boss.send).toHaveBeenCalledWith(name, expect.anything(), { group: { id: tenantId } });
    },
  );

  it.each([EXPORT_SWEEP_JOB, AUTOMATE_TICK_JOB])('%s keeps the defaults: one at a time, one per tenant', async (name) => {
    await startAll();
    expect(workOptions(name)).toEqual({ localConcurrency: 1, groupConcurrency: 1 });
    expect(queueOptions(name)).toEqual({ retryLimit: 3, retryBackoff: true, expireInSeconds: 15 * 60, heartbeatSeconds: null });
  });
});
