-- SAML single logout that reaches the other service providers.
--
-- A SAML logout used to end the session at Syntra and answer the service
-- provider that asked. Every other SAML application the person had signed
-- into kept its own session. This adds the two ways of telling them:
-- back-channel (SOAP, from the delivery queue, retried) and front-channel
-- (the browser carries a signed LogoutRequest, one application at a time).

-- Per application. `sloSoapUrl` is the SOAP endpoint a back-channel
-- LogoutRequest is posted to. `sloPropagate` lets an administrator keep an
-- application out of propagation; true by default, and it only does anything
-- for an application that has a single logout URL.
ALTER TABLE "SamlConfig" ADD COLUMN "sloSoapUrl" TEXT;
ALTER TABLE "SamlConfig" ADD COLUMN "sloPropagate" BOOLEAN NOT NULL DEFAULT true;

-- The delivery queue the OIDC back-channel logout already uses, widened to
-- SAML. One row tells one recipient: an OIDC client OR a SAML service
-- provider, never both and never neither.
ALTER TABLE "LogoutDelivery" ALTER COLUMN "clientId" DROP NOT NULL;
ALTER TABLE "LogoutDelivery" ADD COLUMN "samlConfigId" UUID;
-- 'back': sent by the delivery job. 'front': carried by the browser during a
-- sign-out; the job never sends one, it only closes those left unanswered.
ALTER TABLE "LogoutDelivery" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'back';
-- What the service provider knows the session by, from SamlSsoSession.
ALTER TABLE "LogoutDelivery" ADD COLUMN "nameId" TEXT;
ALTER TABLE "LogoutDelivery" ADD COLUMN "sessionIndex" TEXT;
-- The ID of the LogoutRequest sent, so the LogoutResponse's InResponseTo
-- can be matched to exactly one row.
ALTER TABLE "LogoutDelivery" ADD COLUMN "requestId" TEXT;
-- The browser sign-out a front-channel row belongs to.
ALTER TABLE "LogoutDelivery" ADD COLUMN "chainId" UUID;
-- Closed without an attempt: a front-channel application during a sign-out
-- with no browser (an administrator's revoke, a deactivation).
ALTER TABLE "LogoutDelivery" ADD COLUMN "skipped" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "LogoutDelivery" ADD CONSTRAINT "LogoutDelivery_one_recipient"
  CHECK (("clientId" IS NULL) <> ("samlConfigId" IS NULL));
ALTER TABLE "LogoutDelivery" ADD CONSTRAINT "LogoutDelivery_channel"
  CHECK ("channel" IN ('back', 'front'));
ALTER TABLE "LogoutDelivery" ADD CONSTRAINT "LogoutDelivery_front_is_saml"
  CHECK ("channel" = 'back' OR "samlConfigId" IS NOT NULL);

ALTER TABLE "LogoutDelivery" ADD CONSTRAINT "LogoutDelivery_samlConfigId_fkey"
  FOREIGN KEY ("samlConfigId") REFERENCES "SamlConfig"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "LogoutDelivery_samlConfigId_idx" ON "LogoutDelivery"("samlConfigId");
CREATE INDEX "LogoutDelivery_clientId_idx" ON "LogoutDelivery"("clientId");
CREATE INDEX "LogoutDelivery_chainId_idx" ON "LogoutDelivery"("chainId");
CREATE UNIQUE INDEX "LogoutDelivery_tenantId_requestId_key" ON "LogoutDelivery"("tenantId", "requestId");

-- One browser-driven sign-out with front-channel applications to visit.
-- Bound to the browser that started it (the digest of the SAML binding
-- cookie), bounded in time by `expiresAt`.
CREATE TABLE "SamlLogoutChain" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "sessionId" UUID,
    "browserBinding" TEXT NOT NULL,
    -- The service provider that started the logout, answered last.
    "initiatorApplicationId" UUID,
    "initiatorRequestId" TEXT,
    "relayState" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SamlLogoutChain_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SamlLogoutChain_tenantId_idx" ON "SamlLogoutChain"("tenantId");
CREATE INDEX "SamlLogoutChain_expiresAt_idx" ON "SamlLogoutChain"("expiresAt");

ALTER TABLE "SamlLogoutChain" ADD CONSTRAINT "SamlLogoutChain_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SamlLogoutChain" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SamlLogoutChain" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SamlLogoutChain"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
