import { staffIdleInterval } from "./session-policy";
import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";

export function customerAccess(user: {
  role: string;
  department: string;
  limited: boolean;
  tasksOnly: boolean;
  duties: string[] | null;
}) {
  return (
    user.role === "Super Admin" ||
    (!user.tasksOnly &&
      !user.limited &&
      user.department === "Customers" &&
      user.role === "Manager" &&
      !!user.duties?.includes("Account changes"))
  );
}

const buyer = Prisma.sql`u.role::text IN ('B2C_BUYER','B2B_BUYER') OR (u.role::text='SELLER' AND EXISTS(SELECT 1 FROM "Order" x WHERE x."buyerId"=u.id))`;
const channel = Prisma.sql`CASE WHEN o.channel::text='B2B' THEN 'Business B2B' WHEN r.receipt->>'storefront' IN ('Retail','Business B2C') THEN r.receipt->>'storefront' ELSE 'Unattributed' END`;
const orders = Prisma.sql`FROM "Order" o LEFT JOIN "CheckoutReceipt" r ON r."orderId"=o.id`;

export async function customers(
  db: PrismaService,
  b: Record<string, unknown>,
  root: boolean,
  actor: string,
) {
  if (b.action === "customerOrders") {
    if (
      typeof b.customer !== "string" ||
      !b.customer ||
      b.customer.length > 128
    )
      throw new BadRequestException();
    return db.$queryRaw(
      Prisma.sql`SELECT o.id,o."createdAt",o.status::text AS status,${channel} AS channel ${orders} JOIN "User" u ON u.id=o."buyerId" WHERE u.id=${b.customer} AND (${buyer}) ORDER BY o."createdAt" DESC,o.id DESC LIMIT 10`,
    );
  }
  const { search = "", store = "All", status = "All", page = 1 } = b;
  if (
    typeof search !== "string" ||
    search.length > 80 ||
    typeof page !== "number" ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100000 ||
    !["All", "Retail", "Business B2C", "Business B2B", "Unattributed"].includes(
      String(store),
    ) ||
    typeof store !== "string" ||
    typeof status !== "string" ||
    !["All", "Active", "Inactive", "Pending"].includes(status)
  )
    throw new BadRequestException("Check customer filters.");
  const query = search.trim();
  const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
WITH matches AS (
SELECT u.id,u.name,u."isActive", (u.role::text IN ('B2C_BUYER','B2B_BUYER') AND NOT EXISTS(SELECT 1 FROM "BusinessAccount" ba WHERE ba."userId"=u.id)) AS eligible, c.id AS request,c.reason,c.active AS desired,${root} AS "canReject",(${root} AND c.maker<>${actor}) AS "canDecide",u."createdAt",u.email LIKE '%.invalid' AS demo
FROM "User" u LEFT JOIN customer_change c ON c.customer=u.id AND c.state='Pending' WHERE (${buyer})
${query ? Prisma.sql`AND (strpos(lower(u.name),lower(${query}))>0 OR u.id=${query})` : Prisma.empty}
${status === "Pending" ? Prisma.sql`AND c.id IS NOT NULL` : status === "All" ? Prisma.empty : Prisma.sql`AND u."isActive"=${status === "Active"}`}
${store === "All" ? Prisma.empty : Prisma.sql`AND EXISTS(SELECT 1 ${orders} WHERE o."buyerId"=u.id AND ${channel}=${store})`}
ORDER BY u."createdAt" DESC,u.id LIMIT 21 OFFSET ${(page - 1) * 20}
)
SELECT m.*, count(o.id)::int AS total,count(*) FILTER(WHERE ${channel}='Retail')::int AS retail,
count(*) FILTER(WHERE ${channel}='Business B2C')::int AS business,
count(*) FILTER(WHERE ${channel}='Business B2B')::int AS bulk,max(o."createdAt") AS latest
FROM matches m LEFT JOIN "Order" o ON o."buyerId"=m.id LEFT JOIN "CheckoutReceipt" r ON r."orderId"=o.id
GROUP BY m.id,m.name,m."isActive",m."createdAt",m.demo,m.eligible,m.request,m.reason,m.desired,m."canReject",m."canDecide" ORDER BY m."createdAt" DESC,m.id`);
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}

export async function initCustomerChanges(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS customer_change(id serial primary key,customer text NOT NULL,active boolean NOT NULL,reason text NOT NULL,maker text NOT NULL,created timestamptz DEFAULT now(),state text NOT NULL DEFAULT 'Pending',checker text,decided timestamptz)`;
  await db.$executeRaw`CREATE UNIQUE INDEX IF NOT EXISTS customer_pending ON customer_change(customer) WHERE state='Pending'`;
}
export async function changeCustomer(
  db: PrismaService,
  b: Record<string, unknown>,
  actor: string,
  session: string,
  ip: string,
) {
  const { customer, active, reason, action, request } = b;
  if (typeof customer !== "string" || !customer || customer.length > 128)
    throw new BadRequestException();
  return db.$transaction(async (tx) => {
    const [staff] = await tx.$queryRaw<
      { role: string }[]
    >`SELECT role FROM placee_staff WHERE email=${actor} AND session_hash=${session} AND status='Active' AND NOT temporary AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval FOR SHARE`;
    if (!staff) throw new ForbiddenException();
    const [account] = await tx.$queryRaw<
      { isActive: boolean; eligible: boolean }[]
    >`SELECT "isActive",(role::text IN ('B2C_BUYER','B2B_BUYER') AND NOT EXISTS(SELECT 1 FROM "BusinessAccount" WHERE "userId"=u.id)) AS eligible FROM "User" u WHERE u.id=${customer} FOR UPDATE`;
    if (!account) throw new ForbiddenException();
    let event: string;
    if (action === "requestCustomerChange") {
      if (!account.eligible) throw new ForbiddenException();
      if (
        typeof active !== "boolean" ||
        typeof reason !== "string" ||
        !(
          active
            ? ["Customer request", "Review cleared"]
            : ["Account security", "Customer request", "Policy review"]
        ).includes(reason)
      )
        throw new BadRequestException("Choose a reason.");
      if (account.isActive === active)
        throw new ConflictException("Account status changed. Refresh.");
      const [created] = await tx.$queryRaw<
        { id: number }[]
      >`INSERT INTO customer_change(customer,active,reason,maker) VALUES(${customer},${active},${reason},${actor}) ON CONFLICT DO NOTHING RETURNING id`;
      if (!created)
        throw new ConflictException("A request is already pending.");
      event =
        "Requested " +
        (active ? "reactivation" : "suspension") +
        " #" +
        created.id +
        " / " +
        reason;
    } else {
      if (
        staff.role !== "Super Admin" ||
        typeof request !== "number" ||
        !Number.isSafeInteger(request)
      )
        throw new ForbiddenException();
      const approve = action === "approveCustomerChange";
      const [decision] = await tx.$queryRaw<
        { active: boolean }[]
      >`UPDATE customer_change SET state=${approve ? "Approved" : "Rejected"},checker=${actor},decided=now() WHERE id=${request} AND customer=${customer} AND state='Pending' AND (maker<>${actor} OR NOT ${approve}) RETURNING active`;
      if (!decision)
        throw new ForbiddenException(
          "Request unavailable or self-approval blocked.",
        );
      if (approve) {
        if (!account.eligible || account.isActive === decision.active)
          throw new ConflictException(
            "Account changed. Reject this request and review again.",
          );
        await tx.$executeRaw`UPDATE "User" SET "isActive"=${decision.active},"updatedAt"=now() WHERE id=${customer}`;
      }
      event =
        (approve ? "Approved " : "Rejected ") +
        (decision.active ? "reactivation" : "suspension") +
        " #" +
        request;
    }
    await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${actor},${event},${"Customer " + customer})`;
    return { ok: true };
  });
}
