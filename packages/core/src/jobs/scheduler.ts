import { PgBoss } from 'pg-boss';
import { TenantRetiredError } from '@syntra/db';
import {
  extractContext,
  isCorrelationId,
  jobTraceCarrier,
  JOB_TRACE_KEY,
  newCorrelationId,
  oplog,
  serializeError,
  SpanKind,
  splitJobPayload,
  withCorrelation,
  withSpan,
} from '@syntra/connectors';
import { missingFrom, trackIntents, type ScheduleRef } from './reconcile.js';

export type JobHandler<T> = (data: T) => Promise<void>;

/**
 * How one queue's jobs are run. Declared where the handler is registered,
 * because the handler is what knows how long it takes and what it may run
 * beside.
 */
export interface QueuePolicy<T = unknown> {
  /**
   * Seconds one attempt may stay active before pg-boss fails it and retries.
   * The original handler is not stopped when that happens, so this must be
   * longer than the slowest real run. pg-boss caps it at 24 hours.
   */
  expireInSeconds?: number;
  /**
   * Seconds without a heartbeat after which pg-boss treats the worker as gone
   * and retries the job. The worker refreshes it every half interval while
   * the handler runs, so a crashed process is noticed in minutes rather than
   * at `expireInSeconds`.
   */
  heartbeatSeconds?: number;
  /** Jobs of this queue one process runs at once. */
  localConcurrency?: number;
  /**
   * Jobs with the same key never run at the same time, across every process
   * (pg-boss `groupConcurrency: 1`). `null` turns grouping off. The default
   * is the payload's `tenantId`.
   */
  groupBy?: ((data: T) => string | null) | null;
}

/** The payload's tenant, the default group. */
export function tenantGroup(data: unknown): string | null {
  const tenantId = (data as { tenantId?: unknown } | null)?.tenantId;
  return typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null;
}

/** pg-boss's own default, kept for short sweeps. */
export const DEFAULT_EXPIRE_SECONDS = 15 * 60;

/**
 * A directory read, an HR import or a provisioning preview and apply. Six
 * hours is `STALE_RUN_MS`, after which the run row is treated as wreckage
 * anyway; the heartbeat catches a dead worker long before that.
 */
export const LONG_RUNNING_QUEUE = {
  expireInSeconds: 6 * 60 * 60,
  heartbeatSeconds: 5 * 60,
  localConcurrency: 4,
} as const satisfies QueuePolicy;

/**
 * Mail, webhook, logout and SIEM senders. Network-bound, so one tenant's slow
 * endpoint must not hold up every other tenant's deliveries; still one job
 * per tenant at a time through the default tenant group.
 */
export const DELIVERY_QUEUE = {
  localConcurrency: 4,
} as const satisfies QueuePolicy;

/** Group key for work scoped to one source or target of one tenant. */
export function scopeGroup(tenantId: string, scopeId: string): string {
  return `${tenantId}/${scopeId}`;
}

interface ResolvedPolicy {
  expireInSeconds: number;
  heartbeatSeconds: number | null;
  localConcurrency: number;
  groupBy: ((data: unknown) => string | null) | null;
}

export function resolveQueuePolicy<T>(policy: QueuePolicy<T> = {}): ResolvedPolicy {
  return {
    expireInSeconds: policy.expireInSeconds ?? DEFAULT_EXPIRE_SECONDS,
    heartbeatSeconds: policy.heartbeatSeconds ?? null,
    localConcurrency: policy.localConcurrency ?? 1,
    groupBy: policy.groupBy === undefined
      ? tenantGroup
      : (policy.groupBy as ((data: unknown) => string | null) | null),
  };
}

export interface Scheduler {
  start(): Promise<void>;
  stop(): Promise<void>;
  register<T>(name: string, handler: JobHandler<T>, policy?: QueuePolicy<T>): void;
  enqueue<T>(name: string, data: T, options?: { startAfterSeconds?: number }): Promise<string | null>;
  /**
   * `key` distinguishes several schedules on one queue, and is not optional
   * in practice. pg-boss keys its schedule table on `(name, key)` with `key`
   * defaulting to the empty string, so two schedules on the same queue
   * without one are the same row: the second silently replaces the first, and
   * every directory source but the last one scheduled stops running.
   */
  schedule(name: string, cron: string, data?: unknown, key?: string): Promise<void>;
  unschedule(name: string, key?: string): Promise<void>;
  /**
   * Every schedule this process asked for that pg-boss does not hold a row
   * for.
   *
   * The scheduler's callers catch per-tenant and carry on, which is right --
   * one tenant's bad cron must not cost everybody else their sync -- and
   * which means a failure hitting EVERY tenant looks exactly like one
   * tenant's bad data. This is how startup finds out the difference. See
   * `reconcile.ts` for what it cost to learn that.
   */
  missingSchedules(): Promise<ScheduleRef[]>;
}

