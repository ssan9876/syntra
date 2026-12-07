-- Refusing passwords that appear in known breach lists.
--
-- Off by default: no tenant that already exists changes behaviour when this
-- migration runs. `breachedPasswordCheck` chooses where the list is read from
-- (the Have I Been Pwned range API, or a file on this machine);
-- `breachedPasswordUnavailable` chooses what happens to a new password when
-- the list cannot be read; `breachedPasswordSignInCheck` also checks the
-- password at a successful sign-in.
ALTER TABLE "Tenant" ADD COLUMN "breachedPasswordCheck" TEXT NOT NULL DEFAULT 'off';
ALTER TABLE "Tenant" ADD COLUMN "breachedPasswordUnavailable" TEXT NOT NULL DEFAULT 'allow';
ALTER TABLE "Tenant" ADD COLUMN "breachedPasswordSignInCheck" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Tenant" ADD CONSTRAINT tenant_breached_password_check CHECK (
  "breachedPasswordCheck" IN ('off', 'online', 'offline')
);
ALTER TABLE "Tenant" ADD CONSTRAINT tenant_breached_password_unavailable CHECK (
  "breachedPasswordUnavailable" IN ('allow', 'refuse')
);
