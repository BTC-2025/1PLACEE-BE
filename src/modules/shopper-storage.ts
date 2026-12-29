import { BadRequestException, ConflictException } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";

export async function initShopperStorageTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_cart_item (
      owner TEXT NOT NULL,
      storefront TEXT NOT NULL,
      "productId" TEXT NOT NULL,
      quantity INT NOT NULL CHECK (quantity BETWEEN 1 AND 999),
      snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner, storefront, "productId")
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_wishlist_item (
      owner TEXT NOT NULL,
      storefront TEXT NOT NULL,
      "productId" TEXT NOT NULL,
      snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner, storefront, "productId")
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_sync_state (
      owner TEXT NOT NULL,
      storefront TEXT NOT NULL,
      kind TEXT NOT NULL,
      revision INT NOT NULL DEFAULT 0,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner, storefront, kind)
    )
  `);
}

function cleanStorefront(val: unknown): "B2C" | "B2B" {
  return val === "B2B" ? "B2B" : "B2C";
}

function cleanId(val: unknown): string {
  return typeof val === "string" ? val.trim().slice(0, 120) : "";
}

function cleanSnapshot(val: unknown): Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return {};
  const s = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["id", "title", "name", "price", "image", "imageUrl", "rating", "category", "inclusivePaise", "stock"]) {
    if (key in s) out[key] = s[key];
  }
  return out;
}

async function readRevision(
  tx: Pick<PrismaService, "$queryRaw">,
  owner: string,
  storefront: string,
  kind: "cart" | "wish",
): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ revision: number }>>`
    SELECT revision FROM shopper_sync_state
    WHERE owner = ${owner} AND storefront = ${storefront} AND kind = ${kind}
  `;
  return row?.revision ?? 0;
}

async function bumpRevision(
  tx: Pick<PrismaService, "$queryRaw">,
  owner: string,
  storefront: string,
  kind: "cart" | "wish",
): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ revision: number }>>`
    INSERT INTO shopper_sync_state (owner, storefront, kind, revision)
    VALUES (${owner}, ${storefront}, ${kind}, 1)
    ON CONFLICT (owner, storefront, kind)
    DO UPDATE SET revision = shopper_sync_state.revision + 1, "updatedAt" = now()
    RETURNING revision
  `;
  return row.revision;
}

export async function handleShopperCart(
  prisma: PrismaService,
  owner: string,
  body: Record<string, unknown>,
) {
  const storefront = cleanStorefront(body.storefront);
  const action = String(body.action || "list");
  const versioned = body.versioned === true;
  const hasExpected = body.expectedRevision !== undefined && body.expectedRevision !== null;
  const expectedRevision = hasExpected ? Number(body.expectedRevision) : undefined;

  let revision = 0;

  if (action === "list") {
    revision = await readRevision(prisma, owner, storefront, "cart");
  } else if (action === "upsert") {
    const productId = cleanId(body.productId);
    const quantity = Math.floor(Number(body.quantity ?? 1));
    if (!productId || !Number.isFinite(quantity) || quantity < 1 || quantity > 999) {
      throw new BadRequestException("Provide a valid productId and quantity (1-999).");
    }
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:cart`}))`;
      await tx.$executeRaw`
        INSERT INTO shopper_cart_item (owner, storefront, "productId", quantity, snapshot)
        VALUES (${owner}, ${storefront}, ${productId}, ${quantity}, ${JSON.stringify(cleanSnapshot(body.snapshot))}::jsonb)
        ON CONFLICT (owner, storefront, "productId")
        DO UPDATE SET quantity = EXCLUDED.quantity, snapshot = EXCLUDED.snapshot, "updatedAt" = now()
      `;
      return bumpRevision(tx, owner, storefront, "cart");
    });
  } else if (action === "remove") {
    const productId = cleanId(body.productId);
    if (!productId) throw new BadRequestException("productId is required.");
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:cart`}))`;
      await tx.$executeRaw`
        DELETE FROM shopper_cart_item WHERE owner = ${owner} AND storefront = ${storefront} AND "productId" = ${productId}
      `;
      return bumpRevision(tx, owner, storefront, "cart");
    });
  } else if (action === "clear") {
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:cart`}))`;
      await tx.$executeRaw`
        DELETE FROM shopper_cart_item WHERE owner = ${owner} AND storefront = ${storefront}
      `;
      return bumpRevision(tx, owner, storefront, "cart");
    });
  } else if (action === "merge") {
    const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:cart`}))`;
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const productId = cleanId(item.productId);
        const quantity = Math.floor(Number(item.quantity ?? 1));
        if (!productId || !Number.isFinite(quantity) || quantity < 1 || quantity > 999) continue;
        await tx.$executeRaw`
          INSERT INTO shopper_cart_item (owner, storefront, "productId", quantity, snapshot)
          VALUES (${owner}, ${storefront}, ${productId}, ${quantity}, ${JSON.stringify(cleanSnapshot(item.snapshot))}::jsonb)
          ON CONFLICT (owner, storefront, "productId")
          DO UPDATE SET quantity = GREATEST(shopper_cart_item.quantity, EXCLUDED.quantity),
            snapshot = CASE WHEN shopper_cart_item.snapshot = '{}'::jsonb THEN EXCLUDED.snapshot ELSE shopper_cart_item.snapshot END,
            "updatedAt" = now()
        `;
      }
      return bumpRevision(tx, owner, storefront, "cart");
    });
  } else if (action === "replace") {
    if (!Array.isArray(body.items)) {
      throw new BadRequestException("items array is required for atomic cart replace.");
    }
    const normalized: Array<{ productId: string; quantity: number; snapshot: Record<string, unknown> }> = [];
    const seen = new Set<string>();
    for (const raw of body.items.slice(0, 100)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const productId = cleanId(item.productId);
      const quantity = Math.floor(Number(item.quantity ?? 1));
      if (!productId || seen.has(productId) || !Number.isFinite(quantity) || quantity < 1 || quantity > 999) {
        continue;
      }
      seen.add(productId);
      normalized.push({ productId, quantity, snapshot: cleanSnapshot(item.snapshot) });
    }
    const keepIds = normalized.map((n) => n.productId);
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:cart`}))`;
      if (hasExpected) {
        const cur = await readRevision(tx, owner, storefront, "cart");
        if (!Number.isInteger(expectedRevision) || cur !== expectedRevision) {
          throw new ConflictException("Cart changed on another session. Reloading latest items.");
        }
      }
      if (keepIds.length === 0) {
        await tx.$executeRaw`
          DELETE FROM shopper_cart_item WHERE owner = ${owner} AND storefront = ${storefront}
        `;
      } else {
        await tx.$executeRaw`
          DELETE FROM shopper_cart_item
          WHERE owner = ${owner} AND storefront = ${storefront} AND NOT ("productId" = ANY(${keepIds}::text[]))
        `;
      }
      for (const n of normalized) {
        await tx.$executeRaw`
          INSERT INTO shopper_cart_item (owner, storefront, "productId", quantity, snapshot)
          VALUES (${owner}, ${storefront}, ${n.productId}, ${n.quantity}, ${JSON.stringify(n.snapshot)}::jsonb)
          ON CONFLICT (owner, storefront, "productId")
          DO UPDATE SET quantity = EXCLUDED.quantity, snapshot = EXCLUDED.snapshot, "updatedAt" = now()
        `;
      }
      return bumpRevision(tx, owner, storefront, "cart");
    });
  } else {
    throw new BadRequestException("Unsupported cart action.");
  }

  const items = await prisma.$queryRaw`
    SELECT "productId", quantity, snapshot, "updatedAt"
    FROM shopper_cart_item
    WHERE owner = ${owner} AND storefront = ${storefront}
    ORDER BY "updatedAt" DESC
    LIMIT 100
  `;
  return versioned ? { items, revision } : items;
}

export async function handleShopperWishlist(
  prisma: PrismaService,
  owner: string,
  body: Record<string, unknown>,
) {
  const storefront = cleanStorefront(body.storefront);
  const action = String(body.action || "list");
  const versioned = body.versioned === true;
  const hasExpected = body.expectedRevision !== undefined && body.expectedRevision !== null;
  const expectedRevision = hasExpected ? Number(body.expectedRevision) : undefined;

  let revision = 0;

  if (action === "list") {
    revision = await readRevision(prisma, owner, storefront, "wish");
  } else if (action === "add") {
    const productId = cleanId(body.productId);
    if (!productId) throw new BadRequestException("productId is required.");
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:wish`}))`;
      await tx.$executeRaw`
        INSERT INTO shopper_wishlist_item (owner, storefront, "productId", snapshot)
        VALUES (${owner}, ${storefront}, ${productId}, ${JSON.stringify(cleanSnapshot(body.snapshot))}::jsonb)
        ON CONFLICT (owner, storefront, "productId") DO UPDATE SET snapshot = EXCLUDED.snapshot
      `;
      return bumpRevision(tx, owner, storefront, "wish");
    });
  } else if (action === "remove") {
    const productId = cleanId(body.productId);
    if (!productId) throw new BadRequestException("productId is required.");
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:wish`}))`;
      await tx.$executeRaw`
        DELETE FROM shopper_wishlist_item WHERE owner = ${owner} AND storefront = ${storefront} AND "productId" = ${productId}
      `;
      return bumpRevision(tx, owner, storefront, "wish");
    });
  } else if (action === "clear") {
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:wish`}))`;
      await tx.$executeRaw`
        DELETE FROM shopper_wishlist_item WHERE owner = ${owner} AND storefront = ${storefront}
      `;
      return bumpRevision(tx, owner, storefront, "wish");
    });
  } else if (action === "merge") {
    const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:wish`}))`;
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const productId = cleanId(item.productId);
        if (!productId) continue;
        await tx.$executeRaw`
          INSERT INTO shopper_wishlist_item (owner, storefront, "productId", snapshot)
          VALUES (${owner}, ${storefront}, ${productId}, ${JSON.stringify(cleanSnapshot(item.snapshot))}::jsonb)
          ON CONFLICT (owner, storefront, "productId") DO NOTHING
        `;
      }
      return bumpRevision(tx, owner, storefront, "wish");
    });
  } else if (action === "replace") {
    if (!Array.isArray(body.items)) {
      throw new BadRequestException("items array is required for atomic wishlist replace.");
    }
    const normalized: Array<{ productId: string; snapshot: Record<string, unknown> }> = [];
    const seen = new Set<string>();
    for (const raw of body.items.slice(0, 100)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const productId = cleanId(item.productId);
      if (!productId || seen.has(productId)) continue;
      seen.add(productId);
      normalized.push({ productId, snapshot: cleanSnapshot(item.snapshot) });
    }
    const keepIds = normalized.map((n) => n.productId);
    revision = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${owner}:${storefront}:wish`}))`;
      if (hasExpected) {
        const cur = await readRevision(tx, owner, storefront, "wish");
        if (!Number.isInteger(expectedRevision) || cur !== expectedRevision) {
          throw new ConflictException("Wishlist changed on another session. Reloading latest items.");
        }
      }
      if (keepIds.length === 0) {
        await tx.$executeRaw`
          DELETE FROM shopper_wishlist_item WHERE owner = ${owner} AND storefront = ${storefront}
        `;
      } else {
        await tx.$executeRaw`
          DELETE FROM shopper_wishlist_item
          WHERE owner = ${owner} AND storefront = ${storefront} AND NOT ("productId" = ANY(${keepIds}::text[]))
        `;
      }
      for (const n of normalized) {
        await tx.$executeRaw`
          INSERT INTO shopper_wishlist_item (owner, storefront, "productId", snapshot)
          VALUES (${owner}, ${storefront}, ${n.productId}, ${JSON.stringify(n.snapshot)}::jsonb)
          ON CONFLICT (owner, storefront, "productId")
          DO UPDATE SET snapshot = EXCLUDED.snapshot
        `;
      }
      return bumpRevision(tx, owner, storefront, "wish");
    });
  } else {
    throw new BadRequestException("Unsupported wishlist action.");
  }

  const items = await prisma.$queryRaw`
    SELECT "productId", snapshot, "createdAt"
    FROM shopper_wishlist_item
    WHERE owner = ${owner} AND storefront = ${storefront}
    ORDER BY "createdAt" DESC
    LIMIT 100
  `;
  return versioned ? { items, revision } : items;
}
