import { staffIdleInterval } from "../admin/session-policy";
import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { Prisma } from "@prisma/client";
const secret = () => randomBytes(32).toString("hex");
const digest = (v: unknown) =>
  createHash("sha256")
    .update(typeof v === "string" ? v : "")
    .digest("hex");
export async function initRfq(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS rfq_access(account text PRIMARY KEY,code text UNIQUE,session text UNIQUE,expires timestamptz NOT NULL)`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS rfq_info(request text PRIMARY KEY,category text NOT NULL,unit text NOT NULL,details text NOT NULL,client_key text UNIQUE NOT NULL)`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS rfq_lead(request text NOT NULL REFERENCES rfq_info(request),seller text NOT NULL,term integer NOT NULL REFERENCES subscription_term(id),priority boolean NOT NULL,PRIMARY KEY(request,seller))`;
  await db.$executeRaw`CREATE INDEX IF NOT EXISTS rfq_term_usage ON rfq_lead(term)`;
  await db.$executeRaw`CREATE INDEX IF NOT EXISTS rfq_seller ON rfq_lead(seller)`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS rfq_offer(id serial PRIMARY KEY,request text NOT NULL,seller text NOT NULL,author text NOT NULL,price integer NOT NULL CHECK(price>0),created timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(request,seller) REFERENCES rfq_lead(request,seller))`;
  await db.$executeRaw`CREATE INDEX IF NOT EXISTS rfq_offer_thread ON rfq_offer(request,seller,id DESC)`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS rfq_po(id text PRIMARY KEY, request text NOT NULL UNIQUE REFERENCES rfq_info(request) ON DELETE CASCADE, buyer text NOT NULL, seller text NOT NULL, "offerId" int NOT NULL, "unitPricePaise" int NOT NULL, quantity int NOT NULL, "totalPaise" int NOT NULL, status text NOT NULL DEFAULT 'CONFIRMED', "createdAt" timestamptz NOT NULL DEFAULT now())`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS seller_lead_pref(owner text PRIMARY KEY, categories jsonb NOT NULL DEFAULT '[]'::jsonb, locations jsonb NOT NULL DEFAULT '[]'::jsonb, "minQty" int NOT NULL DEFAULT 1, "optOut" boolean NOT NULL DEFAULT false, "updatedAt" timestamptz NOT NULL DEFAULT now())`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS user_notification(id text PRIMARY KEY, recipient text NOT NULL, channel text NOT NULL, title text NOT NULL, body text NOT NULL, href text, "readAt" timestamptz, "createdAt" timestamptz NOT NULL DEFAULT now())`;
}
const verified = Prisma.sql`u."isActive" AND b."kycStatus"='APPROVED' AND b.gstin NOT ILIKE 'LOCAL-%' AND b.pan NOT ILIKE 'LOCAL-%' AND u.email NOT ILIKE '%.invalid'`;
const validSeller = Prisma.sql`EXISTS(SELECT 1 FROM seller_review s WHERE s.account=b.id AND s.state='Approved')`;
const termActive = Prisma.sql`t.cancelled IS NULL AND t.starts<=now() AND t.ends>now()`;
function field(value: unknown, max: number) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max)
    throw new BadRequestException("Check required fields and length.");
  return value.trim();
}
function price(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,8}(?:\.\d{1,2})?$/.test(value))
    throw new BadRequestException(
      "Enter an INR unit price with up to two decimals.",
    );
  const [whole, part = ""] = value.split(".");
  const amount = Number(whole) * 100 + Number(part.padEnd(2, "0"));
  if (amount < 1 || amount > 2147483647)
    throw new BadRequestException("Invalid unit price.");
  return amount;
}
export async function rfqAdmin(
  db: PrismaService,
  body: Record<string, unknown>,
  actor: string,
  root: boolean,
  ip: string,
  session: string,
) {
  return db.$transaction(async (tx) => {
    if (
      !(
        await tx.$queryRaw<
          { email: string }[]
        >`SELECT email FROM placee_staff WHERE session_hash=${session} AND email=${actor} AND status='Active' AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval FOR SHARE`
      ).length
    )
      throw new ForbiddenException();
    if (body.action === "queue") {
      const requests =
        await tx.$queryRaw`SELECT r.id,r.title,r.quantity,r.status,b."companyName" AS company,i.category,i.details,i.unit,(SELECT count(*)::int FROM rfq_lead WHERE request=r.id) AS matches FROM "RfqRequest" r JOIN rfq_info i ON i.request=r.id JOIN "BusinessAccount" b ON b.id=r."buyerId" ORDER BY (r.status='PENDING_ADMIN') DESC,r."createdAt" DESC LIMIT 100`;
      const accounts = root
        ? await tx.$queryRaw(
            Prisma.sql`SELECT b.id,b."companyName" AS name FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE ${verified} ORDER BY b."companyName" LIMIT 200`,
          )
        : [];
      return { requests, accounts, root };
    }
    const id = field(body.id, 128);
    const log = (event: string) =>
      tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${actor},${event},${id})`;
    if (body.action === "issue") {
      if (!root) throw new ForbiddenException();
      const code = secret();
      const n = await tx.$executeRaw(
        Prisma.sql`INSERT INTO rfq_access(account,code,expires) SELECT b.id,${digest(code)},now()+interval '10 minutes' FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE b.id=${id} AND ${verified} ON CONFLICT(account) DO UPDATE SET code=excluded.code,session=NULL,expires=excluded.expires`,
      );
      if (!n) throw new ForbiddenException();
      await log("Issued local RFQ access");
      return { code };
    }
    const [row] = await tx.$queryRaw<{ buyer: string; category: string; quantity: number; buyerCity: string }[]>(
      Prisma.sql`SELECT r."buyerId" AS buyer,i.category,r.quantity,COALESCE(b.city,'') AS "buyerCity" FROM "RfqRequest" r JOIN rfq_info i ON i.request=r.id JOIN "BusinessAccount" b ON b.id=r."buyerId" JOIN "User" u ON u.id=b."userId" WHERE r.id=${id} AND r.status='PENDING_ADMIN' AND ${verified} FOR UPDATE OF r`,
    );
    if (!row)
      throw new ConflictException("Request unavailable or already reviewed.");
    if (body.action === "reject") {
      await tx.$executeRaw`UPDATE "RfqRequest" SET status='REJECTED' WHERE id=${id}`;
      await log("RFQ rejected");
      return { ok: true };
    }
    const dispatchStart = Date.now();
    const candidates = await tx.$queryRaw<{ id: number }[]>(
      Prisma.sql`SELECT t.id FROM subscription_term t
        JOIN "BusinessAccount" b ON b.id=t.account
        JOIN "User" u ON u.id=b."userId"
        LEFT JOIN seller_lead_pref lp ON lp.owner=lower(u.email)
        WHERE b.id<>${row.buyer}
          AND ${verified}
          AND ${validSeller}
          AND ${termActive}
          AND t.leads>0
          AND COALESCE(lp."optOut", false) = false
          AND COALESCE(lp."minQty", 1) <= ${row.quantity}
          AND (
            jsonb_array_length(COALESCE(lp.categories, '[]'::jsonb)) = 0
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(lp.categories) c
              WHERE lower(trim(c)) = lower(trim(${row.category}))
            )
          )
          AND (
            jsonb_array_length(COALESCE(lp.locations, '[]'::jsonb)) = 0
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(lp.locations) loc
              WHERE lower(trim(loc)) = lower(trim(${row.buyerCity}))
            )
          )
          AND EXISTS(SELECT 1 FROM "Product" p WHERE p."sellerId"=b.id AND p.channel IN ('B2B','BOTH') AND p."isApproved" AND NOT p."isSuppressed" AND lower(trim(p.category))=lower(${row.category}))
        ORDER BY t.priority DESC, t.id ASC
        FOR UPDATE OF t`,
    );
    const inserted = await tx.$queryRaw<Array<{ seller: string; priority: boolean }>>`
      INSERT INTO rfq_lead(request,seller,term,priority)
      SELECT ${id},t.account,t.id,t.priority
      FROM subscription_term t
      WHERE t.id=ANY(${candidates.map((c) => c.id)}::int[])
        AND t.leads>(SELECT count(*) FROM rfq_lead WHERE term=t.id)
      ON CONFLICT DO NOTHING
      RETURNING seller, priority
    `;
    if (!inserted.length)
      throw new ConflictException(
        "No eligible supplier has lead capacity or matches preferences. This request remains pending.",
      );
    // B5: Priority-ordered in-app notifications (idempotent per newly inserted lead)
    const ordered = [...inserted].sort((a, b) => Number(b.priority) - Number(a.priority));
    let priorityCount = 0;
    for (const match of ordered) {
      if (match.priority) priorityCount++;
      const [owner] = await tx.$queryRaw<Array<{ email: string }>>`
        SELECT lower(u.email) AS email FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE b.id=${match.seller} LIMIT 1
      `;
      if (owner?.email) {
        await tx.$executeRaw`
          INSERT INTO user_notification (id, recipient, channel, title, body, href)
          VALUES (
            ${randomUUID()},
            ${owner.email},
            ${match.priority ? "RFQ_PRIORITY" : "RFQ_MATCH"},
            ${match.priority ? "Priority RFQ Match" : "New RFQ Match"},
            ${`Category: ${row.category} • Qty: ${row.quantity}. Review and submit quotation.`},
            '/rfq'
          )
        `;
      }
    }
    const dispatchMs = Date.now() - dispatchStart;
    await tx.$executeRaw`UPDATE "RfqRequest" SET status='OPEN' WHERE id=${id}`;
    await log(`RFQ released to ${inserted.length} suppliers (${priorityCount} priority, ${dispatchMs}ms)`);
    return { count: inserted.length, priorityCount, dispatchMs };
  });
}

