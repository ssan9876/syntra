-- Govern's revocation reflection looks up applied ProvisionActions by
-- revocationOrderId once per dispatched revocation. Partial: most actions
-- carry no order. Hand-written; schema.prisma cannot express a partial index.
CREATE INDEX provision_action_revocation_order
  ON "ProvisionAction" ("revocationOrderId")
  WHERE "revocationOrderId" IS NOT NULL;
