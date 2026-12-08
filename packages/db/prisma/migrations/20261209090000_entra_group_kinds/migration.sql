-- Microsoft Entra ID group kinds and nested membership.
--
-- What a connector reports about a group beyond "manageable": its kind, whether
-- it is synced from on-premises, whether it is role-assignable, whether it has
-- groups as members, and why a membership write would be refused for want of a
-- permission. Plus, per account, the memberships it holds through a nested
-- group, as the last run observed them.
--
-- No new table, so no new row-level security policy: both tables already carry
-- `tenant_isolation`.

ALTER TABLE "Entitlement"
  ADD COLUMN "groupKind" TEXT,
  ADD COLUMN "onPremisesSynced" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "roleAssignable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "hasGroupMembers" BOOLEAN,
  ADD COLUMN "writeRefusal" TEXT;

ALTER TABLE "TargetAccount"
  ADD COLUMN "inheritedEntitlements" JSONB;