/**
 * The payload as it is stored: the caller's data plus, under
 * `JOB_TRACE_KEY`, the correlation id of the request or job that enqueued it
 * and -- when tracing is on -- its W3C trace context.
 *
 * This is how "an HR import caused a provisioning run which called a
 * connector" stays one story across three processes' worth of queue hops:
 * each enqueue carries the id forward and `runJob` re-establishes it, so the
 * audit events, log lines and spans of every step share it.
 *
 * Only plain-object payloads are annotated; anything else is sent unchanged,
 * as is a payload enqueued outside any request or job (nothing to carry).
 */
export function withJobTrace<T>(data: T): T {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const carrier = jobTraceCarrier();
  if (!carrier) return data;
  return { ...data, [JOB_TRACE_KEY]: carrier } as T;
}

/**
 * Run one job under its correlation id and, when tracing is on, a CONSUMER
 * span parented on the enqueuer's trace. The handler receives the payload
 * WITHOUT the trace field, so no handler schema has to know it exists.
 *
 * A job with no carrier -- a cron-scheduled one, or one enqueued before this
 * existed -- starts a fresh correlation id rather than running without one.
 *
 * Span attributes: queue name, job id, retry count and the tenant id when the
 * payload has one. Never the rest of the payload.
 */
export async function runJob<T>(
  name: string,
  job: { id: string; data: T; retryCount?: number },
  handler: JobHandler<T>,
): Promise<void> {
  const { data, carrier } = splitJobPayload(job.data);
  const tenantId = (data as { tenantId?: unknown } | null)?.tenantId;
  const parent = carrier?.traceparent
    ? extractContext({ traceparent: carrier.traceparent, ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}) })
    : undefined;
  await withSpan(
    `job ${name}`,
    {
      kind: SpanKind.CONSUMER,
      ...(parent ? { parent } : {}),
      attributes: {
        'messaging.system': 'pg-boss',
        'messaging.destination.name': name,
        'messaging.message.id': job.id,
        'syntra.job.retry_count': job.retryCount,
        'syntra.tenant_id': typeof tenantId === 'string' ? tenantId : undefined,
      },
    },
    async (span) => {
      // With tracing on and no carrier the span's own trace id becomes the
      // correlation id, so the two agree; otherwise the carried id wins.
      const traceId = span?.spanContext().traceId;
      const correlationId = carrier?.correlationId ?? (isCorrelationId(traceId) ? traceId : newCorrelationId());
      await withCorrelation(correlationId, () => handler(data));
    },
  );
}

/** The ids a job payload may carry, logged so a failure can be traced to its object. */
const JOB_ID_FIELDS = ['tenantId', 'targetSystemId', 'runId', 'sourceId', 'receiptId', 'exportId', 'operationId', 'personId'] as const;

/**
 * One error line per failed attempt: which job, which attempt, what it was
 * working on and the error. pg-boss retries silently, so without this a
 * failing job left nothing in the service log.
 */
function logJobFailure(name: string, job: { id: string; data: unknown; retryCount?: number }, error: unknown): void {
  const { data } = splitJobPayload(job.data);
  const payload = (data ?? {}) as Record<string, unknown>;
  const ids: Record<string, unknown> = {};
  for (const field of JOB_ID_FIELDS) if (typeof payload[field] === 'string') ids[field] = payload[field];
  const attempt = (job.retryCount ?? 0) + 1;
  const message = error instanceof Error ? error.message : String(error);
  oplog('error', `job ${name} failed (attempt ${attempt}): ${message}`, {
    job: name,
    jobId: job.id,
    attempt,
    ...ids,
    err: serializeError(error),
  });
}

/**
 * A thin wrapper over pg-boss, which keeps the queue in the same PostgreSQL
 * instance as everything else — no Redis.
 *
 * `enqueue` sends on pg-boss's own pool, NOT on the caller's transaction: a
 * job enqueued inside `withTenant` is committed at once and survives that
 * transaction rolling back. Enqueue after the row it names has committed.
 *
 * Jobs carry their tenant in the payload. A background job has no request and
 * therefore no bound tenant, so a handler opens its own withTenant using what
 * it was given; there is deliberately no ambient tenant to inherit.
 */
