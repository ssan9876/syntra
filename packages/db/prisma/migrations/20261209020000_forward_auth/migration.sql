-- Proxy (forward-auth) applications: the settings a reverse proxy's
-- auth-request check reads. FORCE RLS like every tenant table.

-- CreateTable
CREATE TABLE "ProxyConfig" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "externalUrl" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "userHeader" TEXT NOT NULL DEFAULT 'Remote-User',
    "emailHeader" TEXT NOT NULL DEFAULT 'Remote-Email',
    "nameHeader" TEXT NOT NULL DEFAULT 'Remote-Name',
    "groupsHeader" TEXT NOT NULL DEFAULT 'Remote-Groups',
    "sessionMinutes" INTEGER NOT NULL DEFAULT 60,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProxyConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProxyConfig_applicationId_key" ON "ProxyConfig"("applicationId");

-- CreateIndex
CREATE INDEX "ProxyConfig_tenantId_idx" ON "ProxyConfig"("tenantId");

-- AddForeignKey
ALTER TABLE "ProxyConfig" ADD CONSTRAINT "ProxyConfig_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProxyConfig" ADD CONSTRAINT "ProxyConfig_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounded, like the other tables a person types into.
ALTER TABLE "ProxyConfig" ADD CONSTRAINT "ProxyConfig_externalUrl_length" CHECK (length("externalUrl") BETWEEN 1 AND 300);
ALTER TABLE "ProxyConfig" ADD CONSTRAINT "ProxyConfig_secretHash_shape" CHECK ("secretHash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "ProxyConfig" ADD CONSTRAINT "ProxyConfig_header_shape" CHECK (
  "userHeader" ~ '^[A-Za-z][A-Za-z0-9-]{0,63}$' AND
  "emailHeader" ~ '^[A-Za-z][A-Za-z0-9-]{0,63}$' AND
  "nameHeader" ~ '^[A-Za-z][A-Za-z0-9-]{0,63}$' AND
  "groupsHeader" ~ '^[A-Za-z][A-Za-z0-9-]{0,63}$'
);
ALTER TABLE "ProxyConfig" ADD CONSTRAINT "ProxyConfig_sessionMinutes_range" CHECK ("sessionMinutes" BETWEEN 5 AND 1440);

ALTER TABLE "ProxyConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProxyConfig" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ProxyConfig"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
