import { LONG_RUNNING_QUEUE, type Scheduler } from '../jobs/scheduler.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { runDueReportSchedules } from './schedule-service.js';

/**
 * The report schedule pass: every five minutes per tenant, it runs the
 * schedules that are due. A pg-boss queue like every other scheduled work,
 * so a pass that keeps failing or waiting shows on the job health page.
 */
export const REPORT_SCHEDULE_JOB = 'reports.schedules';

export interface ReportScheduleJobPayload {
  tenantId: string;
}

export function reportScheduleKey(tenantId: string): string {
  return `reports/schedules/${tenantId}`;
}

export function registerReportJobs(
  scheduler: Scheduler,
  provider: MasterKeyProvider,
  options: { publicUrl: string },
): void {
  // Grouped by tenant (the default): one pass per tenant at a time. Long
  // running, because a pass generates each recipient's result in turn.
  scheduler.register<ReportScheduleJobPayload>(
    REPORT_SCHEDULE_JOB,
    async ({ tenantId }) => {
      await runDueReportSchedules(tenantId, { provider, publicUrl: options.publicUrl });
    },
    {
      expireInSeconds: 2 * 60 * 60,
      heartbeatSeconds: LONG_RUNNING_QUEUE.heartbeatSeconds,
    },
  );
}

export async function scheduleReportPass(scheduler: Scheduler, tenantId: string): Promise<void> {
  await scheduler.schedule(REPORT_SCHEDULE_JOB, '*/5 * * * *', { tenantId }, reportScheduleKey(tenantId));
}
