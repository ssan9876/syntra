import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@syntra/db';
import { currentCorrelationId, newCorrelationId, withCorrelation } from '@syntra/connectors';
import { syncScheduleKey } from '../sync/jobs.js';
import { createScheduler, type Scheduler } from './scheduler.js';
import { applyPersonSourceSchedule, PERSON_IMPORT_JOB, personSourceScheduleKey } from '../person-source/jobs.js';

let scheduler: Scheduler;

const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://syntra_app:syntra_app@localhost:5432/syntra';

beforeEach(() => {
  scheduler = createScheduler(DATABASE_URL);
});

afterEach(async () => {
  await scheduler.stop();
});

const waitFor = async (predicate: () => boolean, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
};

describe('scheduler', () => {
  it('registers and removes an HR import schedule using the real pg-boss validator', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const sourceId = '22222222-2222-4222-8222-222222222222';
    const key = personSourceScheduleKey(tenantId, sourceId);
    scheduler.register(PERSON_IMPORT_JOB, async () => {});
    await scheduler.start();
    try {
      await applyPersonSourceSchedule(scheduler, tenantId, {
        id: sourceId, enabled: true, schedule: '0 0 1 1 *',
      });
      const rows = await prisma.$queryRaw<{ key: string }[]>`
        SELECT key FROM pgboss.schedule WHERE name = ${PERSON_IMPORT_JOB} AND key = ${key}
      `;
      expect(rows).toEqual([{ key }]);
      await applyPersonSourceSchedule(scheduler, tenantId, {
        id: sourceId, enabled: false, schedule: '0 0 1 1 *',
      });
      expect(await prisma.$queryRaw`
        SELECT key FROM pgboss.schedule WHERE name = ${PERSON_IMPORT_JOB} AND key = ${key}
      `).toEqual([]);
    } finally {
      await scheduler.unschedule(PERSON_IMPORT_JOB, key);
    }
  });

  it('runs an enqueued job', async () => {
    const seen: string[] = [];
    scheduler.register<{ value: string }>('test.echo', async (data) => {
      seen.push(data.value);
    });
    await scheduler.start();
    await scheduler.enqueue('test.echo', { value: 'hello' });

    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(['hello']);
  });

  it('carries the tenant in the payload rather than ambiently', async () => {
    // A background job has no request and therefore no bound tenant. The
    // handler must be told which tenant it is acting for.
    const seen: string[] = [];
    scheduler.register<{ tenantId: string }>('test.tenant', async (data) => {
      seen.push(data.tenantId);
    });
    await scheduler.start();
    await scheduler.enqueue('test.tenant', { tenantId: 'tenant-abc' });

    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(['tenant-abc']);
  });

  it('carries the correlation id through a chain of jobs, and hides the carrier from handlers', async () => {
    // The HR import -> provisioning run -> connector call chain in miniature:
    // a request enqueues job A, A enqueues B. Both must run under the
    // request's id, and neither handler may see the carrier field.
    const seen: Array<{ job: string; data: unknown; correlationId: string | null }> = [];
    scheduler.register<{ step: string }>('test.chain.a', async (data) => {
      seen.push({ job: 'a', data, correlationId: currentCorrelationId() });
      await scheduler.enqueue('test.chain.b', { step: 'b' });
    });
    scheduler.register<{ step: string }>('test.chain.b', async (data) => {
      seen.push({ job: 'b', data, correlationId: currentCorrelationId() });
    });
    scheduler.register('test.chain.fresh', async () => {
      seen.push({ job: 'fresh', data: null, correlationId: currentCorrelationId() });
    });
    await scheduler.start();

    const requestId = newCorrelationId();
    await withCorrelation(requestId, () => scheduler.enqueue('test.chain.a', { step: 'a' }));
    // Enqueued outside any request: a fresh id, never none.
    await scheduler.enqueue('test.chain.fresh', {});

    await waitFor(() => seen.length === 3);
    const byJob = Object.fromEntries(seen.map((entry) => [entry.job, entry]));
    expect(byJob.a).toEqual({ job: 'a', data: { step: 'a' }, correlationId: requestId });
    expect(byJob.b).toEqual({ job: 'b', data: { step: 'b' }, correlationId: requestId });
    expect(byJob.fresh!.correlationId).toMatch(/^[0-9a-f]{32}$/);
    expect(byJob.fresh!.correlationId).not.toBe(requestId);
  });

  it('retries a handler that throws', async () => {
    let attempts = 0;
    scheduler.register('test.flaky', async () => {
      attempts++;
      if (attempts < 2) throw new Error('transient');
    });
    await scheduler.start();
    await scheduler.enqueue('test.flaky', {});

    await waitFor(() => attempts >= 2, 60_000);
    expect(attempts).toBeGreaterThanOrEqual(2);
  }, 90_000);

  it('writes the queue policy onto a queue that already exists, and groups each job', async () => {
    // createQueue is ON CONFLICT DO NOTHING in pg-boss, so without an update
    // an upgraded installation keeps the 15-minute expiry it started with.
    const queue = 'test.policy';
    const first = createScheduler(DATABASE_URL);
    first.register(queue, async () => {});
    await first.start();
    await first.stop();

    let ran = 0;
    scheduler.register<{ tenantId: string; sourceId: string }>(queue, async () => { ran++; }, {
      expireInSeconds: 3 * 60 * 60,
      heartbeatSeconds: 120,
      localConcurrency: 2,
      groupBy: (data) => `${data.tenantId}/${data.sourceId}`,
    });
    await scheduler.start();
    const [row] = await prisma.$queryRaw<{ expire_seconds: number; heartbeat_seconds: number | null }[]>`
      SELECT expire_seconds, heartbeat_seconds FROM pgboss.queue WHERE name = ${queue}
    `;
    expect(row).toEqual({ expire_seconds: 3 * 60 * 60, heartbeat_seconds: 120 });

    const id = await scheduler.enqueue(queue, { tenantId: 't1', sourceId: 's1' });
    const [job] = await prisma.$queryRaw<{ group_id: string | null }[]>`
      SELECT group_id FROM pgboss.job WHERE id = ${id}::uuid
    `;
    expect(job).toEqual({ group_id: 't1/s1' });
    await waitFor(() => ran === 1);
  });

  it('refuses to enqueue a job with no registered handler', async () => {
    await scheduler.start();
    await expect(scheduler.enqueue('test.unknown', {})).rejects.toThrow(
      /no handler/i,
    );
  });

  it('refuses to schedule a job with no registered handler', async () => {
    await scheduler.start();
    await expect(
      scheduler.schedule('test.unknown', '0 * * * *'),
    ).rejects.toThrow(/no handler/i);
  });

  it('is safe to stop without ever starting', async () => {
    await expect(scheduler.stop()).resolves.toBeUndefined();
  });

  it('keeps one schedule per key on a shared queue, and removes only the key it is asked to', async () => {
    // Directory sources all share the `sync.run` queue, and pg-boss keys its
    // schedule table on (name, key) with key defaulting to ''. Without a key
    // per source the second schedule silently overwrites the first, and only
    // the last source scheduled ever runs. That is why `schedule()` takes a
    // key at all, so this asserts it against the real table rather than a
    // stub.
    const queue = 'test.keyed';
    const schedules = () =>
      prisma.$queryRaw<{ key: string; cron: string }[]>`
        SELECT key, cron FROM pgboss.schedule WHERE name = ${queue} ORDER BY key
      `;

    // The production key shape, not a convenient stand-in. pg-boss runs every
    // key through `Attorney.assertKey`, which allows only word characters,
    // dots, hyphens and slashes -- so a test using `source-a` would prove the
    // keying works and prove nothing about whether the keys this code actually
    // generates are ones pg-boss will take. The two source ids differ in their
    // last digit only, so the shared tenant prefix leaves them in this order.
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const first = syncScheduleKey(tenantId, '22222222-2222-4222-8222-222222222221');
    const second = syncScheduleKey(tenantId, '22222222-2222-4222-8222-222222222222');

    scheduler.register(queue, async () => {});
    await scheduler.start();

    try {
      await scheduler.schedule(queue, '0 1 * * *', { n: 1 }, first);
      await scheduler.schedule(queue, '0 2 * * *', { n: 2 }, second);

      expect(await schedules()).toEqual([
        { key: first, cron: '0 1 * * *' },
        { key: second, cron: '0 2 * * *' },
      ]);

      // Rescheduling one leaves the other alone, and replaces rather than
      // duplicates: this is the path an edited source takes.
      await scheduler.schedule(queue, '0 3 * * *', { n: 1 }, first);
      expect(await schedules()).toEqual([
        { key: first, cron: '0 3 * * *' },
        { key: second, cron: '0 2 * * *' },
      ]);

      await scheduler.unschedule(queue, first);
      expect((await schedules()).map((r) => r.key)).toEqual([second]);
    } finally {
      // pg-boss keeps its schema outside `public`, so resetDatabase() does not
      // truncate any of this.
      await scheduler.unschedule(queue, first);
      await scheduler.unschedule(queue, second);
    }
  }, 60_000);
});
