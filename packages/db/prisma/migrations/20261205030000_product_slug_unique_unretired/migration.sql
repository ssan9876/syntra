-- A product slug is unique among products that are not retired.
--
-- Products are retired, never deleted, and a retired product used to keep its
-- slug for ever. Bringing a retired product back (draft or active) while
-- another product holds its slug is refused by the API with 409 `slug-taken`.
--
-- Looser than the index it replaces, so no existing row can violate it.
-- Hand-written: schema.prisma cannot express a partial index.
DROP INDEX "Product_tenantId_slug_key";

CREATE UNIQUE INDEX "Product_tenantId_slug_unretired_key"
  ON "Product" ("tenantId", "slug")
  WHERE "status" <> 'retired';
