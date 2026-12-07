-- Windows sign-in: Kerberos through SPNEGO (`Authorization: Negotiate`).
-- One settings row per tenant, off by default, and a replay cache for
-- accepted authenticators. FORCE RLS like every tenant table.

-- CreateTable
CREATE TABLE "KerberosConfig" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "realm" TEXT NOT NULL,
    "servicePrincipal" TEXT NOT NULL,
    "directorySourceId" UUID,
    "matchBy" TEXT NOT NULL DEFAULT 'samAccountName',
    "keytabSecretName" TEXT,
    "keytabKeys" JSONB NOT NULL DEFAULT '[]',
    "keytabUploadedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KerberosConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KerberosReplay" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KerberosReplay_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KerberosConfig_tenantId_key" ON "KerberosConfig"("tenantId");

-- CreateIndex
CREATE INDEX "KerberosConfig_directorySourceId_idx" ON "KerberosConfig"("directorySourceId");

-- CreateIndex
CREATE INDEX "KerberosReplay_tenantId_idx" ON "KerberosReplay"("tenantId");

-- CreateIndex
CREATE INDEX "KerberosReplay_expiresAt_idx" ON "KerberosReplay"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "KerberosReplay_tenantId_digest_key" ON "KerberosReplay"("tenantId", "digest");

-- AddForeignKey
ALTER TABLE "KerberosConfig" ADD CONSTRAINT "KerberosConfig_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KerberosConfig" ADD CONSTRAINT "KerberosConfig_directorySourceId_fkey" FOREIGN KEY ("directorySourceId") REFERENCES "DirectorySource"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KerberosReplay" ADD CONSTRAINT "KerberosReplay_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounded text, and the two matching modes the code knows.
ALTER TABLE "KerberosConfig" ADD CONSTRAINT "KerberosConfig_realm_length" CHECK (length("realm") BETWEEN 1 AND 255);
ALTER TABLE "KerberosConfig" ADD CONSTRAINT "KerberosConfig_servicePrincipal_length" CHECK (length("servicePrincipal") BETWEEN 1 AND 255);
ALTER TABLE "KerberosConfig" ADD CONSTRAINT "KerberosConfig_matchBy_known" CHECK ("matchBy" IN ('samAccountName', 'userPrincipalName'));
ALTER TABLE "KerberosReplay" ADD CONSTRAINT "KerberosReplay_digest_shape" CHECK ("digest" ~ '^[0-9a-f]{64}$');

ALTER TABLE "KerberosConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KerberosConfig" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "KerberosConfig"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "KerberosReplay" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KerberosReplay" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "KerberosReplay"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
