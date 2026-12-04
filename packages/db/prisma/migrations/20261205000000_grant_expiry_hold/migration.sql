-- Grants end from the five-minute pass, whatever their length. A pass that
-- would end an unusually large number at once holds them for a person, and a
-- run that removes expired access but could not start is queued again.
-- Only adds columns with defaults or nulls.

ALTER TABLE "AutomateSettings" ADD COLUMN IF NOT EXISTS "grantExpiryHoldMinimum" INTEGER NOT NULL DEFAULT 25;
ALTER TABLE "AutomateSettings" ADD COLUMN IF NOT EXISTS "grantExpiryHeldAt" TIMESTAMP(3);
ALTER TABLE "AutomateSettings" ADD COLUMN IF NOT EXISTS "grantExpiryHeldCount" INTEGER;
ALTER TABLE "AutomateSettings" ADD COLUMN IF NOT EXISTS "grantExpiryReleasedThrough" TIMESTAMP(3);

ALTER TABLE "AutomateSettings" DROP CONSTRAINT IF EXISTS automate_settings_grant_expiry_hold_minimum;
ALTER TABLE "AutomateSettings" ADD CONSTRAINT automate_settings_grant_expiry_hold_minimum CHECK (
  "grantExpiryHoldMinimum" BETWEEN 1 AND 100000
);

ALTER TABLE "TargetSystem" ADD COLUMN IF NOT EXISTS "expiryRunRequestedAt" TIMESTAMP(3);
