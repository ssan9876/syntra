-- Lifecycle steps handed to a ticket system.
--
-- `handoffAt` records when the `lifecycle-step-manual` webhook event was
-- written for a step. It is set once, in the same transaction as the step
-- update that made the step wait for a person, and never cleared.
ALTER TABLE "LifecycleStep" ADD COLUMN "handoffAt" TIMESTAMP(3);

-- ---- `lifecycle.steps` reaches deployments that already exist --------------
--
-- The scope a ticket system's API token needs to complete or fail a step.
-- Granted to built-in roles that already hold `provision.manage`, which can
-- already settle the same step from the console. A role somebody wrote by
-- hand is left as its author chose.
DO $$
DECLARE
  t       record;
  granted integer;
  total   integer := 0;
BEGIN
  FOR t IN SELECT id FROM "Tenant" LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    UPDATE "Role"
       SET permissions = array_append(permissions, 'lifecycle.steps')
     WHERE "builtIn"
       AND 'provision.manage' = ANY(permissions)
       AND NOT ('lifecycle.steps' = ANY(permissions));

    GET DIAGNOSTICS granted = ROW_COUNT;
    total := total + granted;
  END LOOP;

  RAISE NOTICE 'lifecycle.steps granted to % built-in role(s)', total;
END $$;
