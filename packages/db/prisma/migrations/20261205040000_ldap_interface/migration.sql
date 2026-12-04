-- A read-only LDAP interface: LDAP applications' directory settings, app
-- passwords, and the per-application primary-password switch on the sign-in
-- policy. FORCE RLS like every tenant table.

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
    "hash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID,

    CONSTRAINT "AppPassword_pkey" PRIMARY KEY ("id")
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

-- Bounded text, like the other tables a person types into.
ALTER TABLE "LdapConfig" ADD CONSTRAINT "LdapConfig_baseDn_length" CHECK (length("baseDn") <= 512);
ALTER TABLE "AppPassword" ADD CONSTRAINT "AppPassword_name_length" CHECK (length("name") BETWEEN 1 AND 100);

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
