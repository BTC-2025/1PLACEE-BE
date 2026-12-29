import { NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";

export async function initNotificationTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS user_notification (
      id TEXT PRIMARY KEY,
      recipient TEXT NOT NULL,
      channel TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      href TEXT,
      "readAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_user_notification_recipient ON user_notification (recipient, "createdAt" DESC)
  `);
}

export async function pushNotification(
  prisma: Pick<PrismaService, "$executeRaw">,
  input: { recipient: string; channel: string; title: string; body: string; href?: string },
) {
  const id = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO user_notification (id, recipient, channel, title, body, href)
    VALUES (${id}, ${input.recipient}, ${input.channel}, ${input.title}, ${input.body}, ${input.href || null})
  `;
  return { id };
}

export async function listNotifications(prisma: PrismaService, recipient: string) {
  return prisma.$queryRaw`
    SELECT id, channel, title, body, href, "readAt", "createdAt"
    FROM user_notification
    WHERE recipient = ${recipient}
    ORDER BY "createdAt" DESC
    LIMIT 30
  `;
}

export async function markNotificationRead(prisma: PrismaService, recipient: string, id: string) {
  const updated = await prisma.$executeRaw`
    UPDATE user_notification
    SET "readAt" = now()
    WHERE id = ${id} AND recipient = ${recipient} AND "readAt" IS NULL
  `;
  if (!updated) throw new NotFoundException("Notification not found.");
  return { ok: true, id };
}

const rateBuckets = new Map<string, number[]>();

export function checkRateLimit(key: string, maxPerMinute: number, now = Date.now()): boolean {
  const windowStart = now - 60_000;
  const recent = (rateBuckets.get(key) || []).filter((t) => t > windowStart);
  if (recent.length >= maxPerMinute) {
    rateBuckets.set(key, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return true;
}

export async function getOperationalAnalytics(prisma: PrismaService) {
  const [products] = await prisma.$queryRaw<
    Array<{ total: number; approved: number; suppressed: number }>
  >`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE "isApproved" AND NOT "isSuppressed")::int AS approved,
      count(*) FILTER (WHERE "isSuppressed")::int AS suppressed
    FROM "Product"
  `;
  const [reviews] = await prisma.$queryRaw<
    Array<{ pendingReview: number; changesRequested: number }>
  >`
    SELECT count(*) FILTER (WHERE status = 'PENDING_REVIEW')::int AS "pendingReview",
      count(*) FILTER (WHERE status = 'CHANGES_REQUESTED')::int AS "changesRequested"
    FROM product_review
  `.catch(() => [{ pendingReview: 0, changesRequested: 0 }]);
  const [orders] = await prisma.$queryRaw<
    Array<{ totalB2C: number; cancelledB2C: number; deliveredB2C: number }>
  >`
    SELECT count(*)::int AS "totalB2C",
      count(*) FILTER (WHERE status::text = 'CANCELLED')::int AS "cancelledB2C",
      count(*) FILTER (WHERE status::text = 'DELIVERED')::int AS "deliveredB2C"
    FROM "Order"
  `;
  const [b2b] = await prisma.$queryRaw<Array<{ totalB2BPO: number }>>`
    SELECT count(*)::int AS "totalB2BPO" FROM rfq_po
  `.catch(() => [{ totalB2BPO: 0 }]);
  const [payments] = await prisma.$queryRaw<
    Array<{ capturedCount: number; capturedPaise: number }>
  >`
    SELECT count(*) FILTER (WHERE status = 'CAPTURED')::int AS "capturedCount",
      COALESCE(sum("amountPaise") FILTER (WHERE status = 'CAPTURED'), 0)::int AS "capturedPaise"
    FROM payment_transaction
  `.catch(() => [{ capturedCount: 0, capturedPaise: 0 }]);
  const [settlements] = await prisma.$queryRaw<
    Array<{ draftCount: number; paidOrQueuedCount: number }>
  >`
    SELECT count(*) FILTER (WHERE status = 'DRAFT')::int AS "draftCount",
      count(*) FILTER (WHERE status IN ('QUEUED', 'PAID'))::int AS "paidOrQueuedCount"
    FROM settlement_payout
  `.catch(() => [{ draftCount: 0, paidOrQueuedCount: 0 }]);
  const [security] = await prisma.$queryRaw<Array<{ failedLogins24h: number }>>`
    SELECT count(*) FILTER (WHERE event ILIKE '%failed%' AND created > now() - interval '24 hours')::int AS "failedLogins24h"
    FROM placee_staff_events
  `.catch(() => [{ failedLogins24h: 0 }]);

  return {
    products: { ...products, ...reviews },
    orders: { ...orders, ...b2b },
    payments,
    settlements,
    security,
  };
}


export async function getDepartmentWorkspaceData(prisma: PrismaService, department: string) {
  if (department === "Marketing") {
    const campaigns = await prisma.$queryRaw`
      SELECT c.id, c.kind, c.label, c.terms, c.expires, c.approved, p.title AS "productTitle"
      FROM "StoreCampaign" c
      JOIN "Product" p ON p.id = c."productId"
      ORDER BY c.expires DESC
      LIMIT 50
    `.catch(() => []);
    const sections = await prisma.$queryRaw`
      SELECT id, slot, title, channel, "isSponsored", "isActive"
      FROM homepage_section
      ORDER BY "sortOrder" ASC
      LIMIT 30
    `.catch(() => []);
    return { department, campaigns, sections };
  }

  if (department === "Warehouse") {
    const [counts] = await prisma.$queryRaw<
      Array<{ newOrders: number; packed: number; shipped: number }>
    >`
      SELECT count(*) FILTER (WHERE status::text = 'NEW_ORDER')::int AS "newOrders",
        count(*) FILTER (WHERE status::text = 'PACKED')::int AS packed,
        count(*) FILTER (WHERE status::text = 'SHIPPED')::int AS shipped
      FROM "Order"
    `;
    const queue = await prisma.$queryRaw`
      SELECT o.id AS "orderId", o.status::text AS status, o."createdAt", s.awb, s.status AS "shipmentStatus"
      FROM "Order" o
      LEFT JOIN shipment_tracking s ON s."orderId" = o.id
      WHERE o.status::text IN ('NEW_ORDER', 'PACKED', 'SHIPPED')
      ORDER BY o."createdAt" DESC
      LIMIT 40
    `.catch(() => []);
    const inventory = await prisma.$queryRaw`
      SELECT id, title, stock, channel::text AS channel
      FROM "Product"
      ORDER BY stock ASC, id ASC
      LIMIT 30
    `.catch(() => []);
    return { department, counts, queue, inventory };
  }

  if (department === "Trust") {
    const flaggedListings = await prisma.$queryRaw`
      SELECT r."productId", p.title, r.status, r.revision, r.reasons, r."updatedAt"
      FROM product_review r
      JOIN "Product" p ON p.id = r."productId"
      WHERE r.status IN ('CHANGES_REQUESTED', 'REJECTED', 'SUPPRESSED')
      ORDER BY r."updatedAt" DESC
      LIMIT 40
    `.catch(() => []);
    const suspendedSellers = await prisma.$queryRaw`
      SELECT s.account, b."companyName", s.state, s.reason, s.updated
      FROM seller_review s
      JOIN "BusinessAccount" b ON b.id = s.account
      WHERE s.state IN ('Suspended', 'Rejected')
      ORDER BY s.updated DESC
      LIMIT 30
    `.catch(() => []);
    return { department, flaggedListings, suspendedSellers };
  }

  if (department === "ITSecurity") {
    const events = await prisma.$queryRaw`
      SELECT created, ip, actor, event, target
      FROM placee_staff_events
      ORDER BY created DESC
      LIMIT 40
    `.catch(() => []);
    const [sessions] = await prisma.$queryRaw<Array<{ activeBizSessions: number }>>`
      SELECT count(*) FILTER (WHERE "expiresAt" > now())::int AS "activeBizSessions"
      FROM business_session
    `.catch(() => [{ activeBizSessions: 0 }]);
    const activeStaffSessions = await prisma.$queryRaw`
      SELECT email, name, department, role, login_ip AS "loginIp", last_activity AS "lastActivity"
      FROM placee_staff
      WHERE status = 'Active'
        AND session_hash IS NOT NULL
        AND expires > now()
        AND last_activity > now() - interval '15 minutes'
      ORDER BY last_activity DESC
      LIMIT 30
    `.catch(() => []);
    return {
      department,
      events,
      activeBizSessions: sessions?.activeBizSessions ?? 0,
      activeStaffSessions,
      controls: {
        rateLimiting: true,
        securityHeaders: true,
        hmacWebhooks: true,
        staffMfaSupported: true,
      },
    };
  }

  if (department === "Administration") {
    const [deptSummary, lockedAccounts, tempApprovals, workSummary, recentPolicyEvents] =
      await Promise.all([
        prisma.$queryRaw`
          SELECT department,
            count(*)::int AS total,
            count(*) FILTER (WHERE status = 'Active')::int AS active,
            count(*) FILTER (WHERE status = 'Suspended')::int AS suspended,
            count(*) FILTER (WHERE temporary = true AND status = 'Active')::int AS "tempPasswordDue",
            count(*) FILTER (WHERE status = 'Active' AND session_hash IS NOT NULL AND expires > now() AND last_activity > now() - interval '15 minutes')::int AS online
          FROM placee_staff
          WHERE status <> 'Deleted'
          GROUP BY department
          ORDER BY department ASC
        `.catch(() => []),
        prisma.$queryRaw`
          SELECT email, name, department, role, failures, blocked
          FROM placee_staff
          WHERE (blocked > now() OR failures > 0) AND status <> 'Deleted'
          ORDER BY blocked DESC NULLS LAST, failures DESC
          LIMIT 20
        `.catch(() => []),
        prisma.$queryRaw`
          SELECT email, name, department, role, approval_until AS "approvalUntil"
          FROM placee_staff
          WHERE approval_until > now() AND status = 'Active'
          ORDER BY approval_until ASC
          LIMIT 20
        `.catch(() => []),
        prisma.$queryRaw`
          SELECT duty, stage, count(*)::int AS count
          FROM placee_work
          WHERE department = 'Administration' AND archived_at IS NULL
          GROUP BY duty, stage
          ORDER BY duty ASC, stage ASC
        `.catch(() => []),
        prisma.$queryRaw`
          SELECT created, actor, event, target
          FROM placee_staff_events
          WHERE event IN ('save', 'revoke', 'createDivision', 'blocked login', 'failed login', 'Authenticator enabled')
             OR event LIKE 'Assigned Administration%'
             OR event LIKE 'Administration%'
          ORDER BY id DESC
          LIMIT 20
        `.catch(() => []),
      ]);

    return {
      department,
      deptSummary,
      lockedAccounts,
      tempApprovals,
      workSummary,
      recentPolicyEvents,
    };
  }

  return { department };
}
