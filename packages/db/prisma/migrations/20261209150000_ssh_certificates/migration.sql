-- SSH certificates: an SSH application's certificate settings, and every
-- certificate signed for one. The tenant's SSH user CA is a `SigningKey` of
-- kind 'ssh', its private key sealed in the vault like the other signing
-- keys, so it needs no table of its own. FORCE RLS like every tenant table.

-- CreateTable
CREATE TABLE "SshConfig" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "principalTemplates" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "fixedPrincipals" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxLifetimeMinutes" INTEGER NOT NULL DEFAULT 480,
    "permitPty" BOOLEAN NOT NULL DEFAULT true,
    "permitPortForwarding" BOOLEAN NOT NULL DEFAULT false,
    "permitAgentForwarding" BOOLEAN NOT NULL DEFAULT false,
    "permitX11Forwarding" BOOLEAN NOT NULL DEFAULT false,
    "sourceAddresses" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "requireFreshFactor" BOOLEAN NOT NULL DEFAULT false,
    "serverTokenHash" TEXT,
    "serverTokenCreatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SshConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SshCertificate" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "userId" UUID,
    "login" TEXT NOT NULL,
    "serial" BIGINT NOT NULL,
    "keyId" TEXT NOT NULL,
    "principals" TEXT[],
    "validAfter" TIMESTAMP(3) NOT NULL,
    "validBefore" TIMESTAMP(3) NOT NULL,
    "publicKeyType" TEXT NOT NULL,
    "publicKeyFingerprint" TEXT NOT NULL,
    "caKid" TEXT NOT NULL,
    "extensions" TEXT[],
    "sourceAddresses" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedBy" UUID,
    "revokedReason" TEXT,

    CONSTRAINT "SshCertificate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SshConfig_applicationId_key" ON "SshConfig"("applicationId");

-- CreateIndex
CREATE INDEX "SshConfig_tenantId_idx" ON "SshConfig"("tenantId");

-- CreateIndex
CREATE INDEX "SshCertificate_tenantId_idx" ON "SshCertificate"("tenantId");

-- CreateIndex
CREATE INDEX "SshCertificate_applicationId_validBefore_idx" ON "SshCertificate"("applicationId", "validBefore");

-- CreateIndex
CREATE INDEX "SshCertificate_userId_validBefore_idx" ON "SshCertificate"("userId", "validBefore");

-- CreateIndex
CREATE UNIQUE INDEX "SshCertificate_tenantId_serial_key" ON "SshCertificate"("tenantId", "serial");

-- AddForeignKey
ALTER TABLE "SshConfig" ADD CONSTRAINT "SshConfig_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SshConfig" ADD CONSTRAINT "SshConfig_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SshCertificate" ADD CONSTRAINT "SshCertificate_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SshCertificate" ADD CONSTRAINT "SshCertificate_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SshCertificate" ADD CONSTRAINT "SshCertificate_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Bounded values. 24 hours is the hard cap on a certificate's life.
ALTER TABLE "SshConfig" ADD CONSTRAINT "SshConfig_max_lifetime_range" CHECK ("maxLifetimeMinutes" BETWEEN 5 AND 1440);
ALTER TABLE "SshConfig" ADD CONSTRAINT "SshConfig_list_sizes" CHECK (
  cardinality("principalTemplates") <= 16
  AND cardinality("fixedPrincipals") <= 16
  AND cardinality("sourceAddresses") <= 32
);
ALTER TABLE "SshCertificate" ADD CONSTRAINT "SshCertificate_serial_positive" CHECK ("serial" > 0);
ALTER TABLE "SshCertificate" ADD CONSTRAINT "SshCertificate_validity_order" CHECK ("validBefore" > "validAfter");
ALTER TABLE "SshCertificate" ADD CONSTRAINT "SshCertificate_keyId_length" CHECK (length("keyId") BETWEEN 1 AND 512);

ALTER TABLE "SshConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SshConfig" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SshConfig"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "SshCertificate" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SshCertificate" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SshCertificate"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
