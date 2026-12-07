-- Reports: built-in report definitions run from the console and on a schedule.
--
-- 1. `Tenant.timeZone`: the IANA zone report schedules run in.
-- 2. `DataExport`: a `report` kind, the schedule that produced a delivery,
--    and whether the result stopped at the row limit.
-- 3. `ReportSchedule` and `ReportScheduleRecipient`. FORCE RLS like every
--    tenant table.

ALTER TABLE "Tenant" ADD COLUMN "timeZone" TEXT NOT NULL DEFAULT 'UTC';
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_timeZone_length" CHECK (length("timeZone") BETWEEN 1 AND 64);

ALTER TABLE "DataExport" ADD COLUMN "reportScheduleId" UUID;
ALTER TABLE "DataExport" ADD COLUMN "truncated" BOOLEAN NOT NULL DEFAULT false;

-- Every kind that exists, not just this migration's (see
-- 20261104090000_privacy_data_subject_requests).
ALTER TABLE "DataExport" DROP CONSTRAINT "DataExport_kind_known";
ALTER TABLE "DataExport" ADD CONSTRAINT "DataExport_kind_known"
  CHECK ("kind" IN ('audit_log', 'govern_access', 'support_bundle', 'dsar_bundle', 'report'));

CREATE INDEX "DataExport_tenantId_reportScheduleId_idx" ON "DataExport"("tenantId", "reportScheduleId");

-- CreateTable
CREATE TABLE "ReportSchedule" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "report" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "cadence" TEXT NOT NULL,
    "minuteOfDay" INTEGER NOT NULL,
    "weekday" INTEGER,
    "monthDay" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "ownerUserId" UUID NOT NULL,
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "lastRunStatus" TEXT,
    "lastRunError" TEXT,
    "suspendedAt" TIMESTAMP(3),
    "suspendedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReportSchedule_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportSchedule_name_length" CHECK (length("name") BETWEEN 1 AND 100),
    CONSTRAINT "ReportSchedule_cadence_known" CHECK ("cadence" IN ('daily', 'weekly', 'monthly')),
    CONSTRAINT "ReportSchedule_minute_bounded" CHECK ("minuteOfDay" BETWEEN 0 AND 1439),
    CONSTRAINT "ReportSchedule_weekday_bounded" CHECK ("weekday" IS NULL OR "weekday" BETWEEN 1 AND 7),
    CONSTRAINT "ReportSchedule_month_day_bounded" CHECK ("monthDay" IS NULL OR "monthDay" BETWEEN 1 AND 28),
    CONSTRAINT "ReportSchedule_weekly_has_day" CHECK ("cadence" <> 'weekly' OR "weekday" IS NOT NULL),
    CONSTRAINT "ReportSchedule_monthly_has_day" CHECK ("cadence" <> 'monthly' OR "monthDay" IS NOT NULL)
);

-- CreateTable
CREATE TABLE "ReportScheduleRecipient" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "scheduleId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "stoppedReason" TEXT,
    "stoppedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReportScheduleRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReportSchedule_tenantId_idx" ON "ReportSchedule"("tenantId");

-- CreateIndex
CREATE INDEX "ReportSchedule_tenantId_enabled_nextRunAt_idx" ON "ReportSchedule"("tenantId", "enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "ReportScheduleRecipient_tenantId_idx" ON "ReportScheduleRecipient"("tenantId");

-- CreateIndex
CREATE INDEX "ReportScheduleRecipient_tenantId_userId_idx" ON "ReportScheduleRecipient"("tenantId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "ReportScheduleRecipient_scheduleId_userId_key" ON "ReportScheduleRecipient"("scheduleId", "userId");

-- AddForeignKey
ALTER TABLE "ReportSchedule" ADD CONSTRAINT "ReportSchedule_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportScheduleRecipient" ADD CONSTRAINT "ReportScheduleRecipient_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportScheduleRecipient" ADD CONSTRAINT "ReportScheduleRecipient_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "ReportSchedule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ReportSchedule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReportSchedule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ReportSchedule"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "ReportScheduleRecipient" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReportScheduleRecipient" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ReportScheduleRecipient"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
