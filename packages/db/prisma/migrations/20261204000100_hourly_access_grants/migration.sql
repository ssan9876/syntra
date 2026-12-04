-- Access durations in minutes, so a product can grant access for hours.
--
-- The day columns stay, readable, and are written alongside the minutes while
-- a value is a whole number of days. The duration rules move to the minutes
-- columns, with a minimum of one hour.

ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "defaultDurationMinutes" INTEGER;
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "maxDurationMinutes" INTEGER;
ALTER TABLE "AccessRequest" ADD COLUMN IF NOT EXISTS "requestedDurationMinutes" INTEGER;
-- Not backfilled: "ApprovalDecision" is append-only (its rules turn an
-- UPDATE into nothing), so a decision made before this migration keeps its
-- `shortenedToDays` and a null here.
ALTER TABLE "ApprovalDecision" ADD COLUMN IF NOT EXISTS "shortenedToMinutes" INTEGER;

-- Backfill, per tenant with `app.current_tenant` bound: both tables are
-- FORCE ROW LEVEL SECURITY and migrations run as syntra_app. Only rows whose
-- minutes are still null, so a re-run changes nothing.
DO $$
DECLARE
  t record;
  products integer := 0;
  requests integer := 0;
  n integer;
BEGIN
  FOR t IN SELECT id FROM "Tenant" LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    UPDATE "Product"
       SET "defaultDurationMinutes" = "defaultDurationDays" * 1440
     WHERE "defaultDurationDays" IS NOT NULL
       AND "defaultDurationMinutes" IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    products := products + n;

    UPDATE "Product"
       SET "maxDurationMinutes" = "maxDurationDays" * 1440
     WHERE "maxDurationDays" IS NOT NULL
       AND "maxDurationMinutes" IS NULL;

    UPDATE "AccessRequest"
       SET "requestedDurationMinutes" = "requestedDurationDays" * 1440
     WHERE "requestedDurationDays" IS NOT NULL
       AND "requestedDurationMinutes" IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    requests := requests + n;
  END LOOP;

  RAISE NOTICE 'hourly-access-grants: % product(s) and % request(s) backfilled', products, requests;
END $$;

-- The duration rules, now in minutes. `fixed` without a default runs every
-- grant for an unstated time; `requesterChoice` without a cap is `permanent`
-- with extra clicks; nothing is shorter than an hour.
ALTER TABLE "Product" DROP CONSTRAINT IF EXISTS product_duration_is_coherent;
ALTER TABLE "Product" ADD CONSTRAINT product_duration_is_coherent CHECK (
  "durationMode" IN ('permanent', 'fixed', 'requesterChoice')
  AND ("durationMode" <> 'fixed' OR "defaultDurationMinutes" IS NOT NULL)
  AND ("durationMode" <> 'requesterChoice' OR "maxDurationMinutes" IS NOT NULL)
  AND ("defaultDurationMinutes" IS NULL OR "defaultDurationMinutes" >= 60)
  AND ("maxDurationMinutes" IS NULL OR "maxDurationMinutes" >= 60)
  AND ("defaultDurationMinutes" IS NULL OR "maxDurationMinutes" IS NULL
       OR "defaultDurationMinutes" <= "maxDurationMinutes")
);

ALTER TABLE "AccessRequest" DROP CONSTRAINT IF EXISTS access_request_duration_at_least_an_hour;
ALTER TABLE "AccessRequest" ADD CONSTRAINT access_request_duration_at_least_an_hour CHECK (
  "requestedDurationMinutes" IS NULL OR "requestedDurationMinutes" >= 60
);

ALTER TABLE "ApprovalDecision" DROP CONSTRAINT IF EXISTS approval_decision_shortening_at_least_an_hour;
ALTER TABLE "ApprovalDecision" ADD CONSTRAINT approval_decision_shortening_at_least_an_hour CHECK (
  "shortenedToMinutes" IS NULL OR "shortenedToMinutes" >= 60
);