export function createScheduler(
  databaseUrl: string,
  onError: (error: Error) => void = (error) => { process.emitWarning(error); },
): Scheduler {
  const boss = new PgBoss({ connectionString: databaseUrl });
  // EventEmitter treats an unhandled 'error' as a process-level exception.
  // pg-boss emits these for transient polling failures and keeps retrying.
  boss.on('error', onError);

  const handlers = new Map<string, { handler: JobHandler<unknown>; policy: ResolvedPolicy }>();
  // What this process has asked to be scheduled, so startup can check.
  const intents = trackIntents();
  let started = false;

  const registered = (name: string) => {
    const entry = handlers.get(name);
    if (!entry) {
      throw new Error(`no handler registered for job: ${name}`);
    }
    return entry;
  };

  /** pg-boss's `group` option for one payload, or nothing. */
  const groupFor = (name: string, data: unknown): { group?: { id: string } } => {
    const id = registered(name).policy.groupBy?.(data) ?? null;
    return id === null ? {} : { group: { id } };
  };

  return {
    register<T>(name: string, handler: JobHandler<T>, policy?: QueuePolicy<T>) {
      handlers.set(name, { handler: handler as JobHandler<unknown>, policy: resolveQueuePolicy(policy) });
    },

    async start() {
      if (started) return;
      await boss.start();

      for (const [name, { handler, policy }] of handlers) {
        // Retry and expiry belong to the queue in pg-boss 12, not to the
        // client, so they are declared where the queue is created.
        const queueOptions = {
          retryLimit: 3,
          retryBackoff: true,
          expireInSeconds: policy.expireInSeconds,
        };
        await boss.createQueue(name, {
          name,
          ...queueOptions,
          ...(policy.heartbeatSeconds === null ? {} : { heartbeatSeconds: policy.heartbeatSeconds }),
        } as Parameters<typeof boss.createQueue>[1]);
        // createQueue does nothing for a queue that exists, so an upgraded
        // installation would keep the options it was first created with.
        await boss.updateQueue(name, { ...queueOptions, heartbeatSeconds: policy.heartbeatSeconds });
        const workOptions = {
          localConcurrency: policy.localConcurrency,
          ...(policy.groupBy === null ? {} : { groupConcurrency: 1 }),
        };
        await boss.work(name, workOptions, async (jobs) => {
          for (const job of jobs) {
            // A throw is what tells pg-boss to retry. Never swallow it --
            // with one exception. A job for a tenant that has since been
            // erased can never succeed and has nothing left to do; the
            // erasure removed its schedule and queued copies, and this is the
            // copy that was already in flight. Retrying it would turn a
            // completed deletion into three failures and an alert.
            try {
              await runJob(name, job, handler);
            } catch (error) {
              if (error instanceof TenantRetiredError) continue;
              logJobFailure(name, job, error);
              throw error;
            }
          }
        });
      }
      started = true;
    },

    async stop() {
      // pg-boss can own a pool and timers even when start() failed halfway.
      // Its stop() is idempotent and handles both partial and complete starts.
      await boss.stop({ graceful: true });
      started = false;
    },

    async enqueue<T>(name: string, data: T, options?: { startAfterSeconds?: number }) {
      const group = groupFor(name, data);
      return boss.send(name, withJobTrace(data) as object, {
        ...group,
        ...(options?.startAfterSeconds === undefined ? {} : { startAfter: options.startAfterSeconds }),
      });
    },

    async schedule(name: string, cron: string, data: unknown = {}, key = '') {
      const group = groupFor(name, data);
      // Recorded BEFORE the attempt. A call that throws is precisely the one
      // worth reporting, so recording it after a successful return would
      // blind the reconciliation to every failure it exists to catch.
      intents.scheduled(name, key);
      await boss.schedule(name, cron, data as object, { key, ...group });
    },

    async unschedule(name: string, key = '') {
      intents.unscheduled(name, key);
      // Deliberately not gated on `registered`: removing a schedule has
      // to work for a queue this process never registered a handler for, or a
      // source deleted before the handler is wired up keeps firing forever.
      await boss.unschedule(name, key);
    },

    async missingSchedules() {
      // `getSchedules()` returns every row in the table, including ones this
      // process never asked for. `missingFrom` only ever asks whether what we
      // requested is present, never the reverse.
      const rows = await boss.getSchedules();
      return missingFrom(
        intents.list(),
        rows.map((row) => ({ name: row.name, key: row.key ?? '' })),
      );
    },
  };
}
