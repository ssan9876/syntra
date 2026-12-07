import { scrubText } from '@syntra/connectors';
import type { TenantClient } from '@syntra/db';
import { currentTenant } from '../tenant-context.js';
import type { MailSinkWarning } from '../notify/mail-check.js';
import type { InsecureDefault } from './insecure-defaults.js';
import type { BackupProblem } from '../backup/health.js';
import { stoppedReportSchedules } from '../reports/schedule-service.js';

/**
 * Everything in this tenant that has quietly stopped working.
 *
 * **The problem this solves is not that the failures are invisible — it is
 * that they are visible in six different places.** A dead webhook receiver is
 * on the webhooks page, a mail server that stopped answering is a column on
 * the outbox, a provisioning target whose bind credential was rotated is a
 * badge on the targets list, a delegated task that keeps erroring is behind an
 * Activity button. Each of those screens is somewhere an administrator goes
 * for a reason, and none of them is somewhere they go to ask "is anything
 * wrong". So nothing was, until somebody complained.
 *
 * Every entry here is something that has ALREADY given up or is measurably
 * overdue — never a warning about something that might go wrong later. A list
 * that mixes the two is a list people stop reading.
 */

export type IncidentKind =
  | 'scheduler_unavailable'
  | 'mail_to_test_server'
  | 'database_default_password'
  | 'public_url_not_https'
  | 'webhook_undelivered'
  | 'notification_undelivered'
  | 'target_runs_skipped'
  | 'target_never_completed'
  | 'target_runs_partially_applied'
  | 'provision_run_failed'
  | 'sync_run_failed'
  | 'task_failing'
  | 'credential_expired'
  | 'backups_failing'
  | 'siem_export_failing'
  | 'grant_expiry_held'
  | 'expiry_removal_waiting'
  | 'report_delivery_stopped';

export type IncidentSeverity = 'critical' | 'warning';

/**
 * One thing behind an incident: the run that failed, the webhook that was
 * never delivered, the target that keeps skipping -- with the error it gave.
 *
 * `detail` is the stored error put through `scrubText`, which removes
 * credentials, addresses, DNs and long opaque tokens and bounds the length.
 * "14 runs failed" is a count; "Snipe-IT: 401 Unauthorized" is something an
 * administrator can act on, and was the difference asked for.
 */
export interface IncidentItem {
  /** What it is: a target, source, endpoint or credential, by name. */
  label: string;
  /** What went wrong, scrubbed. Null where nothing was recorded. */
  detail: string | null;
  at: Date | null;
  /** Where that one thing is in the console. */
  href: string | null;
}

export interface IncidentAcknowledgement {
  at: Date;
  byUserId: string | null;
  note: string | null;
}

export interface Incident {
  kind: IncidentKind;
  severity: IncidentSeverity;
  /** What is wrong, named. Never a count on its own. */
  title: string;
  /** What follows from it, in one sentence. */
  detail: string;
  /** How many things are in this state. */
  count: number;
  /** The most recent time this was observed, where there is one. */
  lastAt: Date | null;
  /** Where in the console to go. A relative path. */
  href: string;
  /** The individual failures, newest first, at most `ITEM_LIMIT`. */
  items: IncidentItem[];
  /**
   * Whether "resolved" means anything for this kind.
   *
   * An EVENT -- a run that failed, a message never sent -- is over once it has
   * happened, so resolving it is a watermark: only newer ones count. A
   * CONDITION -- a target skipping its runs, an expired credential -- is still
   * true until somebody fixes it, and disappears on its own when they do.
   * Offering "resolve" on a condition would be offering to hide a problem that
   * is still there, so a condition can be acknowledged and nothing else.
   */
  resolvable: boolean;
  /**
   * Somebody said they are handling it. Null once something newer has
   * happened since, so a fresh failure is never hidden behind an old answer.
   */
  acknowledged: IncidentAcknowledgement | null;
}

export const INCIDENT_KINDS: readonly IncidentKind[] = [
  'scheduler_unavailable',
  'mail_to_test_server',
  'database_default_password',
  'public_url_not_https',
  'webhook_undelivered',
  'notification_undelivered',
  'target_runs_skipped',
  'target_never_completed',
  'target_runs_partially_applied',
  'provision_run_failed',
  'sync_run_failed',
  'task_failing',
  'credential_expired',
  'backups_failing',
  'siem_export_failing',
  'grant_expiry_held',
  'expiry_removal_waiting',
  'report_delivery_stopped',
];

