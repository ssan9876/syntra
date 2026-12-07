-- Upstream identity providers: group mappings, and just-in-time accounts off
-- by default.
--
-- A mapping names a group the upstream asserts and the Syntra group it stands
-- for. Memberships a mapping writes at sign-in are marked 'upstream' and carry
-- the provider that wrote them; they are the only ones a mapping ever removes.
-- FORCE RLS like every tenant table.

-- Existing providers keep the value they have. Only the default changes.
ALTER TABLE "UpstreamIdp" ALTER COLUMN "createUsers" SET DEFAULT false;

-- AlterTable
ALTER TABLE "GroupMembership" ADD COLUMN     "upstreamIdpId" UUID;

ALTER TABLE "GroupMembership" DROP CONSTRAINT "GroupMembership_origin_check";
ALTER TABLE "GroupMembership" ADD CONSTRAINT "GroupMembership_origin_check"
  CHECK ("origin" IN ('direct', 'rule', 'upstream'));
-- An 'upstream' row names its provider, and no other row names one.
ALTER TABLE "GroupMembership" ADD CONSTRAINT "GroupMembership_upstream_origin_check"
  CHECK (("origin" = 'upstream') = ("upstreamIdpId" IS NOT NULL));

-- CreateTable
CREATE TABLE "UpstreamGroupMapping" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "upstreamIdpId" UUID NOT NULL,
    "value" TEXT NOT NULL,
    "groupId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamGroupMapping_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GroupMembership_upstreamIdpId_idx" ON "GroupMembership"("upstreamIdpId");

-- CreateIndex
CREATE INDEX "UpstreamGroupMapping_tenantId_idx" ON "UpstreamGroupMapping"("tenantId");

-- CreateIndex
CREATE INDEX "UpstreamGroupMapping_groupId_idx" ON "UpstreamGroupMapping"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "UpstreamGroupMapping_upstreamIdpId_value_groupId_key" ON "UpstreamGroupMapping"("upstreamIdpId", "value", "groupId");

-- AddForeignKey
ALTER TABLE "GroupMembership" ADD CONSTRAINT "GroupMembership_upstreamIdpId_fkey" FOREIGN KEY ("upstreamIdpId") REFERENCES "UpstreamIdp"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamGroupMapping" ADD CONSTRAINT "UpstreamGroupMapping_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamGroupMapping" ADD CONSTRAINT "UpstreamGroupMapping_upstreamIdpId_fkey" FOREIGN KEY ("upstreamIdpId") REFERENCES "UpstreamIdp"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamGroupMapping" ADD CONSTRAINT "UpstreamGroupMapping_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounded text, like the other tables a person types into.
ALTER TABLE "UpstreamGroupMapping" ADD CONSTRAINT "UpstreamGroupMapping_value_length" CHECK (length("value") BETWEEN 1 AND 256);

ALTER TABLE "UpstreamGroupMapping" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UpstreamGroupMapping" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "UpstreamGroupMapping"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
