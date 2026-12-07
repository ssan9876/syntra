-- Chat: notifications and approvals in Slack and Microsoft Teams. A connection
-- per tenant, off until an administrator turns a provider on; accounts linked
-- by their owner; a chat outbox; and the keys that make an alert or a chat
-- decision happen once. FORCE RLS like every tenant table.

-- AlterTable
ALTER TABLE "NotificationPreference" ADD COLUMN "chat" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ChatConnection" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "slackEnabled" BOOLEAN NOT NULL DEFAULT false,
    "slackTeamId" TEXT,
    "slackAlertsChannel" TEXT,
    "teamsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "alertsSince" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatAccountLink" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "externalUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatAccountLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatLinkCode" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatLinkCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatDelivery" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "userId" UUID,
    "destination" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "vars" JSONB NOT NULL DEFAULT '{}',
    "requestId" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "claimedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatEventKey" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatEventKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ChatConnection_tenantId_key" ON "ChatConnection"("tenantId");

-- CreateIndex
CREATE INDEX "ChatAccountLink_tenantId_idx" ON "ChatAccountLink"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ChatAccountLink_userId_provider_key" ON "ChatAccountLink"("userId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "ChatAccountLink_tenantId_provider_teamId_externalUserId_key" ON "ChatAccountLink"("tenantId", "provider", "teamId", "externalUserId");

-- CreateIndex
CREATE INDEX "ChatLinkCode_tenantId_idx" ON "ChatLinkCode"("tenantId");

-- CreateIndex
CREATE INDEX "ChatLinkCode_userId_idx" ON "ChatLinkCode"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ChatLinkCode_tenantId_codeHash_key" ON "ChatLinkCode"("tenantId", "codeHash");

-- CreateIndex
CREATE INDEX "ChatDelivery_tenantId_idx" ON "ChatDelivery"("tenantId");

-- CreateIndex
CREATE INDEX "ChatDelivery_tenantId_sentAt_nextAttemptAt_idx" ON "ChatDelivery"("tenantId", "sentAt", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "ChatEventKey_tenantId_idx" ON "ChatEventKey"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ChatEventKey_tenantId_kind_key_key" ON "ChatEventKey"("tenantId", "kind", "key");

-- AddForeignKey
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatAccountLink" ADD CONSTRAINT "ChatAccountLink_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatAccountLink" ADD CONSTRAINT "ChatAccountLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatLinkCode" ADD CONSTRAINT "ChatLinkCode_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatLinkCode" ADD CONSTRAINT "ChatLinkCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatDelivery" ADD CONSTRAINT "ChatDelivery_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatEventKey" ADD CONSTRAINT "ChatEventKey_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Closed value sets, and bounded text for the ids a person types.
ALTER TABLE "ChatAccountLink" ADD CONSTRAINT "ChatAccountLink_provider_check" CHECK ("provider" IN ('slack'));
ALTER TABLE "ChatDelivery" ADD CONSTRAINT "ChatDelivery_provider_check" CHECK ("provider" IN ('slack', 'teams'));
ALTER TABLE "ChatDelivery" ADD CONSTRAINT "ChatDelivery_kind_check" CHECK ("kind" IN ('direct', 'channel'));
ALTER TABLE "ChatEventKey" ADD CONSTRAINT "ChatEventKey_kind_check" CHECK ("kind" IN ('alert', 'decision'));
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_slackTeamId_length" CHECK (length("slackTeamId") <= 64);
ALTER TABLE "ChatConnection" ADD CONSTRAINT "ChatConnection_slackAlertsChannel_length" CHECK (length("slackAlertsChannel") <= 64);

ALTER TABLE "ChatConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatConnection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatConnection"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "ChatAccountLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatAccountLink" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatAccountLink"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "ChatLinkCode" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatLinkCode" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatLinkCode"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "ChatDelivery" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatDelivery" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatDelivery"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE "ChatEventKey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatEventKey" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ChatEventKey"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