export const RESOLVABLE_INCIDENTS: readonly IncidentKind[] = [
  'webhook_undelivered',
  'notification_undelivered',
  'provision_run_failed',
  'sync_run_failed',
  'task_failing',
];

const WEBHOOK_GIVEN_UP = 6;
const OUTBOX_GIVEN_UP = 5;
const STALE_RUN_MS = 2 * 86_400_000;
/** Runs in a row with failed actions before a target is listed. */
const PARTIAL_RUN_STREAK = 3;
/** Action outcomes that keep a run from ending `applied`, as `apply.ts` counts them. */
const FAILED_ACTION_STATUSES = ['failed', 'conflict', 'refused'];
const WEEK_MS = 7 * 86_400_000;
const ITEM_LIMIT = 10;
const DETAIL_MAX = 300;
/** How long a target may owe a removal run before it is listed: one tick and a margin. */
const EXPIRY_RUN_GRACE_MS = 15 * 60_000;

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const shortDate = (d: Date): string =>
  d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

const scrub = (text: string | null | undefined): string | null =>
  text === null || text === undefined || text.trim() === '' ? null : scrubText(text.trim(), DETAIL_MAX);

const latest = (dates: (Date | null | undefined)[]): Date | null =>
  dates.reduce<Date | null>((max, d) => (d && (max === null || d > max) ? d : max), null);

interface StoredState {
  kind: string;
  acknowledgedAt: Date | null;
  acknowledgedById: string | null;
  acknowledgeNote: string | null;
  resolvedAt: Date | null;
}

/** The later of the start of the window and the last resolution. */
const since = (windowStart: Date | null, state: StoredState | undefined): Date | null => {
  const resolved = state?.resolvedAt ?? null;
  if (windowStart === null) return resolved;
  if (resolved === null) return windowStart;
  return resolved > windowStart ? resolved : windowStart;
};

