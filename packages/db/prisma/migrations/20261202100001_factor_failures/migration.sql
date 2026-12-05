-- Second factors were counted by nothing but the rate limits: a wrong code was
-- audited and the attempt stayed live for another guess.
--
-- `AuthAttempt.factorTries` is claimed before each verification, so one
-- attempt verifies at most five factors, even when they arrive at once.
-- `FactorLockout` counts consecutive wrong factors per user. A correct
-- password does not clear it; a correct factor or an administrator does.
ALTER TABLE "AuthAttempt" ADD COLUMN "factorTries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "AuthAttempt" ADD CONSTRAINT auth_attempt_factor_tries CHECK ("factorTries" >= 0);

CREATE TABLE "FactorLockout" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "lastFailedAt" TIMESTAMP(3) NOT NULL,
    "lockedUntil" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FactorLockout_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FactorLockout_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FactorLockout_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT factor_lockout_failed_count CHECK ("failedCount" >= 0)
);

CREATE UNIQUE INDEX "FactorLockout_userId_key" ON "FactorLockout"("userId");
CREATE INDEX "FactorLockout_tenantId_idx" ON "FactorLockout"("tenantId");

ALTER TABLE "FactorLockout" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FactorLockout" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "FactorLockout"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