export async function rfqBusiness(
  db: PrismaService,
  body: Record<string, unknown>,
) {
  return db.$transaction(async (tx) => {
    const connecting = body.action === "connect";
    const [account] = await tx.$queryRaw<{ id: string; name: string }[]>(
      Prisma.sql`SELECT b.id,b."companyName" AS name FROM rfq_access a JOIN "BusinessAccount" b ON b.id=a.account JOIN "User" u ON u.id=b."userId" WHERE ${connecting ? Prisma.sql`a.code=${digest(body.code)}` : Prisma.sql`a.session=${digest(body.session)}`} AND a.expires>now() AND ${verified} FOR UPDATE OF a`,
    );
    if (!account)
      throw new UnauthorizedException(
        "Connect a verified business using a fresh local code.",
      );
    const me = account.id;
    if (connecting) {
      const session = secret();
      await tx.$executeRaw`UPDATE rfq_access SET code=NULL,session=${digest(session)},expires=now()+interval '1 hour' WHERE account=${me}`;
      return { session, name: account.name };
    }
    if (body.action === "disconnect") {
      await tx.$executeRaw`UPDATE rfq_access SET session=NULL WHERE account=${me}`;
      return { ok: true };
    }
    if (body.action === "create") {
      const items = body.items === undefined ? [body] : body.items;
      if (!Array.isArray(items) || items.length < 1 || items.length > 49)
        throw new BadRequestException("Add 1 to 49 items.");
      // Enforce monthly RFQ allowance from active subscription_term (-1 = Unlimited)
      const [subTerm] = await tx.$queryRaw<Array<{ starts: Date; rfqLimit: number | null }>>`
        SELECT starts, "rfqLimit" FROM subscription_term
        WHERE account = ${me} AND cancelled IS NULL AND starts <= now() AND ends > now()
        ORDER BY id DESC LIMIT 1
      `;
      if (subTerm && subTerm.rfqLimit !== null && subTerm.rfqLimit >= 0) {
        const cycleMs = 30 * 24 * 3600 * 1000;
        const baseMs = new Date(subTerm.starts).getTime();
        const cycleIdx = Math.max(0, Math.floor((Date.now() - baseMs) / cycleMs));
        const cycleStart = new Date(baseMs + cycleIdx * cycleMs);
        const [usedRow] = await tx.$queryRaw<Array<{ c: number }>>`
          SELECT count(*)::int AS c FROM "RfqRequest"
          WHERE "buyerId" = ${me} AND "createdAt" >= ${cycleStart}
        `;
        if ((usedRow?.c ?? 0) + items.length > subTerm.rfqLimit) {
          throw new ForbiddenException(`Monthly RFQ limit (${subTerm.rfqLimit}) reached for your current plan.`);
        }
      }
      const ids: string[] = [];
      for (const [index, item] of items.entries()) {
        if (!item || typeof item !== "object") throw new BadRequestException();
        const title = field(item.title, 150),
          category = field(item.category, 150),
          unit = field(item.unit, 30),
          details = field(item.details, 2500),
          quantity = item.quantity;
        if (
          typeof quantity !== "number" ||
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          quantity > 2147483647
        )
          throw new BadRequestException("Enter a positive whole quantity.");
        const key = me + ":" + field(body.key, 64) + ":" + index;
        const [prior] = await tx.$queryRaw<
          { request: string }[]
        >`SELECT request FROM rfq_info WHERE client_key=${key}`;
        if (prior) {
          ids.push(prior.request);
          continue;
        }
        const id = randomUUID();
        await tx.$executeRaw`INSERT INTO "RfqRequest"(id,"buyerId",title,quantity,"targetValue",status,"createdAt") VALUES(${id},${me},${title},${quantity},${price(item.price)},'PENDING_ADMIN',now())`;
        await tx.$executeRaw`INSERT INTO rfq_info(request,category,unit,details,client_key) VALUES(${id},${category},${unit},${details},${key})`;
        ids.push(id);
      }
      return { id: ids[0], count: ids.length };
    }
    const available = Prisma.sql`EXISTS(SELECT 1 FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" JOIN subscription_term t ON t.account=b.id WHERE b.id=l.seller AND ${verified} AND ${validSeller} AND ${termActive}) AND EXISTS(SELECT 1 FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE b.id=r."buyerId" AND ${verified})`;
    if (body.action === "inbox") {
      const requests =
        await tx.$queryRaw`SELECT r.id,r.title,r.status,r.quantity,i.unit,i.category FROM "RfqRequest" r JOIN rfq_info i ON i.request=r.id WHERE r."buyerId"=${me} ORDER BY r."createdAt" DESC LIMIT 100`;
      const threads =
        await tx.$queryRaw(Prisma.sql`SELECT r.id,r.title,r.quantity,i.category,i.unit,i.details,r."targetValue" AS target,l.seller,l.priority,r."buyerId"=${me} AS buying,coalesce(o.id,0) AS revision,o.price,o.author=${me} AS mine,CASE WHEN r."buyerId"=${me} THEN s."companyName" ELSE 'Buyer' END AS party,
coalesce((SELECT jsonb_agg(jsonb_build_object('id',h.id,'price',h.price,'mine',h.author=${me},'created',h.created) ORDER BY h.id ASC) FROM rfq_offer h WHERE h.request=r.id AND h.seller=l.seller),'[]'::jsonb) AS history
FROM rfq_lead l JOIN "RfqRequest" r ON r.id=l.request JOIN rfq_info i ON i.request=r.id JOIN "BusinessAccount" s ON s.id=l.seller LEFT JOIN LATERAL (SELECT * FROM rfq_offer WHERE request=r.id AND seller=l.seller ORDER BY id DESC LIMIT 1)o ON true
WHERE (l.seller=${me} OR (r."buyerId"=${me} AND o.id IS NOT NULL)) AND r.status='OPEN' AND ${available}
ORDER BY o.created DESC NULLS FIRST,r."createdAt" DESC LIMIT 100`);
      const purchaseOrders = await tx.$queryRaw`
        SELECT p.id, p.request, r.title, i.unit, p."unitPricePaise", p.quantity, p."totalPaise", p.status, p."createdAt",
          p.buyer = ${me} AS buying,
          CASE WHEN p.buyer = ${me} THEN s."companyName" ELSE b."companyName" END AS party
        FROM rfq_po p
        JOIN "RfqRequest" r ON r.id = p.request
        JOIN rfq_info i ON i.request = p.request
        JOIN "BusinessAccount" s ON s.id = p.seller
        JOIN "BusinessAccount" b ON b.id = p.buyer
        WHERE p.buyer = ${me} OR p.seller = ${me}
        ORDER BY p."createdAt" DESC
        LIMIT 50
      `;
      const [term] = await tx.$queryRaw<
        { priority: boolean; remaining: number }[]
      >(
        Prisma.sql`SELECT t.priority, greatest(0,t.leads-(SELECT count(*)::int FROM rfq_lead WHERE term=t.id)) AS remaining FROM subscription_term t JOIN "BusinessAccount" b ON b.id=t.account WHERE t.account=${me} AND ${termActive} AND ${validSeller} ORDER BY t.id DESC LIMIT 1`,
      );
      return { requests, threads, purchaseOrders, term: term ?? null };
    }
    if (body.action === "accept") {
      const id = field(body.id, 128),
        seller = field(body.seller, 128);
      const [lead] = await tx.$queryRaw<{ buyer: string; quantity: number }[]>(
        Prisma.sql`SELECT r."buyerId" AS buyer, r.quantity FROM rfq_lead l JOIN "RfqRequest" r ON r.id=l.request WHERE l.request=${id} AND l.seller=${seller} AND r."buyerId"=${me} AND r.status='OPEN' AND ${available} FOR UPDATE OF l`,
      );
      if (!lead) throw new ForbiddenException();
      const [latest] = await tx.$queryRaw<
        { id: number; author: string; price: number }[]
      >`SELECT id,author,price FROM rfq_offer WHERE request=${id} AND seller=${seller} ORDER BY id DESC LIMIT 1`;
      if (!latest || latest.id !== body.revision || latest.author === me) {
        throw new ConflictException("Wait for seller quote or refresh before accepting.");
      }
      const poId = "PO-" + randomUUID().slice(0, 8).toUpperCase();
      const totalPaise = latest.price * Math.max(1, lead.quantity);
      await tx.$executeRaw`INSERT INTO rfq_po(id,request,buyer,seller,"offerId","unitPricePaise",quantity,"totalPaise",status) VALUES(${poId},${id},${me},${seller},${latest.id},${latest.price},${lead.quantity},${totalPaise},'CONFIRMED')`;
      await tx.$executeRaw`UPDATE "RfqRequest" SET status='CLOSED' WHERE id=${id}`;
      return { ok: true, poId, totalPaise };
    }
    if (body.action === "po_status") {
      const poId = field(body.poId, 64);
      const nextStatus = field(body.status, 32);
      const rules: Record<string, { next: string; role: "seller" | "buyer" }> = {
        CONFIRMED: { next: "PROCESSING", role: "seller" },
        PROCESSING: { next: "DISPATCHED", role: "seller" },
        DISPATCHED: { next: "DELIVERED", role: "buyer" },
      };
      const [po] = await tx.$queryRaw<
        Array<{ id: string; buyer: string; seller: string; status: string }>
      >`SELECT id, buyer, seller, status FROM rfq_po WHERE id=${poId} FOR UPDATE`;
      if (!po) throw new NotFoundException("Purchase order not found.");
      const rule = rules[po.status];
      if (!rule || rule.next !== nextStatus) {
        throw new ConflictException("Invalid purchase order status transition.");
      }
      const allowedActor = rule.role === "seller" ? po.seller : po.buyer;
      if (me !== allowedActor) {
        throw new ForbiddenException("Only the authorized party can update this PO status.");
      }
      await tx.$executeRaw`UPDATE rfq_po SET status=${nextStatus} WHERE id=${poId}`;
      return { ok: true, poId, status: nextStatus };
    }
    if (body.action !== "offer") throw new BadRequestException();
    const id = field(body.id, 128),
      seller = field(body.seller, 128);
    const [lead] = await tx.$queryRaw<{ buyer: string }[]>(
      Prisma.sql`SELECT r."buyerId" AS buyer FROM rfq_lead l JOIN "RfqRequest" r ON r.id=l.request WHERE l.request=${id} AND l.seller=${seller} AND (l.seller=${me} OR r."buyerId"=${me}) AND r.status='OPEN' AND ${available} FOR UPDATE OF l`,
    );
    if (!lead) throw new ForbiddenException();
    const [latest] = await tx.$queryRaw<
      { id: number; author: string }[]
    >`SELECT id,author FROM rfq_offer WHERE request=${id} AND seller=${seller} ORDER BY id DESC LIMIT 1`;
    if (
      (latest?.id ?? 0) !== body.revision ||
      latest?.author === me ||
      (!latest && me !== seller)
    )
      throw new ConflictException(
        "Wait for the other party or refresh the quote.",
      );
    await tx.$executeRaw`INSERT INTO rfq_offer(request,seller,author,price) VALUES(${id},${seller},${me},${price(body.price)})`;
    return { ok: true };
  });
}