export async function listIncidents(
  tx: TenantClient,
  now: Date,
  options: {
    /**
     * `mailSinkWarning(config)`: the installation's mail goes to a local test
     * server. Configuration, not tenant data, so the route passes it in.
     */
    mailSink?: MailSinkWarning | null;
    /**
     * `insecureDefaults(config)`: a default database password, PUBLIC_URL on
     * plain HTTP. Configuration again, and installation-wide: the route passes
     * these only to a caller who holds `deployment.manage`.
     */
    insecureDefaults?: readonly InsecureDefault[];
    /**
     * `backupProblems(...)` from the backup agent's status. Installation-wide
     * like the two above, and passed only to a `deployment.manage` caller.
     */
    backups?: readonly BackupProblem[];
  } = {},
): Promise<Incident[]> {
  const stored = await tx.incidentState.findMany();
  const stateOf = new Map<string, StoredState>(stored.map((row) => [row.kind, row]));
  const weekAgo = new Date(now.getTime() - WEEK_MS);

  type Draft = Omit<Incident, 'resolvable' | 'acknowledged'>;
  const drafts: Draft[] = [];

  // --- Mail going to a local test server -----------------------------------
  // A condition: every message since the install was configured has gone
  // nowhere, and every one until SMTP_URL changes will.
  if (options.mailSink) {
    drafts.push({
      kind: 'mail_to_test_server',
      severity: 'critical',
      title: 'Mail goes to a test server',
      detail: `SMTP_URL is ${options.mailSink.server}. Set it to a real mail server.`,
      count: 1,
      lastAt: null,
      href: '/admin/settings?tab=email',
      items: [],
    });
  }

  // --- Backups --------------------------------------------------------------
  // A condition: it clears by itself once a backup, a restore test or an
  // off-site copy succeeds again.
  const backups = options.backups ?? [];
  if (backups.length > 0) {
    drafts.push({
      kind: 'backups_failing',
      severity: 'critical',
      title: 'Backups failing',
      detail: backups.length === 1 ? backups[0]!.detail : `${backups.length} problems with backups.`,
      count: backups.length,
      lastAt: latest(backups.map((problem) => problem.at)),
      href: '/admin/maintenance?tab=backups',
      items: backups.map((problem) => ({
        label: problem.label,
        detail: scrub(problem.detail),
        at: problem.at,
        href: '/admin/maintenance?tab=backups',
      })),
    });
  }

  // --- SIEM export ----------------------------------------------------------
  // A condition: a stream that has failed three times running (about seven
  // minutes, with its backoff) is losing ground, and the SIEM is missing
  // whatever happened meanwhile. It clears on the next delivery.
  const failingStreams = await tx.auditStream.findMany({
    where: { enabled: true, consecutiveFailures: { gte: 3 } },
    orderBy: { lastErrorAt: 'desc' },
    select: { name: true, lastError: true, lastErrorAt: true },
  });
  if (failingStreams.length > 0) {
    drafts.push({
      kind: 'siem_export_failing',
      severity: 'critical',
      title: 'SIEM export failing',
      detail: `${failingStreams.length} ${plural(failingStreams.length, 'stream is', 'streams are')} not delivering the audit log.`,
      count: failingStreams.length,
      lastAt: latest(failingStreams.map((stream) => stream.lastErrorAt)),
      href: '/admin/settings?tab=siem',
      items: failingStreams.slice(0, ITEM_LIMIT).map((stream) => ({
        label: stream.name,
        detail: scrub(stream.lastError),
        at: stream.lastErrorAt,
        href: '/admin/settings?tab=siem',
      })),
    });
  }

  // --- Insecure defaults in the configuration -------------------------------
  // Conditions, like the mail sink: true from startup until the variable
  // changes and the API restarts.
  {
    const insecure = options.insecureDefaults ?? [];
    const passwords = insecure.filter((d) => d.kind === 'database_default_password');
    if (passwords.length > 0) {
      drafts.push({
        kind: 'database_default_password',
        severity: 'critical',
        title: 'Database password is a default',
        detail: passwords[0]!.message,
        count: passwords.length,
        lastAt: null,
        href: '/admin/operations',
        items:
          passwords.length > 1
            ? passwords.map((d) => ({ label: d.variable, detail: d.message, at: null, href: null }))
            : [],
      });
    }
    const http = insecure.find((d) => d.kind === 'public_url_not_https');
    if (http) {
      drafts.push({
        kind: 'public_url_not_https',
        severity: 'critical',
        title: 'Site is not served over HTTPS',
        detail: http.message,
        count: 1,
        lastAt: null,
        href: '/admin/operations',
        items: [],
      });
    }
  }

  // --- Webhooks that gave up -------------------------------------------
  {
    const after = since(null, stateOf.get('webhook_undelivered'));
    const where = {
      deliveredAt: null,
      attempts: { gte: WEBHOOK_GIVEN_UP },
      ...(after ? { createdAt: { gt: after } } : {}),
    };
    const n = await tx.webhookDelivery.count({ where });
    if (n > 0) {
      const rows = await tx.webhookDelivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: ITEM_LIMIT,
        select: { createdAt: true, event: true, lastStatus: true, lastError: true, endpoint: { select: { name: true } } },
      });
      drafts.push({
        kind: 'webhook_undelivered',
        // Critical: an integration that has stopped receiving is one whose owner
        // believes it is still receiving. Nothing else tells them otherwise.
        severity: 'critical',
        title: `${n} ${plural(n, 'webhook', 'webhooks')} not delivered`,
        detail: rows[0]
          ? `Latest: "${rows[0].endpoint.name}" gave up after ${WEBHOOK_GIVEN_UP} attempts. No more retries.`
          : `Gave up after ${WEBHOOK_GIVEN_UP} attempts. No more retries.`,
        count: n,
        lastAt: rows[0]?.createdAt ?? null,
        href: '/admin/settings?tab=webhooks',
        items: rows.map((row) => ({
          label: `${row.endpoint.name} · ${row.event}`,
          detail: [row.lastStatus === null ? null : `HTTP ${row.lastStatus}`, scrub(row.lastError)]
            .filter(Boolean)
            .join(' — ') || null,
          at: row.createdAt,
          href: '/admin/settings?tab=webhooks',
        })),
      });
    }
  }

  // --- Mail that gave up -------------------------------------------------
  {
    const after = since(null, stateOf.get('notification_undelivered'));
    const where = {
      sentAt: null,
      attempts: { gte: OUTBOX_GIVEN_UP },
      ...(after ? { createdAt: { gt: after } } : {}),
    };
    const n = await tx.notificationOutbox.count({ where });
    if (n > 0) {
      // The template, never the recipient: an address is personal data and
      // the template says what kind of message went missing.
      const rows = await tx.notificationOutbox.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: ITEM_LIMIT,
        select: { createdAt: true, template: true, lastError: true },
      });
      drafts.push({
        kind: 'notification_undelivered',
        severity: 'critical',
        title: `${n} ${plural(n, 'email', 'emails')} not delivered`,
        detail: `Gave up after ${OUTBOX_GIVEN_UP} attempts. Check the mail settings.`,
        count: n,
        lastAt: rows[0]?.createdAt ?? null,
        href: '/admin/operations',
        items: rows.map((row) => ({
          label: row.template,
          detail: scrub(row.lastError),
          at: row.createdAt,
          href: null,
        })),
      });
    }
  }

  // --- Targets ------------------------------------------------------------
  const targets = await tx.targetSystem.findMany({
    select: {
      id: true,
      name: true,
      enabled: true,
      schedule: true,
      lastRunAt: true,
      consecutiveSkippedRuns: true,
      lastSkippedAt: true,
      lastSkipReason: true,
      expiryRunRequestedAt: true,
    },
  });
  const targetName = new Map(targets.map((t) => [t.id, t.name]));

  const skipped = targets.filter((t) => t.consecutiveSkippedRuns > 0);
  if (skipped.length > 0) {
    drafts.push({
      kind: 'target_runs_skipped',
      severity: 'critical',
      title: `${skipped.length} ${plural(skipped.length, 'target', 'targets')} skipping scheduled runs`,
      detail: `"${skipped[0]!.name}" skipped ${skipped[0]!.consecutiveSkippedRuns} in a row.`,
      count: skipped.length,
      lastAt: latest(skipped.map((t) => t.lastSkippedAt)),
      href: '/admin/targets',
      items: skipped.map((t) => ({
        label: `${t.name} · ${t.consecutiveSkippedRuns} skipped`,
        detail: scrub(t.lastSkipReason),
        at: t.lastSkippedAt,
        href: `/admin/targets/${t.id}`,
      })),
    });
  }

  // --- Expired access not yet removed at a target --------------------------
  // A condition: the five-minute pass ended a grant and the run that removes
  // it has not started, usually because another run is waiting for review.
  // The grace keeps a run that is merely queued off the list.
  const owing = targets.filter(
    (t) =>
      t.expiryRunRequestedAt !== null &&
      now.getTime() - t.expiryRunRequestedAt.getTime() >= EXPIRY_RUN_GRACE_MS,
  );
  if (owing.length > 0) {
    drafts.push({
      kind: 'expiry_removal_waiting',
      severity: 'warning',
      title: 'Expired access not removed',
      detail: `Run to remove expired access on "${owing[0]!.name}" has not started since ${shortDate(owing[0]!.expiryRunRequestedAt!)}. Apply or cancel the run waiting for review.`,
      count: owing.length,
      lastAt: latest(owing.map((t) => t.expiryRunRequestedAt)),
      href: '/admin/targets',
      items: owing.map((t) => ({
        label: t.name,
        detail: scrub(t.lastSkipReason),
        at: t.expiryRunRequestedAt,
        href: `/admin/targets/${t.id}`,
      })),
    });
  }

  // --- A mass expiry held for a person ------------------------------------
  const tenantId = await currentTenant(tx);
  const automate = await tx.automateSettings.findUnique({
    where: { tenantId },
    select: { grantExpiryHeldAt: true, grantExpiryHeldCount: true },
  });
  if (automate?.grantExpiryHeldAt != null) {
    const held = automate.grantExpiryHeldCount ?? 0;
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    drafts.push({
      kind: 'grant_expiry_held',
      severity: 'critical',
      title: 'Grant expiry held',
      detail: `${held} ${plural(held, 'grant', 'grants')} in ${tenant?.name ?? 'this tenant'} are past their end and still in force. Check them, then End held grants on Requests → Expiry sweeps.`,
      count: held,
      lastAt: automate.grantExpiryHeldAt,
      href: '/admin/requests?tab=sweeps',
      items: [],
    });
  }

  const stale = targets.filter(
    (t) =>
      t.enabled &&
      t.schedule !== null &&
      t.consecutiveSkippedRuns === 0 &&
      (t.lastRunAt === null || now.getTime() - t.lastRunAt.getTime() > STALE_RUN_MS),
  );
  if (stale.length > 0) {
    // `lastRunAt` moves only when a preview FINISHES. A rotated bind
    // credential starts a run every night and finishes none, so the latest
    // run's own error is the one worth showing.
    const items: IncidentItem[] = [];
    for (const t of stale) {
      const run = await tx.provisionRun.findFirst({
        where: { targetSystemId: t.id },
        orderBy: { startedAt: 'desc' },
        select: { id: true, startedAt: true, error: true, blockedReason: true },
      });
      items.push({
        label: t.name,
        detail: scrub(run?.error ?? run?.blockedReason ?? null),
        at: run?.startedAt ?? t.lastRunAt,
        href: run ? `/admin/targets/${t.id}/runs/${run.id}` : `/admin/targets/${t.id}`,
      });
    }
    drafts.push({
      kind: 'target_never_completed',
      severity: 'critical',
      title: `${stale.length} ${plural(stale.length, 'target', 'targets')} with no finished run in 2 days`,
      detail: 'Scheduled runs start but do not finish.',
      count: stale.length,
      lastAt: latest(stale.map((t) => t.lastRunAt)),
      href: '/admin/targets',
      items,
    });
  }

  // --- Targets whose runs keep ending partially applied --------------------
  //
  // A run with failed actions ends `partially_applied`, not `failed`, so
  // `provision_run_failed` never sees it; a target can end every run that way
  // for a week and nothing else here says so. Counted since the target's last
  // run that ended `applied`, so the first clean run clears it. A run that is
  // partial only because actions are held for confirmation is not counted:
  // that is on the attention summary, waiting for somebody's approval.
  {
    const partial: { target: { id: string; name: string }; count: number; since: Date; item: IncidentItem }[] = [];
    for (const t of targets.filter((t) => t.enabled)) {
      const clean = await tx.provisionRun.findFirst({
        where: { targetSystemId: t.id, status: 'applied' },
        orderBy: { startedAt: 'desc' },
        select: { startedAt: true },
      });
      const where = {
        targetSystemId: t.id,
        status: 'partially_applied',
        actions: { some: { status: { in: FAILED_ACTION_STATUSES } } },
        ...(clean ? { startedAt: { gt: clean.startedAt } } : {}),
      };
      const n = await tx.provisionRun.count({ where });
      if (n < PARTIAL_RUN_STREAK) continue;
      const [run, onset] = await Promise.all([
        tx.provisionRun.findFirst({
          where,
          orderBy: { startedAt: 'desc' },
          select: {
            id: true,
            startedAt: true,
            finishedAt: true,
            actions: {
              where: { status: { in: FAILED_ACTION_STATUSES } },
              orderBy: { sequence: 'asc' },
              take: 1,
              select: { message: true },
            },
            _count: { select: { actions: { where: { status: { in: FAILED_ACTION_STATUSES } } } } },
          },
        }),
        // The run that made it a streak. The acknowledgement is measured
        // against this, not the newest run: an hourly target would otherwise
        // undo it every hour while nothing new had gone wrong.
        tx.provisionRun.findFirst({
          where,
          orderBy: { startedAt: 'asc' },
          skip: PARTIAL_RUN_STREAK - 1,
          select: { finishedAt: true, startedAt: true },
        }),
      ]);
      if (!run || !onset) continue;
      const failedActions = run._count.actions;
      partial.push({
        target: t,
        count: n,
        since: onset.finishedAt ?? onset.startedAt,
        item: {
          label: `${t.name} · ${n} partially applied`,
          detail: [
            `${failedActions} ${plural(failedActions, 'action', 'actions')} failed in the latest run`,
            scrub(run.actions[0]?.message),
          ]
            .filter(Boolean)
            .join(' — '),
          at: run.finishedAt ?? run.startedAt,
          href: `/admin/targets/${t.id}/runs/${run.id}`,
        },
      });
    }
    if (partial.length > 0) {
      partial.sort((a, b) => b.item.at!.getTime() - a.item.at!.getTime());
      const first = partial[0]!;
      const n = partial.length;
      drafts.push({
        kind: 'target_runs_partially_applied',
        // Something applied, as with a failed run, which is also a warning.
        severity: 'warning',
        title: `${n} ${plural(n, 'target', 'targets')} with partially applied runs`,
        detail: `Target "${first.target.name}": last ${first.count} runs partially applied. Open the latest run to see the failed actions.`,
        count: n,
        lastAt: latest(partial.map((p) => p.since)),
        href: n === 1 ? `/admin/targets/${first.target.id}/runs` : '/admin/targets',
        items: partial.slice(0, ITEM_LIMIT).map((p) => p.item),
      });
    }
  }

  // --- Runs that failed outright -----------------------------------------
  {
    const after = since(weekAgo, stateOf.get('provision_run_failed'))!;
    const where = { status: 'failed', startedAt: { gt: after } };
    const n = await tx.provisionRun.count({ where });
    if (n > 0) {
      const rows = await tx.provisionRun.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        take: ITEM_LIMIT,
        select: { id: true, targetSystemId: true, startedAt: true, error: true },
      });
      drafts.push({
        kind: 'provision_run_failed',
        severity: 'warning',
        title: `${n} provisioning ${plural(n, 'run', 'runs')} failed this week`,
        detail: 'No changes were made.',
        count: n,
        lastAt: rows[0]?.startedAt ?? null,
        href: rows[0] ? `/admin/targets/${rows[0].targetSystemId}/runs` : '/admin/targets',
        items: rows.map((row) => ({
          label: targetName.get(row.targetSystemId) ?? 'Target system',
          detail: scrub(row.error),
          at: row.startedAt,
          href: `/admin/targets/${row.targetSystemId}/runs/${row.id}`,
        })),
      });
    }
  }

  {
    const after = since(weekAgo, stateOf.get('sync_run_failed'))!;
    const where = { status: 'failed', startedAt: { gt: after } };
    const n = await tx.syncRun.count({ where });
    if (n > 0) {
      const rows = await tx.syncRun.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        take: ITEM_LIMIT,
        select: { id: true, startedAt: true, error: true, source: { select: { name: true } } },
      });
      drafts.push({
        kind: 'sync_run_failed',
        severity: 'warning',
        title: `${n} directory ${plural(n, 'sync', 'syncs')} failed this week`,
        // Upstream of everything: a stale person register is what the guards
        // refuse a run over.
        detail: `Latest failure: "${rows[0]?.source.name ?? 'unknown source'}". Person data was not updated.`,
        count: n,
        lastAt: rows[0]?.startedAt ?? null,
        href: '/admin/sources?tab=runs',
        items: rows.map((row) => ({
          label: row.source.name,
          detail: scrub(row.error),
          at: row.startedAt,
          href: `/admin/sync-runs/${row.id}`,
        })),
      });
    }
  }

  // --- Delegated tasks erroring ------------------------------------------
  //
  // `failure` only. A `refused` run is the escalation guard working, and
  // listing it as an incident would train people to ignore the one signal
  // that means somebody tried to reach further than they should.
  {
    const after = since(weekAgo, stateOf.get('task_failing'))!;
    const where = { outcome: 'failure', createdAt: { gt: after } };
    const n = await tx.delegatedTaskRun.count({ where });
    if (n > 0) {
      const rows = await tx.delegatedTaskRun.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: ITEM_LIMIT,
        select: { createdAt: true, message: true, task: { select: { name: true } } },
      });
      drafts.push({
        kind: 'task_failing',
        severity: 'warning',
        title: `${n} delegated ${plural(n, 'task', 'tasks')} failed this week`,
        detail: `Latest failure: "${rows[0]?.task.name ?? 'unknown task'}". Those requests were not carried out.`,
        count: n,
        lastAt: rows[0]?.createdAt ?? null,
        href: '/admin/requests?tab=tasks',
        items: rows.map((row) => ({
          label: row.task.name,
          detail: scrub(row.message),
          at: row.createdAt,
          href: '/admin/requests?tab=tasks',
        })),
      });
    }
  }

  // --- Credentials past their expiry -------------------------------------
  // An expired credential is not a warning about later: whatever depends on it
  // fails at its next use.
  {
    const rows = await tx.credentialRecord.findMany({
      where: { effectiveExpiresAt: { lte: now } },
      orderBy: { effectiveExpiresAt: 'desc' },
      select: { credentialKey: true, kind: true, effectiveExpiresAt: true, discoveryMessage: true },
    });
    if (rows.length > 0) {
      const n = rows.length;
      drafts.push({
        kind: 'credential_expired',
        severity: 'critical',
        title: `${n} ${plural(n, 'credential', 'credentials')} expired`,
        detail: `"${rows[0]!.credentialKey}" expired on ${shortDate(rows[0]!.effectiveExpiresAt!)}.`,
        count: n,
        lastAt: rows[0]?.effectiveExpiresAt ?? null,
        href: '/admin/settings?tab=credentials',
        items: rows.slice(0, ITEM_LIMIT).map((row) => ({
          label: `${row.credentialKey} · ${row.kind}`,
          detail: scrub(row.discoveryMessage),
          at: row.effectiveExpiresAt,
          href: '/admin/settings?tab=credentials',
        })),
      });
    }
  }

  // --- Report schedules that stopped delivering ----------------------------
  // A condition: a recipient deactivated or without the permission, or an
  // owner who can no longer run the schedule. It clears when somebody saves
  // the schedule again, which checks everybody on it.
  {
    const stopped = await stoppedReportSchedules(tx);
    if (stopped.length > 0) {
      const first = stopped[0]!;
      const reasonText: Record<string, string> = {
        inactive: 'account deactivated',
        forbidden: 'no permission to export the report',
        owner_inactive: 'owner deactivated',
        owner_forbidden: 'owner has no permission to export the report',
      };
      const describe = (s: (typeof stopped)[number]) =>
        s.suspendedReason !== null
          ? `Suspended: ${reasonText[s.suspendedReason] ?? s.suspendedReason}`
          : s.stopped.map((r) => `${r.login}: ${reasonText[r.reason] ?? r.reason}`).join(', ');
      const n = stopped.length;
      drafts.push({
        kind: 'report_delivery_stopped',
        severity: 'warning',
        title: `${n} report ${plural(n, 'schedule', 'schedules')} stopped delivering`,
        detail: `Schedule "${first.name}": ${describe(first)}. Edit the schedule and save it.`,
        count: n,
        lastAt: latest(stopped.map((s) => s.at)),
        href: '/admin/reports?tab=schedules',
        items: stopped.slice(0, ITEM_LIMIT).map((s) => ({
          label: s.name,
          detail: describe(s),
          at: s.at,
          href: '/admin/reports?tab=schedules',
        })),
      });
    }
  }

  const incidents = drafts.map((draft) => withState(draft, stateOf.get(draft.kind)));

  // Critical first, then most recent. Somebody opening this page is asking
  // "what is worst", and within that "what just happened".
  const rank = (s: IncidentSeverity) => (s === 'critical' ? 0 : 1);
  return incidents.sort(
    (a, b) => rank(a.severity) - rank(b.severity) || (b.lastAt?.getTime() ?? 0) - (a.lastAt?.getTime() ?? 0),
  );
}

