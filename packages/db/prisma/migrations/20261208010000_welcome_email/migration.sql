-- Welcome email: a new person's login is sent a one-time link to choose its
-- first password, at the person's personal address. Off for every existing
-- tenant until an administrator turns it on.
ALTER TABLE "Tenant" ADD COLUMN "welcomeEmailEnabled" BOOLEAN NOT NULL DEFAULT false;
