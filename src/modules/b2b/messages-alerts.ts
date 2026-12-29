import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PrismaService } from "../../prisma/prisma.service";
import { resolveShopperOrLocal } from "../shopper-auth";
import { resolveBusinessSeat } from "./business-accounts";

const cleanStr = (v: unknown, max: number) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

export async function initB2BMessagesAndAlertsTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS business_message_thread (
      id TEXT PRIMARY KEY,
      "buyerEmail" TEXT NOT NULL,
      "sellerEmail" TEXT NOT NULL,
      "supplierName" TEXT NOT NULL,
      "productRef" TEXT NOT NULL DEFAULT '',
      "refType" TEXT NOT NULL DEFAULT 'ENQUIRY',
      "refId" TEXT,
      "callConsent" BOOLEAN NOT NULL DEFAULT false,
      "callConsentAt" TIMESTAMPTZ,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_biz_thread_buyer ON business_message_thread ("buyerEmail", "updatedAt" DESC)
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_biz_thread_seller ON business_message_thread ("sellerEmail", "updatedAt" DESC)
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS business_message (
      id TEXT PRIMARY KEY,
      "threadId" TEXT NOT NULL REFERENCES business_message_thread(id) ON DELETE CASCADE,
      "senderEmail" TEXT NOT NULL,
      "senderRole" TEXT NOT NULL,
      body TEXT NOT NULL,
      "isRead" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_biz_msg_thread ON business_message ("threadId", "createdAt" ASC)
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS seller_lead_pref (
      owner TEXT PRIMARY KEY,
      categories JSONB NOT NULL DEFAULT '[]'::jsonb,
      locations JSONB NOT NULL DEFAULT '[]'::jsonb,
      "minQty" INT NOT NULL DEFAULT 1,
      "optOut" BOOLEAN NOT NULL DEFAULT false,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS business_price_alert (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      "productId" TEXT NOT NULL,
      "targetPaise" INT NOT NULL,
      "gstBasis" TEXT NOT NULL DEFAULT 'EXCL_GST',
      active BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_price_alert_owner ON business_price_alert (owner, active)
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE business_price_alert ADD COLUMN IF NOT EXISTS "lastTriggeredAt" TIMESTAMPTZ
  `);
}

export async function triggerPriceAlerts(
  prisma: PrismaService,
  productId: string,
  exclPaise: number,
  inclPaise: number,
) {
  const alerts = await prisma.$queryRaw<
    Array<{ id: string; owner: string; targetPaise: number; gstBasis: string }>
  >`
    SELECT id, owner, "targetPaise", "gstBasis"
    FROM business_price_alert
    WHERE "productId" = ${productId}
      AND active = true
      AND ("lastTriggeredAt" IS NULL OR "lastTriggeredAt" < now() - interval '6 hours')
  `;
  let triggered = 0;
  for (const a of alerts) {
    const current = a.gstBasis === "INCL_GST" ? inclPaise : exclPaise;
    if (current > 0 && current <= a.targetPaise) {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.$executeRaw`
          UPDATE business_price_alert
          SET "lastTriggeredAt" = now()
          WHERE id = ${a.id} AND ("lastTriggeredAt" IS NULL OR "lastTriggeredAt" < now() - interval '6 hours')
        `;
        if (updated) {
          await tx.$executeRaw`
            INSERT INTO user_notification (id, recipient, channel, title, body, href)
            VALUES (
              ${randomUUID()},
              ${a.owner},
              'PRICE_ALERT',
              'Price Alert Triggered',
              ${`Product ${productId} reached ₹${(current / 100).toFixed(2)} (${a.gstBasis === "INCL_GST" ? "Incl. GST" : "Excl. GST"}), meeting your target ₹${(a.targetPaise / 100).toFixed(2)}.`},
              '/b2c-gst'
            )
          `;
          triggered++;
        }
      });
    }
  }
  return { triggered };
}

async function resolveActorEmail(
  prisma: PrismaService,
  cookieHeader: string | undefined,
  profileName: string,
): Promise<string> {
  const seat = await resolveBusinessSeat(prisma, cookieHeader).catch(() => null);
  if (seat?.email) return seat.email.toLowerCase();
  const profile = await resolveShopperOrLocal(prisma, cookieHeader, profileName || "");
  return profile.email.toLowerCase();
}

export async function handleB2BMessages(
  prisma: PrismaService,
  cookieHeader: string | undefined,
  profileName: string,
  body: Record<string, unknown>,
) {
  const actorEmail = await resolveActorEmail(prisma, cookieHeader, profileName);
  const action = cleanStr(body.action, 30) || "list";

  const listThreads = async () => {
    const threads = await prisma.$queryRaw<
      Array<{
        id: string;
        buyerEmail: string;
        sellerEmail: string;
        supplierName: string;
        productRef: string;
        refType: string;
        refId: string | null;
        callConsent: boolean;
        callConsentAt: Date | null;
        updatedAt: Date;
        unreadCount: number;
      }>
    >`
      SELECT t.id, t."buyerEmail", t."sellerEmail", t."supplierName", t."productRef",
        t."refType", t."refId", t."callConsent", t."callConsentAt", t."updatedAt",
        (SELECT count(*)::int FROM business_message m WHERE m."threadId" = t.id AND m."senderEmail" <> ${actorEmail} AND NOT m."isRead") AS "unreadCount"
      FROM business_message_thread t
      WHERE t."buyerEmail" = ${actorEmail} OR t."sellerEmail" = ${actorEmail}
      ORDER BY t."updatedAt" DESC
      LIMIT 50
    `;
    const result = [];
    for (const t of threads) {
      const messages = await prisma.$queryRaw<
        Array<{ id: string; senderEmail: string; senderRole: string; body: string; isRead: boolean; createdAt: Date }>
      >`
        SELECT id, "senderEmail", "senderRole", body, "isRead", "createdAt"
        FROM business_message
        WHERE "threadId" = ${t.id}
        ORDER BY "createdAt" ASC
        LIMIT 100
      `;
      const isBuyer = t.buyerEmail === actorEmail;
      result.push({
        ...t,
        viewerRole: isBuyer ? "buyer" : "supplier",
        counterpartContact: t.callConsent ? (isBuyer ? t.sellerEmail : t.buyerEmail) : "Hidden until call consent granted",
        messages,
      });
    }
    return { actorEmail, threads: result };
  };

  if (action === "list") return listThreads();

  if (action === "create_thread") {
    const sellerEmail = cleanStr(body.sellerEmail, 120).toLowerCase();
    const supplierName = cleanStr(body.supplierName, 120) || "Marketplace Supplier";
    const productRef = cleanStr(body.productRef, 160);
    const refType = ["ENQUIRY", "RFQ", "ORDER"].includes(String(body.refType || "").toUpperCase())
      ? String(body.refType).toUpperCase()
      : "ENQUIRY";
    const refId = cleanStr(body.refId, 100) || null;
    const text = cleanStr(body.text, 2000);
    if (!sellerEmail || !sellerEmail.includes("@")) {
      throw new BadRequestException("Valid supplier email is required.");
    }
    if (sellerEmail === actorEmail) {
      throw new BadRequestException("Cannot message your own account.");
    }
    if (!text) throw new BadRequestException("Message body is required.");
    const threadId = randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO business_message_thread (id, "buyerEmail", "sellerEmail", "supplierName", "productRef", "refType", "refId")
        VALUES (${threadId}, ${actorEmail}, ${sellerEmail}, ${supplierName}, ${productRef}, ${refType}, ${refId})
      `;
      await tx.$executeRaw`
        INSERT INTO business_message (id, "threadId", "senderEmail", "senderRole", body)
        VALUES (${randomUUID()}, ${threadId}, ${actorEmail}, 'buyer', ${text})
      `;
    });
    return { ...(await listThreads()), createdThreadId: threadId };
  }

  const threadId = cleanStr(body.threadId, 100);
  if (!threadId) throw new BadRequestException("Thread ID is required.");
  const [thread] = await prisma.$queryRaw<Array<{ id: string; buyerEmail: string; sellerEmail: string }>>`
    SELECT id, "buyerEmail", "sellerEmail" FROM business_message_thread WHERE id = ${threadId} LIMIT 1
  `;
  if (!thread) throw new NotFoundException("Conversation not found.");
  if (thread.buyerEmail !== actorEmail && thread.sellerEmail !== actorEmail) {
    throw new ForbiddenException("Not a participant in this conversation.");
  }

  if (action === "send") {
    const text = cleanStr(body.text, 2000);
    if (!text) throw new BadRequestException("Message body cannot be empty.");
    const senderRole = thread.buyerEmail === actorEmail ? "buyer" : "supplier";
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO business_message (id, "threadId", "senderEmail", "senderRole", body)
        VALUES (${randomUUID()}, ${threadId}, ${actorEmail}, ${senderRole}, ${text})
      `;
      await tx.$executeRaw`
        UPDATE business_message_thread SET "updatedAt" = now() WHERE id = ${threadId}
      `;
    });
    return listThreads();
  }

  if (action === "mark_read") {
    await prisma.$executeRaw`
      UPDATE business_message SET "isRead" = true
      WHERE "threadId" = ${threadId} AND "senderEmail" <> ${actorEmail} AND NOT "isRead"
    `;
    return listThreads();
  }

  if (action === "set_call_consent") {
    const consent = body.consent === true;
    await prisma.$executeRaw`
      UPDATE business_message_thread
      SET "callConsent" = ${consent}, "callConsentAt" = CASE WHEN ${consent} THEN now() ELSE NULL END, "updatedAt" = now()
      WHERE id = ${threadId}
    `;
    return listThreads();
  }

  throw new BadRequestException("Unsupported message action.");
}

export async function handleB2BPreferences(
  prisma: PrismaService,
  cookieHeader: string | undefined,
  profileName: string,
  body: Record<string, unknown>,
) {
  const owner = await resolveActorEmail(prisma, cookieHeader, profileName);
  const action = cleanStr(body.action, 30) || "get_lead_pref";

  if (action === "get_lead_pref") {
    const [pref] = await prisma.$queryRaw<
      Array<{ categories: string[]; locations: string[]; minQty: number; optOut: boolean }>
    >`SELECT categories, locations, "minQty", "optOut" FROM seller_lead_pref WHERE owner = ${owner} LIMIT 1`;
    return pref || { categories: [], locations: [], minQty: 1, optOut: false };
  }

  if (action === "save_lead_pref") {
    const categories = Array.isArray(body.categories)
      ? body.categories.map((c) => cleanStr(c, 60)).filter(Boolean).slice(0, 20)
      : [];
    const locations = Array.isArray(body.locations)
      ? body.locations.map((l) => cleanStr(l, 60)).filter(Boolean).slice(0, 20)
      : [];
    const minQty = Math.max(1, Math.min(100000, Math.floor(Number(body.minQty || 1))));
    const optOut = body.optOut === true;
    await prisma.$executeRaw`
      INSERT INTO seller_lead_pref (owner, categories, locations, "minQty", "optOut", "updatedAt")
      VALUES (${owner}, ${JSON.stringify(categories)}::jsonb, ${JSON.stringify(locations)}::jsonb, ${minQty}, ${optOut}, now())
      ON CONFLICT (owner) DO UPDATE SET
        categories = EXCLUDED.categories,
        locations = EXCLUDED.locations,
        "minQty" = EXCLUDED."minQty",
        "optOut" = EXCLUDED."optOut",
        "updatedAt" = now()
    `;
    return { categories, locations, minQty, optOut };
  }

  if (action === "list_price_alerts") {
    return prisma.$queryRaw`
      SELECT id, "productId", "targetPaise", "gstBasis", active, "createdAt"
      FROM business_price_alert
      WHERE owner = ${owner}
      ORDER BY "createdAt" DESC
      LIMIT 50
    `;
  }

  if (action === "save_price_alert") {
    const productId = cleanStr(body.productId, 100);
    const targetPaise = Number(body.targetPaise);
    const gstBasis = body.gstBasis === "INCL_GST" ? "INCL_GST" : "EXCL_GST";
    if (!productId || !Number.isInteger(targetPaise) || targetPaise < 100) {
      throw new BadRequestException("Provide valid productId and targetPaise (>= 100).");
    }
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO business_price_alert (id, owner, "productId", "targetPaise", "gstBasis", active)
      VALUES (${id}, ${owner}, ${productId}, ${targetPaise}, ${gstBasis}, true)
    `;
    return prisma.$queryRaw`
      SELECT id, "productId", "targetPaise", "gstBasis", active, "createdAt"
      FROM business_price_alert WHERE owner = ${owner} ORDER BY "createdAt" DESC LIMIT 50
    `;
  }

  if (action === "delete_price_alert") {
    const id = cleanStr(body.id, 100);
    await prisma.$executeRaw`DELETE FROM business_price_alert WHERE id = ${id} AND owner = ${owner}`;
    return prisma.$queryRaw`
      SELECT id, "productId", "targetPaise", "gstBasis", active, "createdAt"
      FROM business_price_alert WHERE owner = ${owner} ORDER BY "createdAt" DESC LIMIT 50
    `;
  }

  if (action === "check_price_alerts") {
    const productId = cleanStr(body.productId, 100);
    if (!productId) {
      throw new BadRequestException("Provide a valid productId.");
    }
    const [prod] = await prisma.$queryRaw<
      Array<{ id: string; b2cPrice: number; listingDetails: Record<string, unknown> | null }>
    >`
      SELECT id, "b2cPrice"::float8 AS "b2cPrice", "listingDetails"
      FROM "Product"
      WHERE id = ${productId} AND "isApproved" = true AND NOT "isSuppressed"
      LIMIT 1
    `;
    if (!prod) {
      throw new NotFoundException("Approved product not found.");
    }
    const details = prod.listingDetails && typeof prod.listingDetails === "object" ? prod.listingDetails : {};
    const inclPaise =
      typeof details.inclusivePaise === "number" && Number.isFinite(details.inclusivePaise)
        ? Math.round(details.inclusivePaise)
        : Math.round((Number(prod.b2cPrice) || 0) * 100);
    const gstBps =
      typeof details.gstBasisPoints === "number" && Number.isFinite(details.gstBasisPoints)
        ? details.gstBasisPoints
        : 0;
    const exclPaise = gstBps > 0 ? Math.round((inclPaise * 10000) / (10000 + gstBps)) : inclPaise;
    return triggerPriceAlerts(prisma, prod.id, exclPaise, inclPaise);
  }

  throw new BadRequestException("Unsupported preference action.");
}