/**
 * Attaches what somebody said about the incident, if it still applies.
 *
 * An acknowledgement stands only while nothing newer has happened: an
 * incident whose `lastAt` is after the acknowledgement is a new failure, and
 * reads as unacknowledged again.
 */
export function withState(
  draft: Omit<Incident, 'resolvable' | 'acknowledged'>,
  state: StoredState | undefined,
): Incident {
  const resolvable = (RESOLVABLE_INCIDENTS as readonly string[]).includes(draft.kind);
  const ack = state?.acknowledgedAt ?? null;
  const current = ack !== null && (draft.lastAt === null || draft.lastAt <= ack);
  return {
    ...draft,
    resolvable,
    acknowledged: current
      ? { at: ack!, byUserId: state?.acknowledgedById ?? null, note: state?.acknowledgeNote ?? null }
      : null,
  };
}

/** Marks an incident kind as being handled. */
export async function acknowledgeIncident(
  tx: TenantClient,
  tenantId: string,
  kind: IncidentKind,
  userId: string,
  note: string | null,
  now: Date,
): Promise<void> {
  await tx.incidentState.upsert({
    where: { tenantId_kind: { tenantId, kind } },
    create: { tenantId, kind, acknowledgedAt: now, acknowledgedById: userId, acknowledgeNote: note },
    update: { acknowledgedAt: now, acknowledgedById: userId, acknowledgeNote: note },
  });
}

/**
 * Resolves an event incident: what happened up to now is dealt with, and only
 * newer events count from here. Clears the acknowledgement with it -- a
 * resolved incident that comes back is a new one.
 */
export async function resolveIncident(
  tx: TenantClient,
  tenantId: string,
  kind: IncidentKind,
  userId: string,
  note: string | null,
  now: Date,
): Promise<void> {
  await tx.incidentState.upsert({
    where: { tenantId_kind: { tenantId, kind } },
    create: { tenantId, kind, resolvedAt: now, resolvedById: userId, resolveNote: note },
    update: {
      resolvedAt: now,
      resolvedById: userId,
      resolveNote: note,
      acknowledgedAt: null,
      acknowledgedById: null,
      acknowledgeNote: null,
    },
  });
}
