import { staffIdleInterval } from "./session-policy";
import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { Prisma } from "@prisma/client";

export async function initKyc(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS business_kyc_events(id serial PRIMARY KEY,account text NOT NULL,actor text NOT NULL,previous text NOT NULL,decision text NOT NULL,reason text NOT NULL,reference text,created timestamptz NOT NULL DEFAULT now())`;
  await db.$executeRaw`CREATE INDEX IF NOT EXISTS business_kyc_history ON business_kyc_events(account,id DESC)`;
}
type Actor = { role: string; email: string; duties: string[] | null };
const reasons = [
  "Missing evidence",
  "Unreadable document",
  "Business details mismatch",
  "Invalid evidence",
  "Duplicate application",
];
const states = ["PENDING", "REUPLOAD_REQUESTED", "APPROVED", "REJECTED"];
function rights(actor: Actor) {
  const root = actor.role === "Super Admin";
  const has = (d: string) => root || !!actor.duties?.includes(d);
  const review = has("Document checks") && has("GST verification");
  const reopen = has("Reverification");
  if (!review && !reopen && !has("Document checks") && !has("GST verification"))
    throw new ForbiddenException();
  return { review, reopen };
}
const demo = Prisma.sql`(b.gstin ILIKE 'LOCAL-%' OR b.pan ILIKE 'LOCAL-%' OR u.email ILIKE '%.invalid')`;
export async function kycList(
  db: PrismaService,
  actor: Actor,
  q: Record<string, unknown>,
) {
  const permissions = rights(actor);
  const { status = "PENDING", search = "", page = "1" } = q;
  if (
    typeof status !== "string" ||
    ![...states, "ALL"].includes(status) ||
    typeof search !== "string" ||
    search.length > 80 ||
    typeof page !== "string" ||
    !/^[1-9][0-9]{0,4}$/.test(page)
  )
    throw new BadRequestException("Check filters.");
  const term = search.trim();
  const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
SELECT b.id,b."companyName" AS name,b.city,b."kycStatus"::text AS status,b.xmin::text AS version,u."isActive" AS active,${demo} AS demo,
CASE WHEN length(b.gstin)>4 THEN '****'||right(b.gstin,4) ELSE '****' END AS gst,
CASE WHEN length(b.pan)>3 THEN '****'||right(b.pan,3) ELSE '****' END AS pan,
e.reason,e.created AS reviewed
FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId"
LEFT JOIN LATERAL (SELECT reason,created FROM business_kyc_events WHERE account=b.id ORDER BY id DESC LIMIT 1) e ON true
WHERE true ${status === "ALL" ? Prisma.empty : Prisma.sql`AND b."kycStatus"::text=${status}`}
${term ? Prisma.sql`AND (b.id=${term} OR strpos(lower(b."companyName"),lower(${term}))>0)` : Prisma.empty}
ORDER BY ${demo},b.id LIMIT 21 OFFSET ${(Number(page) - 1) * 20}`);
  return {
    rows: rows.slice(0, 20),
    more: rows.length > 20,
    permissions,
    reasons,
  };
}
export async function kycDecision(
  db: PrismaService,
  actor: Actor,
  session: string,
  ip: string,
  id: string,
  b: Record<string, unknown>,
) {
  const { status, version, reason, reference } = b ?? {};
  if (
    !id ||
    id.length > 128 ||
    typeof status !== "string" ||
    !states.includes(status) ||
    typeof version !== "string"
  )
    throw new BadRequestException("Invalid review.");
  const permissions = rights(actor);
  const reopen = status === "PENDING",
    approve = status === "APPROVED";
  if (reopen ? !permissions.reopen : !permissions.review)
    throw new ForbiddenException();
  if (
    approve &&
    (b.checked !== true ||
      typeof reference !== "string" ||
      !/^CASE-[A-Za-z0-9_-]{4,48}$/.test(reference))
  )
    throw new BadRequestException(
      "Confirm the external review and enter a case reference.",
    );
  if (
    !approve &&
    !reopen &&
    (typeof reason !== "string" || !reasons.includes(reason))
  )
    throw new BadRequestException("Choose a reason.");
  const label = approve
    ? "External evidence checked"
    : reopen
      ? "Reopened for verification"
      : String(reason);
  return db.$transaction(async (tx) => {
    const [staff] = await tx.$queryRaw<
      { email: string }[]
    >`SELECT email FROM placee_staff WHERE email=${actor.email} AND session_hash=${session} AND status='Active' AND NOT temporary AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval FOR SHARE`;
    if (!staff) throw new ForbiddenException();
    const [row] = await tx.$queryRaw<
      {
        state: string;
        version: string;
        demo: boolean;
        active: boolean;
        complete: boolean;
      }[]
    >(
      Prisma.sql`SELECT b."kycStatus"::text AS state,b.xmin::text AS version,${demo} AS demo,u."isActive" AS active,(trim(b.pan)<>'' AND trim(b.gstin)<>'' AND trim(b."companyName")<>'') AS complete FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE b.id=${id} FOR UPDATE OF b,u`,
    );
    if (!row || row.demo || !row.active)
      throw new ForbiddenException(
        "Demo or inactive accounts cannot be reviewed.",
      );
    if (row.version !== version || (row.state === "PENDING") === reopen)
      throw new ConflictException("Status changed. Refresh the queue.");
    if (approve && !row.complete)
      throw new BadRequestException("Missing business details.");
    await tx.$executeRaw`UPDATE "BusinessAccount" SET "kycStatus"=${status}::"KycStatus" WHERE id=${id}`;
    if (reopen)
      await tx.$executeRaw`UPDATE seller_review SET state='Pending',reason='KYC reopened',revision=revision+1,updated=now(),reviewer=${actor.email} WHERE account=${id} AND state='Approved'`;
    await tx.$executeRaw`INSERT INTO business_kyc_events(account,actor,previous,decision,reason,reference) VALUES(${id},${actor.email},${row.state},${status},${label},${approve ? String(reference) : null})`;
    await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${actor.email},${"KYC " + row.state + " to " + status + " / " + label},${id})`;
    return { ok: true };
  });
}
