-- A read-only LDAP interface: LDAP applications' directory settings, app
-- passwords, the LDAP bind throttle, and the per-application primary-password
-- switch on the sign-in policy. FORCE RLS like every tenant table.

-- AlterTable
ALTER TABLE "AuthPolicy" ADD COLUMN     "ldapPrimaryPasswordAppIds" UUID[] DEFAULT ARRAY[]::UUID[];

-- CreateTable
CREATE TABLE "LdapConfig" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "baseDn" TEXT NOT NULL,
    "baseDnNormalized" TEXT NOT NULL,
    "attributeMapping" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LdapConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppPassword" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "publicId" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID,

    CONSTRAINT "AppPassword_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LdapBindThrottle" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "windowStartAt" TIMESTAMP(3) NOT NULL,
    "blockedUntil" TIMESTAMP(3),
    "level" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LdapBindThrottle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LdapConfig_applicationId_key" ON "LdapConfig"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "LdapConfig_baseDnNormalized_key" ON "LdapConfig"("baseDnNormalized");

-- CreateIndex
CREATE INDEX "LdapConfig_tenantId_idx" ON "LdapConfig"("tenantId");

-- CreateIndex
CREATE INDEX "AppPassword_tenantId_idx" ON "AppPassword"("tenantId");

-- CreateIndex
CREATE INDEX "AppPassword_userId_applicationId_idx" ON "AppPassword"("userId", "applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "AppPassword_tenantId_publicId_key" ON "AppPassword"("tenantId", "publicId");

-- CreateIndex
CREATE INDEX "LdapBindThrottle_tenantId_idx" ON "LdapBindThrottle"("tenantId");

-- CreateIndex
CREATE INDEX "LdapBindThrottle_updatedAt_idx" ON "LdapBindThrottle"("updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "LdapBindThrottle_tenantId_key_key" ON "LdapBindThrottle"("tenantId", "key");

-- AddForeignKey
ALTER TABLE "LdapConfig" ADD CONSTRAINT "LdapConfig_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LdapConfig" ADD CONSTRAINT "LdapConfig_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppPassword" ADD CONSTRAINT "AppPassword_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppPassword" ADD CONSTRAINT "AppPassword_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppPassword" ADD CONSTRAINT "AppPassword_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LdapBindThrottle" ADD CONSTRAINT "LdapBindThrottle_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounded text, like the other tables a person types into.
ALTER TABLE "LdapConfig" ADD CONSTRAINT "LdapConfig_baseDn_length" CHECK (length("baseDn") <= 512);
ALTER TABLE "AppPassword" ADD CONSTRAINT "AppPassword_name_length" CHECK (length("name") BETWEEN 1 AND 100);
ALTER TABLE "AppPassword" ADD CONSTRAINT "AppPassword_publicId_shape" CHECK ("publicId" ~ '^[a-z0-9]{8}$');

ALTER TABLE "LdapConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LdapConfig" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LdapConfig"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "AppPassword" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AppPassword" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AppPassword"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "LdapBindThrottle" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LdapBindThrottle" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LdapBindThrottle"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
