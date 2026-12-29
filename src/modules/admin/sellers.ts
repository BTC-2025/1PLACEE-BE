import { staffIdleInterval } from "./session-policy";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";

export async function initSellers(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS seller_review(account text PRIMARY KEY,state text NOT NULL,revision integer NOT NULL,reason text NOT NULL,reviewer text NOT NULL,updated timestamptz NOT NULL DEFAULT now())`;
}
const demo = Prisma.sql`(b.gstin ILIKE 'LOCAL-%' OR b.pan ILIKE 'LOCAL-%' OR u.email ILIKE '%.invalid')`;
const candidate = Prisma.sql`(u.role::text='SELLER' OR EXISTS(SELECT 1 FROM "Product" owned WHERE owned."sellerId"=b.id))`;
// Queries using this predicate join BusinessAccount as b and User as u.
export function eligibleSeller() {
  const local =
    process.env.NODE_ENV !== "production" &&
    process.env.LOCAL_CATALOG_PUBLISH === "true";
  return Prisma.sql`(u."isActive" AND ((${local} AND b.gstin LIKE 'LOCAL-%' AND b.pan='LOCAL-DEMO' AND u.email LIKE '%.invalid') OR (NOT ${demo} AND b."kycStatus"='APPROVED' AND EXISTS(SELECT 1 FROM seller_review sr WHERE sr.account=b.id AND sr.state='Approved'))))`;
}
type Actor = {
  email: string;
  role: string;
  department: string;
  tasksOnly: boolean;
  limited: boolean;
  duties: string[] | null;
};
export function sellerAccess(u: Actor) {
  return (
    u.role === "Super Admin" ||
    (!u.tasksOnly &&
      !u.limited &&
      u.role === "Manager" &&
      u.department === "Seller" &&
      !!u.duties?.includes("Registration"))
  );
}
const reasons = [
  "Registration incomplete",
  "Business details mismatch",
  "Policy review",
  "Seller request",
];
export async function sellers(
  db: PrismaService,
  u: Actor,
  session: string,
  ip: string,
  b: Record<string, unknown>,
) {
  if (!sellerAccess(u)) throw new ForbiddenException();
  if (b.action === "sellers") {
    const { search = "", status = "All", page = 1 } = b;
    if (
      typeof search !== "string" ||
      search.length > 80 ||
      typeof status !== "string" ||
      !["All", "Pending", "Approved", "Rejected", "Suspended"].includes(
        status,
      ) ||
      typeof page !== "number" ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000
    )
      throw new BadRequestException();
    const rows = await db.$queryRaw<
      { id: string }[]
    >(Prisma.sql`SELECT b.id,b."companyName" AS name,b.city,b."kycStatus"::text AS kyc,b.xmin::text AS version,u."isActive" AS active,
${demo} AS demo,${eligibleSeller()} AS eligible,coalesce(s.state,'Pending') AS state,coalesce(s.revision,0) AS revision,s.reason,
(SELECT count(*)::int FROM "Product" p WHERE p."sellerId"=b.id) AS products
FROM "BusinessAccount" b JOIN "User" u ON b."userId"=u.id LEFT JOIN seller_review s ON s.account=b.id
WHERE ${candidate} AND (${status}='All' OR coalesce(s.state,'Pending')=${status})
AND (b.id=${search.trim()} OR strpos(lower(b."companyName"),lower(${search.trim()}))>0)
ORDER BY ${demo},s.updated DESC NULLS FIRST,b.id LIMIT 21 OFFSET ${(page - 1) * 20}`);
    return { rows: rows.slice(0, 20), more: rows.length > 20, reasons };
  }
  const { id, state, version, revision, reason } = b;
  if (
    typeof id !== "string" ||
    !id ||
    id.length > 128 ||
    typeof state !== "string" ||
    !["Pending", "Approved", "Rejected", "Suspended"].includes(state) ||
    !Number.isInteger(revision) ||
    typeof version !== "string"
  )
    throw new BadRequestException();
  const note =
    state === "Approved"
      ? "Registration reviewed"
      : state === "Pending"
        ? "Reopened for review"
        : reason;
  if (
    typeof note !== "string" ||
    (["Suspended", "Rejected"].includes(state) && !reasons.includes(note))
  )
    throw new BadRequestException("Choose a reason.");
  return db.$transaction(async (tx) => {
    if (
      !(
        await tx.$queryRaw<
          any[]
        >`SELECT 1 FROM placee_staff WHERE email=${u.email} AND session_hash=${session} AND status='Active' AND NOT temporary AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval FOR SHARE`
      ).length
    )
      throw new ForbiddenException();
    const [account] = await tx.$queryRaw<
      { version: string; kyc: string; active: boolean }[]
    >(
      Prisma.sql`SELECT b.xmin::text AS version,b."kycStatus"::text AS kyc,u."isActive" AS active FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE b.id=${id} AND NOT ${demo} AND ${candidate} FOR UPDATE OF b,u`,
    );
    if (!account) throw new ForbiddenException();
    const [prior] = await tx.$queryRaw<
      { state: string; revision: number }[]
    >`SELECT state,revision FROM seller_review WHERE account=${id} FOR UPDATE`;
    const previous = prior?.state ?? "Pending";
    if (version !== account.version || revision !== (prior?.revision ?? 0))
      throw new ConflictException("Record changed. Refresh the queue.");
    const allowed =
      previous === "Pending"
        ? ["Approved", "Rejected"]
        : previous === "Approved"
          ? ["Suspended"]
          : ["Pending"];
    if (!allowed.includes(state))
      throw new BadRequestException("Invalid status change.");
    if (
      state === "Approved" &&
      (!account.active || account.kyc !== "APPROVED" || b.checked !== true)
    )
      throw new ForbiddenException(
        "Confirm registration after active account and KYC checks.",
      );
    await tx.$executeRaw`INSERT INTO seller_review(account,state,revision,reason,reviewer) VALUES(${id},${state},1,${note},${u.email}) ON CONFLICT(account) DO UPDATE SET state=excluded.state,revision=seller_review.revision+1,reason=excluded.reason,reviewer=excluded.reviewer,updated=now()`;
    await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${u.email},${"Seller " + previous + " to " + state + " / " + note},${id})`;
    return { ok: true };
  });
}
