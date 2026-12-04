-- `access.delete` reaches a deployment that already exists.
--
-- Role.permissions is a stored snapshot of the catalogue, written once by the
-- seed. New tenants' Owner roles get the permission from OWNER_PERMISSIONS;
-- this gives it to the built-in roles of existing tenants that already hold
-- `access.manage`, as `20260907000000_directory_delete_backfill` did for
-- `directory.delete`. Roles written by hand are left alone.
--
-- Granting it changes nothing for a console session, which deletes with
-- `access.manage` and a step-up. It matters only to an API token, which must
-- also name `access.delete` in its own scopes.
DO $$
DECLARE
  t       record;
  granted integer;
  total   integer := 0;
BEGIN
  FOR t IN SELECT id FROM "Tenant" LOOP
    -- Role is FORCE ROW LEVEL SECURITY and migrations run as syntra_app.
    PERFORM set_config('app.current_tenant', t.id::text, true);

    UPDATE "Role"
       SET permissions = array_append(permissions, 'access.delete')
     WHERE "builtIn"
       AND 'access.manage' = ANY(permissions)
       AND NOT ('access.delete' = ANY(permissions));

    GET DIAGNOSTICS granted = ROW_COUNT;
    total := total + granted;
  END LOOP;

  RAISE NOTICE 'access.delete granted to % built-in role(s)', total;
END $$;
