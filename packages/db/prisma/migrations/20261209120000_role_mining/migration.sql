-- Role mining: suggesting business rules from the access people already hold.
-- Settings, analysis runs, their suggestions, and dismissals. FORCE RLS like
-- every tenant table.

-- CreateTable
CREATE TABLE "RoleMiningSettings" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "minGroupSize" INTEGER NOT NULL DEFAULT 10,
    "minConfidencePercent" INTEGER NOT NULL DEFAULT 80,
    "minSupport" INTEGER NOT NULL DEFAULT 5,
    "includePairs" BOOLEAN NOT NULL DEFAULT true,
    "runAfterSnapshot" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RoleMiningSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleMiningRun" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "snapshotId" UUID,
    "snapshotAsOf" TIMESTAMP(3),
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "requestedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "thresholds" JSONB NOT NULL DEFAULT '{}',
    "populationCount" INTEGER NOT NULL DEFAULT 0,
    "suggestionCount" INTEGER NOT NULL DEFAULT 0,
    "suppressedCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "RoleMiningRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleMiningSuggestion" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "rank" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "systemId" TEXT NOT NULL,
    "systemName" TEXT NOT NULL,
    "conditionKey" TEXT NOT NULL,
    "condition" JSONB NOT NULL,
    "matchCount" INTEGER NOT NULL,
    "resources" JSONB NOT NULL,
    "gainCount" INTEGER NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "sodConflicts" JSONB NOT NULL DEFAULT '[]',
    "privileged" BOOLEAN NOT NULL DEFAULT false,
    "blockedReason" TEXT,

    CONSTRAINT "RoleMiningSuggestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleMiningDismissal" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "systemId" TEXT NOT NULL,
    "conditionKey" TEXT NOT NULL,
    "condition" JSONB NOT NULL,
    "resourceKind" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "resourceName" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "dismissedByUserId" UUID,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RoleMiningDismissal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RoleMiningSettings_tenantId_key" ON "RoleMiningSettings"("tenantId");

-- CreateIndex
CREATE INDEX "RoleMiningRun_tenantId_idx" ON "RoleMiningRun"("tenantId");

-- CreateIndex
CREATE INDEX "RoleMiningRun_tenantId_createdAt_idx" ON "RoleMiningRun"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "RoleMiningSuggestion_tenantId_idx" ON "RoleMiningSuggestion"("tenantId");

-- CreateIndex
CREATE INDEX "RoleMiningSuggestion_runId_rank_idx" ON "RoleMiningSuggestion"("runId", "rank");

-- CreateIndex
CREATE INDEX "RoleMiningDismissal_tenantId_idx" ON "RoleMiningDismissal"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "RoleMiningDismissal_tenantId_key_key" ON "RoleMiningDismissal"("tenantId", "key");

-- AddForeignKey
ALTER TABLE "RoleMiningSettings" ADD CONSTRAINT "RoleMiningSettings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleMiningRun" ADD CONSTRAINT "RoleMiningRun_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleMiningSuggestion" ADD CONSTRAINT "RoleMiningSuggestion_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleMiningSuggestion" ADD CONSTRAINT "RoleMiningSuggestion_runId_fkey" FOREIGN KEY ("runId") REFERENCES "RoleMiningRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleMiningDismissal" ADD CONSTRAINT "RoleMiningDismissal_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The closed vocabularies and the ranges the settings screen offers.
ALTER TABLE "RoleMiningSettings" ADD CONSTRAINT "RoleMiningSettings_ranges" CHECK (
  "minGroupSize" BETWEEN 3 AND 10000
  AND "minConfidencePercent" BETWEEN 50 AND 100
  AND "minSupport" BETWEEN 1 AND 10000
);
ALTER TABLE "RoleMiningRun" ADD CONSTRAINT "RoleMiningRun_trigger_check" CHECK ("trigger" IN ('manual', 'snapshot'));
ALTER TABLE "RoleMiningRun" ADD CONSTRAINT "RoleMiningRun_status_check" CHECK ("status" IN ('queued', 'running', 'complete', 'failed'));
ALTER TABLE "RoleMiningSuggestion" ADD CONSTRAINT "RoleMiningSuggestion_kind_check" CHECK ("kind" IN ('businessRule', 'groupRule', 'appAssignment'));
ALTER TABLE "RoleMiningSuggestion" ADD CONSTRAINT "RoleMiningSuggestion_blockedReason_check" CHECK ("blockedReason" IS NULL OR "blockedReason" IN ('sod_conflict', 'privileged'));
ALTER TABLE "RoleMiningDismissal" ADD CONSTRAINT "RoleMiningDismissal_reason_length" CHECK (length("reason") BETWEEN 1 AND 500);

ALTER TABLE "RoleMiningSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RoleMiningSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RoleMiningSettings"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "RoleMiningRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RoleMiningRun" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RoleMiningRun"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "RoleMiningSuggestion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RoleMiningSuggestion" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RoleMiningSuggestion"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "RoleMiningDismissal" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RoleMiningDismissal" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RoleMiningDismissal"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
