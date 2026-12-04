-- A group name is unique among ACTIVE groups only.
--
-- Groups are deactivated, never deleted, and a deactivated group used to keep
-- its name for ever: an integration that removed a group and created it again
-- under the same name was refused. Reactivating a group whose name an active
-- group now holds is refused by the API with 409 `name-taken`.
--
-- Looser than the index it replaces, so no existing row can violate it.
-- Hand-written: schema.prisma cannot express a partial index.
DROP INDEX "Group_tenantId_name_key";

CREATE UNIQUE INDEX "Group_tenantId_name_active_key"
  ON "Group" ("tenantId", "name")
  WHERE "status" = 'active';
