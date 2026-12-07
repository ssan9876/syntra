-- A RADIUS listener: RADIUS applications' settings and their clients (NAS),
-- each with its own shared secret sealed in the vault. FORCE RLS like every
-- tenant table.

-- CreateTable
CREATE TABLE "RadiusConfig" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "primaryPasswordAllowed" BOOLEAN NOT NULL DEFAULT false,
    "totpRequired" BOOLEAN NOT NULL DEFAULT false,
    "replyAttributes" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RadiusConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RadiusClient" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "secretName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID,
    "secretSetAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RadiusClient_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RadiusConfig_applicationId_key" ON "RadiusConfig"("applicationId");

-- CreateIndex
CREATE INDEX "RadiusConfig_tenantId_idx" ON "RadiusConfig"("tenantId");

-- CreateIndex
CREATE INDEX "RadiusClient_tenantId_idx" ON "RadiusClient"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "RadiusClient_applicationId_name_key" ON "RadiusClient"("applicationId", "name");

-- AddForeignKey
ALTER TABLE "RadiusConfig" ADD CONSTRAINT "RadiusConfig_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RadiusConfig" ADD CONSTRAINT "RadiusConfig_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RadiusClient" ADD CONSTRAINT "RadiusClient_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RadiusClient" ADD CONSTRAINT "RadiusClient_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounded text, like the other tables a person types into.
ALTER TABLE "RadiusClient" ADD CONSTRAINT "RadiusClient_name_length" CHECK (length("name") BETWEEN 1 AND 100);
ALTER TABLE "RadiusClient" ADD CONSTRAINT "RadiusClient_address_length" CHECK (length("address") BETWEEN 4 AND 64);
ALTER TABLE "RadiusConfig" ADD CONSTRAINT "RadiusConfig_replyAttributes_array" CHECK (jsonb_typeof("replyAttributes") = 'array');

ALTER TABLE "RadiusConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RadiusConfig" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RadiusConfig"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "RadiusClient" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RadiusClient" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RadiusClient"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
