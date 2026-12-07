-- Dormant accounts: last-use tracking (when each account last signed in, and
-- when it last opened each application it is assigned), the per-tenant
-- dormancy policy (off by default), last use on access-review items, and the
-- two dormancy finding kinds.
--
-- No backfill here. Reading the whole audit log inside a migration would
-- hold up the upgrade on a large tenant; the dormancy job reads it in bounded
-- pages instead (`lastUseBackfillSequence`). FORCE RLS like every tenant table.

-- AlterTable
ALTER TABLE "GovernSettings"
  ADD COLUMN "dormancyEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "dormantAfterDays" INTEGER NOT NULL DEFAULT 90,
  ADD COLUMN "unusedAssignmentAfterDays" INTEGER DEFAULT 90,
  ADD COLUMN "dormancyNewAccountDays" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN "dormancyExcludeServiceAccounts" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "dormancyExcludeBreakGlass" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "dormancyExcludedGroupIds" UUID[] DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "lastUseTrackedSince" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "lastUseBackfillSequence" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastUseBackfillDoneAt" TIMESTAMP(3);

ALTER TABLE "GovernSettings" ADD CONSTRAINT govern_settings_dormancy_days CHECK (
  "dormantAfterDays" BETWEEN 1 AND 3650
  AND ("unusedAssignmentAfterDays" IS NULL OR "unusedAssignmentAfterDays" BETWEEN 1 AND 3650)
  AND "dormancyNewAccountDays" BETWEEN 0 AND 3650);

-- AlterTable
ALTER TABLE "CampaignItem"
  ADD COLUMN "lastUseStatus" TEXT,
  ADD COLUMN "lastUsedAt" TIMESTAMP(3);

ALTER TABLE "CampaignItem" ADD CONSTRAINT campaign_item_last_use CHECK (
  ("lastUseStatus" IS NULL AND "lastUsedAt" IS NULL)
  OR ("lastUseStatus" IN ('used', 'not_since') AND "lastUsedAt" IS NOT NULL)
  OR ("lastUseStatus" = 'unknown' AND "lastUsedAt" IS NULL));

-- CreateTable
CREATE TABLE "UserLastSignIn" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "lastSignInAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserLastSignIn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationUsage" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "assignedSeenAt" TIMESTAMP(3) NOT NULL,
    "lastLaunchedAt" TIMESTAMP(3),

    CONSTRAINT "ApplicationUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UserLastSignIn_userId_key" ON "UserLastSignIn"("userId");

-- CreateIndex
CREATE INDEX "UserLastSignIn_tenantId_idx" ON "UserLastSignIn"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicationUsage_tenantId_userId_applicationId_key" ON "ApplicationUsage"("tenantId", "userId", "applicationId");

-- CreateIndex
CREATE INDEX "ApplicationUsage_tenantId_idx" ON "ApplicationUsage"("tenantId");

-- CreateIndex
CREATE INDEX "ApplicationUsage_applicationId_idx" ON "ApplicationUsage"("applicationId");

-- AddForeignKey
ALTER TABLE "UserLastSignIn" ADD CONSTRAINT "UserLastSignIn_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserLastSignIn" ADD CONSTRAINT "UserLastSignIn_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationUsage" ADD CONSTRAINT "ApplicationUsage_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationUsage" ADD CONSTRAINT "ApplicationUsage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationUsage" ADD CONSTRAINT "ApplicationUsage_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A dormancy finding is not a snapshot finding in either direction: the
-- dormancy job raises it from last-use data and closes it the same way, when
-- the account signs in or opens the application again. Exempt by name, like
-- `audit_chain_broken`; every other kind still names its snapshot.
ALTER TABLE "GovernFinding" DROP CONSTRAINT govern_finding_resolved_names_snapshot;
ALTER TABLE "GovernFinding" ADD CONSTRAINT govern_finding_resolved_names_snapshot CHECK (
  "status" <> 'resolved'
  OR "resolvedBySnapshotId" IS NOT NULL
  OR "kind" IN ('audit_chain_broken', 'dormant_account', 'unused_assignment'));

ALTER TABLE "UserLastSignIn" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UserLastSignIn" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "UserLastSignIn"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "ApplicationUsage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ApplicationUsage" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ApplicationUsage"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
