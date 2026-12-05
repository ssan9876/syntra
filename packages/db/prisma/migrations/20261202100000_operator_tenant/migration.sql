-- `deployment.manage` belongs to one tenant: the installation's operator.
--
-- The Owner role was created with every non-restricted permission, and
-- `20260926000000_builtin_role_permissions_repair` added `deployment.manage`
-- to every tenant's built-in roles. In a shared deployment that let any
-- tenant's Owner download, upload, restore or delete backups of every tenant,
-- and update or roll back the installation.
--
-- The operator is the oldest tenant: the one first-run setup or the first
-- `bootstrap` made. Every other tenant loses the permission from its roles
-- and its API token scopes. Moving the operator is two statements in one
-- transaction (docs/operate.md, "Operator tenant").
ALTER TABLE "Tenant" ADD COLUMN "operator" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "Tenant_one_operator" ON "Tenant" ("operator") WHERE "operator";

UPDATE "Tenant"
   SET "operator" = true
 WHERE id = (SELECT id FROM "Tenant" ORDER BY "createdAt", id LIMIT 1);

-- Role and ApiToken carry FORCE ROW LEVEL SECURITY and migrations run as
-- syntra_app, so each tenant is bound before its rows are touched.
DO $$
DECLARE
  t record;
  roles integer := 0;
  tokens integer := 0;
  n integer;
BEGIN
  FOR t IN SELECT id FROM "Tenant" WHERE NOT "operator" LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    UPDATE "Role"
       SET permissions = array_remove(permissions, 'deployment.manage')
     WHERE 'deployment.manage' = ANY(permissions);
    GET DIAGNOSTICS n = ROW_COUNT;
    roles := roles + n;

    UPDATE "ApiToken"
       SET scopes = array_remove(scopes, 'deployment.manage')
     WHERE 'deployment.manage' = ANY(scopes);
    GET DIAGNOSTICS n = ROW_COUNT;
    tokens := tokens + n;
  END LOOP;

  RAISE NOTICE 'deployment.manage removed from % role(s) and % API token(s) outside the operator tenant', roles, tokens;
END $$;
