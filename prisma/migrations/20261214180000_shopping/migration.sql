
CREATE TABLE "PurchaseReview" (
 "itemId" TEXT PRIMARY KEY REFERENCES "OrderItem"(id) ON DELETE CASCADE,
 digest TEXT UNIQUE,
 expires TIMESTAMPTZ NOT NULL,
 stars INTEGER CHECK (stars BETWEEN 1 AND 5),
 service INTEGER CHECK (service BETWEEN 1 AND 5),
 comment TEXT,
 submitted TIMESTAMPTZ
);
CREATE TABLE "StoreCampaign" (
 id TEXT PRIMARY KEY,
 "productId" TEXT NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK (kind IN ('bank','ad','delivery')),
 label TEXT NOT NULL,
 terms TEXT NOT NULL,
 expires TIMESTAMPTZ NOT NULL,
 approved BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX "StoreCampaign_product" ON "StoreCampaign" ("productId",kind);
