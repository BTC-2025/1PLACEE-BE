import { staffIdleInterval } from "./session-policy";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { Prisma } from "@prisma/client";
const tiers = ["Free", "Silver", "Gold", "Platinum"];
export async function initSubscriptions(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS subscription_plan(tier text PRIMARY KEY,revision integer NOT NULL DEFAULT 0,enabled boolean NOT NULL DEFAULT false,price bigint,days int,leads int,listings int,priority boolean NOT NULL DEFAULT false)`;
  await db.$executeRaw`ALTER TABLE subscription_plan ADD COLUMN IF NOT EXISTS "rfqLimit" int, ADD COLUMN IF NOT EXISTS "promoCredits" int, ADD COLUMN IF NOT EXISTS "promoHours" int, ADD COLUMN IF NOT EXISTS "secondarySeats" int, ADD COLUMN IF NOT EXISTS "billingCycle" text NOT NULL DEFAULT 'MONTHLY'`;
  await db.$executeRaw`INSERT INTO subscription_plan(tier) SELECT unnest(${tiers}::text[]) ON CONFLICT DO NOTHING`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS subscription_term(id serial PRIMARY KEY,account text NOT NULL,tier text NOT NULL REFERENCES subscription_plan(tier),revision int NOT NULL,starts timestamptz NOT NULL,ends timestamptz NOT NULL,price bigint NOT NULL,leads int NOT NULL,listings int NOT NULL,priority boolean NOT NULL,actor text NOT NULL,cancelled timestamptz,CHECK(ends>starts))`;
  await db.$executeRaw`ALTER TABLE subscription_term ADD COLUMN IF NOT EXISTS "rfqLimit" int, ADD COLUMN IF NOT EXISTS "promoCredits" int, ADD COLUMN IF NOT EXISTS "promoHours" int, ADD COLUMN IF NOT EXISTS "secondarySeats" int, ADD COLUMN IF NOT EXISTS "billingCycle" text NOT NULL DEFAULT 'MONTHLY'`;
  await db.$executeRaw`CREATE INDEX IF NOT EXISTS subscription_lookup ON subscription_term(account,id DESC)`;
}
type Actor = {
  email: string;
  role: string;
  department: string;
  limited: boolean;
  tasksOnly: boolean;
  duties: string[] | null;
};
export function subscriptionRights(u: Actor) {
  const root = u.role === "Super Admin";
  const manager =
    !u.tasksOnly &&
    !u.limited &&
    u.department === "Subscriptions" &&
    u.role === "Manager";
  const activate = root || (manager && !!u.duties?.includes("Plan activation"));
  const renew = root || (manager && !!u.duties?.includes("Renewals"));
  return { root, activate, renew, view: activate || renew };
}
const eligible = Prisma.sql`(u."isActive" AND b."kycStatus"='APPROVED' AND b.gstin NOT ILIKE 'LOCAL-%' AND b.pan NOT ILIKE 'LOCAL-%' AND u.email NOT ILIKE '%.invalid')`;
// Only the active term grants benefits. Seller operations also require independent seller approval.
export async function activeTerm(db: PrismaService, account: string) {
  const [row] = await db.$queryRaw<
    {
      id: number;
      tier: string;
      leads: number;
      listings: number;
      priority: boolean;
      rfqLimit: number | null;
      promoCredits: number | null;
      promoHours: number | null;
      secondarySeats: number | null;
      billingCycle: string;
      ends: Date;
    }[]
  >(
    Prisma.sql`SELECT t.id,t.tier,t.leads,t.listings,t.priority,t."rfqLimit",t."promoCredits",t."promoHours",t."secondarySeats",t."billingCycle",t.ends FROM subscription_term t JOIN "BusinessAccount" b ON b.id=t.account JOIN "User" u ON u.id=b."userId" WHERE t.account=${account} AND ${eligible} AND t.cancelled IS NULL AND t.starts<=now() AND t.ends>now() ORDER BY t.id DESC LIMIT 1`,
  );
  return row ?? null;
}
export async function subscriptions(
  db: PrismaService,
  u: Actor,
  session: string,
  ip: string,
  b: Record<string, unknown>,
) {
  const rights = subscriptionRights(u);
  const { action, tier, revision, account } = b;
  if (!rights.view) throw new ForbiddenException();
  if (action === "subscriptions") {
    const { page = 1, search = "" } = b;
    if (
      typeof page !== "number" ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000 ||
      typeof search !== "string" ||
      search.length > 80
    )
      throw new BadRequestException();
    const plans =
      await db.$queryRaw`SELECT tier,revision,enabled,price::text AS price,days,leads,listings,priority,"rfqLimit","promoCredits","promoHours","secondarySeats","billingCycle" FROM subscription_plan ORDER BY array_position(${tiers}::text[],tier)`;
    const accounts = await db.$queryRaw<
      { id: string }[]
    >(Prisma.sql`SELECT b.id,b."companyName" AS name,${eligible} AS eligible,coalesce(last.id,0) AS version,
t.tier,t.ends,t.leads,t.listings,t.priority,t."rfqLimit",t."promoCredits",t."promoHours",t."secondarySeats",t."billingCycle",t.price::text AS price,
CASE WHEN last.cancelled IS NOT NULL THEN 'Cancelled' WHEN last.id IS NULL THEN 'None' WHEN t.id IS NULL THEN 'Expired' WHEN NOT ${eligible} THEN 'Paused' ELSE 'Active' END AS status,
CASE WHEN last.starts>now() AND last.cancelled IS NULL THEN last.ends END AS renewal
FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId"
LEFT JOIN LATERAL (SELECT * FROM subscription_term WHERE account=b.id ORDER BY id DESC LIMIT 1) last ON true
LEFT JOIN LATERAL (SELECT * FROM subscription_term WHERE account=b.id AND cancelled IS NULL AND starts<=now() AND ends>now() ORDER BY id DESC LIMIT 1) t ON true
WHERE (b.id=${search.trim()} OR strpos(lower(b."companyName"),lower(${search.trim()}))>0)
ORDER BY b."companyName",b.id LIMIT 21 OFFSET ${(page - 1) * 20}`);
    return {
      plans,
      accounts: accounts.slice(0, 20),
      more: accounts.length > 20,
      rights,
    };
  }
  if (
    action !== "cancelPlan" &&
    (typeof tier !== "string" ||
      !tiers.includes(tier) ||
      !Number.isSafeInteger(revision))
  )
    throw new BadRequestException("Select a plan version.");
  return db.$transaction(async (tx) => {
    const [staff] = await tx.$queryRaw<
      { email: string }[]
    >`SELECT email FROM placee_staff WHERE email=${u.email} AND session_hash=${session} AND status='Active' AND NOT temporary AND last_activity>now()-${staffIdleInterval()}::interval AND expires>now() FOR SHARE`;
    if (!staff) throw new ForbiddenException();
    let event: string, target: string;
    if (action === "savePlan") {
      if (!rights.root) throw new ForbiddenException();
      const { price, days, leads, listings, priority, enabled } = b;
      if (
        typeof price !== "string" ||
        !/^\d{1,9}(?:\.\d{1,2})?$/.test(price) ||
        typeof days !== "number" ||
        !Number.isInteger(days) ||
        days < 1 ||
        days > 3650 ||
        [leads, listings].some(
          (n) =>
            typeof n !== "number" ||
            !Number.isInteger(n) ||
            n < 0 ||
            n > 2147483647,
        ) ||
        typeof priority !== "boolean" ||
        typeof enabled !== "boolean"
      )
        throw new BadRequestException("Check price, duration and limits.");
      const [whole, part = ""] = price.split(".");
      const amount = Number(whole) * 100 + Number(part.padEnd(2, "0"));
      const billingCycle = b.billingCycle === "ANNUAL" ? "ANNUAL" : "MONTHLY";
      const optInt = (v: unknown) =>
        v === undefined || v === null ? null : typeof v === "number" && Number.isInteger(v) && v >= -1 && v <= 2147483647 ? v : NaN;
      const rfqLimit = optInt(b.rfqLimit);
      const promoCredits = optInt(b.promoCredits);
      const promoHours = optInt(b.promoHours);
      const secondarySeats = optInt(b.secondarySeats);
      if ([rfqLimit, promoCredits, promoHours, secondarySeats].some((v) => Number.isNaN(v))) {
        throw new BadRequestException("Check entitlement limits (use -1 for Unlimited).");
      }
      if (
        !(await tx.$executeRaw`UPDATE subscription_plan SET price=${amount},days=${days},leads=${leads},listings=${listings},priority=${priority},enabled=${enabled},"rfqLimit"=${rfqLimit},"promoCredits"=${promoCredits},"promoHours"=${promoHours},"secondarySeats"=${secondarySeats},"billingCycle"=${billingCycle},revision=revision+1 WHERE tier=${tier} AND revision=${revision}`)
      )
        throw new ConflictException("Plan changed. Refresh first.");
      target = String(tier);
      event =
        "Plan v" +
        (Number(revision) + 1) +
        " paise=" +
        amount +
        " days=" +
        days +
        " leads=" +
        leads +
        " listings=" +
        listings +
        " priority=" +
        priority +
        " enabled=" +
        enabled;
    } else {
      if (
        typeof account !== "string" ||
        !account ||
        account.length > 128 ||
        !Number.isSafeInteger(b.version)
      )
        throw new BadRequestException();
      if (
        action === "cancelPlan"
          ? !rights.root
          : action === "renewPlan"
            ? !rights.renew
            : !rights.activate
      )
        throw new ForbiddenException();
      const [company] = await tx.$queryRaw<{ eligible: boolean }[]>(
        Prisma.sql`SELECT ${eligible} AS eligible FROM "BusinessAccount" b JOIN "User" u ON u.id=b."userId" WHERE b.id=${account} FOR UPDATE OF b,u`,
      );
      if (!company) throw new ForbiddenException();
      const [last] = await tx.$queryRaw<
        { id: number; valid: boolean; scheduled: boolean; tier: string }[]
      >`SELECT id,tier,cancelled IS NULL AND ends>now() AS valid,starts>now() AS scheduled FROM subscription_term WHERE account=${account} ORDER BY id DESC LIMIT 1`;
      if ((last?.id ?? 0) !== b.version)
        throw new ConflictException("Subscription changed. Refresh first.");
      target = account;
      if (action === "cancelPlan") {
        if (!last?.valid) throw new ConflictException("No current term.");
        await tx.$executeRaw`UPDATE subscription_term SET cancelled=now() WHERE account=${account} AND ends>now() AND cancelled IS NULL`;
        event = "Cancelled subscription through term #" + last.id;
      } else {
        if (!company.eligible)
          throw new ForbiddenException(
            "Active account and approved KYC required.",
          );
        const renewing = action === "renewPlan";
        if (
          renewing
            ? !last?.valid || last.scheduled || last.tier !== tier
            : last?.valid
        )
          throw new ConflictException("Check the current term.");
        const [plan] = await tx.$queryRaw<
          { days: number }[]
        >`SELECT days FROM subscription_plan WHERE tier=${tier} AND revision=${revision} AND enabled FOR SHARE`;
        if (!plan)
          throw new ConflictException(
            "Plan unavailable or changed. Refresh first.",
          );
        const [added] = await tx.$queryRaw<
          { id: number }[]
        >`INSERT INTO subscription_term(account,tier,revision,starts,ends,price,leads,listings,priority,"rfqLimit","promoCredits","promoHours","secondarySeats","billingCycle",actor)
SELECT ${account},p.tier,p.revision,d.start_at,d.start_at+p.days*interval '24 hours',p.price,p.leads,p.listings,p.priority,p."rfqLimit",p."promoCredits",p."promoHours",p."secondarySeats",p."billingCycle",${u.email} FROM subscription_plan p CROSS JOIN (SELECT CASE WHEN ${renewing} THEN (SELECT ends FROM subscription_term WHERE id=${last?.id ?? 0}) ELSE now() END AS start_at) d WHERE p.tier=${tier} RETURNING id`;
        event = String(action) + " " + tier + " v" + revision + " #" + added.id;
      }
    }
    await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${u.email},${event},${target})`;
    return { ok: true };
  });
}
