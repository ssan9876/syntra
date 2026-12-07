-- The device authorization grant (RFC 8628), off for every client until an
-- administrator turns it on. A column of its own, like
-- "clientCredentialsEnabled", so it cannot arrive in an edit to "grantTypes".
--
-- The existing "OidcClient_bump_oidc_generation" trigger covers this column
-- like any other, so changing the flag rebuilds the tenant's provider on
-- every replica.
ALTER TABLE "OidcClient" ADD COLUMN "deviceGrantEnabled" BOOLEAN NOT NULL DEFAULT false;

-- A user code is looked up each time somebody types one at the verification
-- page. "userCode" had no index, so each attempt read every artifact the
-- tenant holds. NULL for every artifact that is not a device code.
CREATE INDEX "OidcArtifact_tenantId_userCode_idx" ON "OidcArtifact"("tenantId", "userCode");
