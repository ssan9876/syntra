-- A sender claims the rows it is about to send, until this time, so two
-- overlapping passes (two hosts, or a retried job beside the first) never
-- send one twice. Null: not claimed. Only adds nullable columns.
ALTER TABLE "WebhookDelivery" ADD COLUMN "claimedUntil" TIMESTAMP(3);
ALTER TABLE "LogoutDelivery" ADD COLUMN "claimedUntil" TIMESTAMP(3);
ALTER TABLE "NotificationOutbox" ADD COLUMN "claimedUntil" TIMESTAMP(3);
