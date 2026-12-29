import { staffIdleInterval, localStaffSession, localLifetimeMs } from "./session-policy";
import {
  customers,
  customerAccess,
  initCustomerChanges,
  changeCustomer,
} from "./customers";
import { initKyc } from "./kyc";
import {
  initSubscriptions,
  subscriptionRights,
  subscriptions,
} from "./subscriptions";
import { initRfq } from "../b2b/rfq";
import { initSellers, sellers, sellerAccess } from "./sellers";
import { initPayroll, payroll } from "./payroll";
import { initPerformance, performance } from "./performance";
import { initExits, exitReview, canStartExit } from "./offboarding";
import { initTime } from "./time-schema";
import { newSeed, validStep } from "./otp";
import {
  Controller,
  Post,
  Req,
  Res,
  Body,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  Header,
} from "@nestjs/common";
import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import { PrismaService } from "../../prisma/prisma.service";

import { initOrganisation } from "./organisation";
const actions = ["View", "Create", "Edit", "Delete", "Approve", "Export"];
const defaults = ["View", "Create", "Edit", "Approve"];
const duties: Record<string, string[]> = {
  Administration: ["Access requests", "Policy review", "Internal approvals"],
  HR: ["Onboarding", "Attendance", "Offboarding"],
  Customers: ["Account changes", "Address issues", "Customer feedback"],
  "Business KYC": ["GST verification", "Document checks", "Reverification"],
  Seller: ["Registration", "Seller performance", "Seller disputes"],
  Catalog: ["Listing checks", "Image moderation", "Category corrections"],
  Content: ["Homepage", "Category pages", "Campaign banners"],
  Ads: ["Campaign review", "Placement", "Campaign reporting"],
  Marketing: ["Coupons", "Promotions", "Retention"],
  Orders: ["Order exceptions", "Cancellations", "Payment issues"],
  Logistics: ["Pickup", "Delivery exceptions", "Carrier coordination"],
  Warehouse: ["Receiving", "Stock checks", "Packing"],
  Returns: ["Return review", "Replacement", "Refund checks"],
  Finance: ["Reconciliation", "Seller settlements", "GST reporting"],
  Subscriptions: ["Plan activation", "Renewals", "Billing disputes"],
  B2B: ["RFQ review", "Supplier enquiries", "Bulk orders"],
  Support: ["Ticket triage", "Customer calls", "Escalations"],
  Trust: ["Fraud reports", "Policy violations", "Appeals"],
  Analytics: ["Sales reports", "Traffic analysis", "Data quality"],
  "IT Security": ["Incident response", "Session review", "Access audits"],
};
const departments = Object.keys(duties);
const routes = new Map(
  departments.map((name) => [name, name.replaceAll(" ", "")]),
);
routes.set("Business KYC", "KYC");
routes.set("Logistics", "Pickups");
routes.set("Support", "Disputes");
const pages = Array.from(routes.values());
function assigned(role: string, department: string) {
  if (role === "Super Admin") return ["", "Staff", "Audit", ...pages];
  const route = routes.get(department);
  return route ? [route] : [];
}
type Staff = {
  email: string;
  name: string;
  department: string;
  role: string;
  pages: string[];
  status: string;
  temporary: boolean;
  team: string;
  duties: string[] | null;
  taskActions: string[] | null;
  delegated: string[];
  general: boolean;
  payrollMaker: boolean;
  divisionId: number;
  designation: string;
  employeeId: number;
  limited: boolean;
};
export const ipOf = (req: RequestData) => req.ip || "unknown";
type RecordRow = Staff & {
  secret: string;
  locked: boolean;
  otp_seed: string | null;
  otp_step: bigint;
  recovery: string | null;
};
type RequestData = {
  ip?: string;
  headers: { cookie?: string; origin?: string };
};
function origin(req: RequestData) {
  if (
    req.headers.origin !== (process.env.ADMIN_ORIGIN || "http://localhost:3000")
  )
    throw new ForbiddenException();
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const token = (req: RequestData) =>
  digest(
    req.headers.cookie?.match(
      /(?:^|; *)placee_staff=([a-f0-9]{64})(?:;|$)/,
    )?.[1] || "",
  );
const derive = promisify(scrypt);
async function hash(password: string, salt = randomBytes(16).toString("hex")) {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 128
  )
    throw new BadRequestException("Use 12 to 128 characters.");
  return (
    salt + ":" + ((await derive(password, salt, 64)) as Buffer).toString("hex")
  );
}
export async function requireStaff(
  db: PrismaService,
  req: RequestData,
  page: string,
  allowTemporary = false,
  level: "read" | "lead" | "manage" = "read",
) {
  if (req.headers.origin) origin(req);
  const [user] = await db.$queryRaw<
    Staff[]
  >`SELECT email,name,department,role,pages,status,temporary,team,supervisor,duties,limited,designation,delegated,payroll_maker AS "payrollMaker",task_actions AS "taskActions",EXISTS(SELECT 1 FROM staff_team t JOIN staff_division v ON v.id=t.division_id WHERE t.id=team_id AND v.name='General') AS general,(SELECT division_id FROM staff_team WHERE id=team_id) AS "divisionId",staff_no AS "employeeId",otp_seed IS NOT NULL AS mfa FROM placee_staff WHERE session_hash=${token(req)} AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval AND status='Active'`;
  if (!user) throw new UnauthorizedException();
  user.duties = (duties[user.department] || []).filter(
    (d) => !user.duties || user.duties.includes(d),
  );
  const tasksOnly =
    user.role === "Admin" ||
    user.role === "Division Manager" ||
    user.role === "Department Head" ||
    (!user.general && user.role !== "Super Admin");
  user.pages =
    user.role === "Admin"
      ? departments
          .filter((d) => user.delegated.includes(d))
          .map((d) => routes.get(d)!)
      : assigned(user.role, user.department);
  if (user.role === "Admin" && !user.pages.length)
    throw new ForbiddenException();
  if (page && tasksOnly) throw new ForbiddenException();
  if (
    (user.temporary && !allowTemporary) ||
    (user.role !== "Super Admin" &&
      ((level !== "read" && user.limited) ||
        (page && !user.pages.includes(page)) ||
        (level === "manage" && user.role !== "Manager") ||
        (level === "lead" && !["Manager", "Team Leader"].includes(user.role))))
  )
    throw new ForbiddenException();
  return {
    ...user,
    tasksOnly,
    labels: Object.fromEntries(
      [...routes]
        .filter(([, p]) => user.pages.includes(p))
        .map(([label, p]) => [p, label]),
    ),
  };
}

@Controller("admin/access")
export class AccessController {
  constructor(private db: PrismaService) {}
  async onModuleInit() {
    await this.db
      .$executeRaw`CREATE TABLE IF NOT EXISTS placee_staff(email text PRIMARY KEY,name text NOT NULL,department text NOT NULL,role text NOT NULL,pages text[] NOT NULL,status text NOT NULL,secret text NOT NULL,temporary boolean NOT NULL,session_hash text,expires timestamptz, failures integer DEFAULT 0,blocked timestamptz)`;
    await this.db
      .$executeRaw`CREATE TABLE IF NOT EXISTS placee_staff_events(id bigserial PRIMARY KEY,actor text,event text,target text,created timestamptz DEFAULT now())`;
    await this.db
      .$executeRaw`ALTER TABLE placee_staff ADD COLUMN IF NOT EXISTS supervisor text REFERENCES placee_staff(email), ADD COLUMN IF NOT EXISTS staff_no integer GENERATED BY DEFAULT AS IDENTITY, ADD COLUMN IF NOT EXISTS duties text[], ADD COLUMN IF NOT EXISTS limited boolean NOT NULL DEFAULT false`;
    await this.db
      .$executeRaw`CREATE UNIQUE INDEX IF NOT EXISTS placee_staff_number ON placee_staff(staff_no)`;
    await this.db
      .$executeRaw`CREATE TABLE IF NOT EXISTS placee_work(id serial primary key, department text NOT NULL,duty text NOT NULL,title text NOT NULL,owner text NOT NULL REFERENCES placee_staff(email),stage text NOT NULL DEFAULT 'Assigned',created timestamptz DEFAULT now())`;
    await this.db
      .$executeRaw`ALTER TABLE placee_staff ADD COLUMN IF NOT EXISTS otp_seed text, ADD COLUMN IF NOT EXISTS otp_step bigint DEFAULT -1, ADD COLUMN IF NOT EXISTS recovery text, ADD COLUMN IF NOT EXISTS last_activity timestamptz,ADD COLUMN IF NOT EXISTS login_ip text,ADD COLUMN IF NOT EXISTS team text NOT NULL DEFAULT 'General'`;
    await this.db
      .$executeRaw`CREATE TABLE IF NOT EXISTS placee_ticket_owner(ticket text PRIMARY KEY, owner text NOT NULL)`;
    await this.db
      .$executeRaw`ALTER TABLE placee_staff_events ADD COLUMN IF NOT EXISTS ip text`;
    await this.db
      .$executeRaw`ALTER TABLE placee_staff ADD COLUMN IF NOT EXISTS approval_until timestamptz, ADD COLUMN IF NOT EXISTS task_actions text[], ADD COLUMN IF NOT EXISTS delegated text[] NOT NULL DEFAULT ARRAY[]::text[]`;
    await initOrganisation(this.db, departments);
    await this.db
      .$executeRaw`ALTER TABLE placee_work ADD COLUMN IF NOT EXISTS archived_at timestamptz, ADD COLUMN IF NOT EXISTS feedback text`;
    await this.db
      .$executeRaw`CREATE TABLE IF NOT EXISTS staff_documents(employee integer NOT NULL REFERENCES placee_staff(staff_no), kind text NOT NULL, stage text NOT NULL DEFAULT 'Requested', note text NOT NULL DEFAULT '', content bytea, extension text, version integer NOT NULL DEFAULT 1, updated timestamptz DEFAULT now(), PRIMARY KEY(employee,kind))`;
    await initTime(this.db);
    await initExits(this.db);
    await initPerformance(this.db);
    await initPayroll(this.db);
    await initKyc(this.db);
    await initSellers(this.db);
    await initSubscriptions(this.db);
    await initRfq(this.db);
    await initCustomerChanges(this.db);
  }
  @Post()
  @Header("Cache-Control", "no-store")
  async access(
    @Req() req: RequestData,
    @Res({ passthrough: true }) res: any,
    @Body() b: Record<string, any>,
  ) {
    origin(req);
    const { action, password } = b;
    const email = String(b.email || "")
      .trim()
      .toLowerCase();
    const audit = (actor: string, target = actor) =>
      this.db
        .$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${actor},${action},${target})`;
    if (action === "activity") {
      const updated = await this.db
        .$executeRaw`UPDATE placee_staff SET last_activity=now() WHERE session_hash=${token(req)} AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval AND status='Active'`;
      if (!updated) throw new UnauthorizedException();
      return { ok: true, persistent: localStaffSession() };
    }
    if (action === "session") {
      const [state] = await this.db.$queryRaw<
        { setup: boolean }[]
      >`SELECT NOT EXISTS(SELECT 1 FROM placee_staff) AS setup`;
      if (state.setup) return state;
      const user = await requireStaff(this.db, req, "", true);
      const [time] = await this.db.$queryRaw<
        { remaining: number }[]
      >`SELECT (extract(epoch FROM (least(expires,last_activity+${staffIdleInterval()}::interval)-now()))*1000)::float8 AS remaining FROM placee_staff WHERE session_hash=${token(req)}`;
      if (!time) throw new UnauthorizedException();
      if (localStaffSession() && time.remaining < localLifetimeMs - 86400000) {
        const key = req.headers.cookie?.match(/(?:^|;\s*)placee_staff=([a-f0-9]{64})(?:;|$)/)?.[1];
        if (key && await this.db.$executeRaw`UPDATE placee_staff SET expires=now()+interval '365 days',last_activity=now() WHERE session_hash=${token(req)} AND status='Active' AND expires>now()`) {
          for (const path of ["/Admin", "/api/v1"])
            res.cookie("placee_staff", key, { httpOnly: true, sameSite: "strict", maxAge: localLifetimeMs, path });
        }
      }
      return { user, remaining: time.remaining, persistent: localStaffSession() };
    }
    if (
      ["login", "setup", "save"].includes(action) &&
      !/^[a-z0-9][a-z0-9._+-]{0,62}@bnxmail\.com$/.test(email)
    )
      throw new BadRequestException("Enter a BNXMail staff email.");
    if (action === "login") {
      const [row] = await this.db.$queryRaw<
        RecordRow[]
      >`SELECT *,blocked>now() AS locked FROM placee_staff WHERE email=${email}`;
      const denied = new UnauthorizedException(
        "Sign-in failed. Check credentials or contact your administrator.",
      );
      if (row?.locked) {
        await this.db
          .$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},'guest','blocked login',${email})`;
        throw denied;
      }
      const recovering =
        !!row?.recovery &&
        typeof b.otp === "string" &&
        digest(b.otp) === row.recovery;
      const step =
        row?.otp_seed && !recovering ? validStep(row.otp_seed, b.otp) : -1;
      const candidate = await hash(
        typeof password === "string" &&
          password.length >= 12 &&
          password.length <= 128
          ? password
          : randomBytes(32).toString("hex"),
        row?.secret.split(":")[0],
      );
      if (
        !row ||
        row.status !== "Active" ||
        (row.otp_seed && !recovering && step <= Number(row.otp_step)) ||
        !timingSafeEqual(Buffer.from(candidate), Buffer.from(row.secret))
      ) {
        await this.db.$transaction([
          this.db
            .$executeRaw`UPDATE placee_staff SET failures=(failures+1)%5,blocked=CASE WHEN failures>=4 THEN now()+interval '10 minutes' ELSE blocked END WHERE email=${email}`,
          this.db
            .$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},'guest','failed login',${email})`,
        ]);
        throw denied;
      }
      const key = randomBytes(32).toString("hex");
      const [count] = await this.db.$transaction([
        this.db
          .$executeRaw`UPDATE placee_staff SET otp_step=${step},otp_seed=CASE WHEN ${recovering} THEN null ELSE otp_seed END,recovery=CASE WHEN ${recovering} THEN null ELSE recovery END,last_activity=now(),login_ip=${ipOf(req)},session_hash=${digest(key)},expires=now()+${localStaffSession() ? "365 days" : "8 hours"}::interval,failures=0,blocked=null WHERE email=${email} AND secret=${row.secret} AND otp_seed IS NOT DISTINCT FROM ${row.otp_seed}::text AND (otp_seed IS NULL OR otp_step<${step} OR (${recovering} AND recovery=${row.recovery}::text)) AND status='Active' AND (blocked IS NULL OR blocked<=now())`,
        this.db
          .$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${email},${recovering ? "login with MFA recovery" : "login"},${email})`,
      ]);
      if (!count) throw denied;
      for (const path of ["/Admin", "/api/v1"])
        res.cookie("placee_staff", key, {
          httpOnly: true,
          sameSite: "strict",
          secure: process.env.NODE_ENV === "production",
          maxAge: localStaffSession() ? localLifetimeMs : 28800000,
          path,
        });
      return { ok: true };
    }
    if (action === "logout") {
      await this.db
        .$executeRaw`WITH ended AS (UPDATE placee_staff SET session_hash=null WHERE session_hash=${token(req)} RETURNING email) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},email,'logout',email FROM ended`;
      res.clearCookie("placee_staff", { path: "/Admin" });
      res.clearCookie("placee_staff", { path: "/api/v1" });
      return { ok: true };
    }
    const setup = action === "setup";
    if (
      setup &&
      (!process.env.ADMIN_SETUP_KEY ||
        process.env.ADMIN_SETUP_KEY.length < 24 ||
        typeof b.key !== "string" ||
        b.key.trim() !== process.env.ADMIN_SETUP_KEY)
    )
      throw new ForbiddenException(
        "Setup key mismatch. Paste only the ADMIN_SETUP_KEY value from the backend .env file.",
      );
    const user = setup
      ? null
      : await requireStaff(this.db, req, "", action === "password");
    if (
      user &&
      ["performance", "submitReview", "giveFeedback", "ackReview"].includes(
        action,
      )
    )
      return performance(this.db, user, token(req), ipOf(req), b);
    if (
      user &&
      ["payroll", "draftPay", "approvePay", "returnPay"].includes(action)
    )
      return payroll(this.db, user, token(req), ipOf(req), b);
    if (
      user &&
      [
        "requestCustomerChange",
        "approveCustomerChange",
        "rejectCustomerChange",
      ].includes(action)
    ) {
      if (!customerAccess(user)) throw new ForbiddenException();
      return changeCustomer(this.db, b, user.email, token(req), ipOf(req));
    }
    if (user && ["customers", "customerOrders"].includes(action)) {
      if (!customerAccess(user)) throw new ForbiddenException();
      return customers(this.db, b, user.role === "Super Admin", user.email);
    }
    if (user && ["sellers", "sellerDecision"].includes(action))
      return sellers(this.db, user, token(req), ipOf(req), b);
    if (
      user &&
      [
        "subscriptions",
        "savePlan",
        "activatePlan",
        "renewPlan",
        "cancelPlan",
      ].includes(action)
    )
      return subscriptions(this.db, user, token(req), ipOf(req), b);
    if (user && action === "enroll") {
      const [row] = await this.db.$queryRaw<
        RecordRow[]
      >`SELECT secret,otp_seed FROM placee_staff WHERE session_hash=${token(req)}`;
      if (
        !row ||
        row.otp_seed ||
        (await hash(password, row.secret.split(":")[0])) !== row.secret
      )
        throw new ForbiddenException("Check password or existing enrollment.");
      if (!b.seed) return { seed: newSeed() };
      if (typeof b.seed !== "string" || !/^[A-Z2-7]{32}$/.test(b.seed))
        throw new BadRequestException();
      const step = validStep(b.seed, b.otp);
      if (step < 0) throw new BadRequestException("Check authenticator code.");
      const recovery = randomBytes(16).toString("hex");
      const changed = await this.db
        .$executeRaw`WITH updated AS (UPDATE placee_staff SET otp_seed=${b.seed},otp_step=${step},recovery=${digest(recovery)} WHERE session_hash=${token(req)} AND otp_seed IS NULL RETURNING email) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},email,'Authenticator enabled',email FROM updated`;
      if (!changed) throw new ForbiddenException();
      return { recovery };
    }
    if (user && action === "password") {
      const [row] = await this.db.$queryRaw<
        RecordRow[]
      >`SELECT secret FROM placee_staff WHERE session_hash=${token(req)}`;
      if (
        !row ||
        password === b.old ||
        (await hash(b.old, row.secret.split(":")[0])) !== row.secret
      )
        throw new BadRequestException(
          "Check current password and choose a different password.",
        );
      await this.db.$transaction([
        this.db
          .$executeRaw`UPDATE placee_staff SET secret=${await hash(password)},temporary=false,session_hash=null WHERE session_hash=${token(req)}`,
        audit(user.email),
      ]);
      return { ok: true };
    }
    if (
      user &&
      ["exitInfo", "startExit", "finishExit", "cancelExit"].includes(action)
    )
      return exitReview(this.db, user, token(req), ipOf(req), b);
    if (action === "directory" && user) {
      const root = user.role === "Super Admin";
      if (user.tasksOnly || (!root && user.department !== "HR"))
        throw new ForbiddenException();
      const all = root || user.role === "Manager";
      return this.db
        .$queryRaw`SELECT (${canStartExit(user)} AND s.email<>${user.email} AND s.role<>'Super Admin' AND s.status='Active') AS "canExit",(${canStartExit(user)} AND s.email<>${user.email} AND EXISTS(SELECT 1 FROM staff_exit WHERE employee=s.staff_no AND state='Pending')) AS "exitPending",('Super Admin'=${user.role} OR ('Manager'=${user.role} AND ${!user.limited} AND ${!!user.duties?.includes("Onboarding")} AND s.role<>'Super Admin')) AS "canReview", s.staff_no AS id,s.name,s.department,s.designation,(SELECT v.name FROM staff_team t JOIN staff_division v ON v.id=t.division_id WHERE t.id=s.team_id) AS division,s.team,s.role,s.status,s.temporary,m.name AS supervisor,m.staff_no AS manager,(SELECT CASE WHEN count(*)=0 THEN 'Not started' WHEN bool_and(stage='Approved') THEN 'Complete' WHEN bool_or(stage='Submitted') THEN 'Review needed' ELSE 'Awaiting files' END FROM staff_documents WHERE employee=s.staff_no) AS onboarding FROM placee_staff s LEFT JOIN placee_staff m ON m.email=s.supervisor WHERE s.status<>'Deleted' AND (${all} OR s.email=${user.email} OR (${user.role}='Team Leader' AND s.supervisor=${user.email})) ORDER BY s.department,s.team,s.name`;
    }
    if (
      user &&
      [
        "work",
        "assignWork",
        "moveWork",
        "editWork",
        "deleteWork",
        "returnWork",
        "exportWork",
      ].includes(action)
    ) {
      const dept = user.labels[b.page];
      if (!pages.includes(b.page) || !user.pages.includes(b.page) || !dept)
        throw new ForbiddenException();
      return this.db.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE placee_staff IN SHARE MODE`;
        if (
          !(
            await tx.$queryRaw<
              any[]
            >`SELECT 1 FROM placee_staff WHERE session_hash=${token(req)} AND email=${user.email} AND status='Active'`
          ).length
        )
          throw new ForbiddenException();
        const root = user.role === "Super Admin",
          lead = user.role === "Team Leader",
          wide = root || ["Department Head", "Admin"].includes(user.role);
        const divisionLead = ["Division Manager", "Manager"].includes(
          user.role,
        );
        const elevated = (wide || lead || divisionLead) && !user.limited;
        const grants = root ? actions : (user.taskActions ?? defaults);
        if (!grants.includes("View"))
          throw new ForbiddenException("Task access disabled.");
        const canAssign = elevated && grants.includes("Create");
        const canEdit = grants.includes("Edit");
        const permanent = elevated && grants.includes("Approve");
        const [temporary] =
          elevated && !permanent && dept === user.department
            ? await tx.$queryRaw<
                { until: Date }[]
              >`SELECT approval_until AS until FROM placee_staff WHERE email=${user.email} AND approval_until>clock_timestamp()`
            : [];
        const canApprove = permanent || !!temporary;
        const canDelete = elevated && grants.includes("Delete");
        const canExport = elevated && grants.includes("Export");
        if (action === "exportWork" && !canExport)
          throw new ForbiddenException();
        const allowed =
          root || user.role === "Admin" ? duties[dept] : user.duties || [];
        const staff = await tx.$queryRaw<
          {
            email: string;
            name: string;
            duties: string[] | null;
            team: string;
            divisionId: number;
            division: string;
          }[]
        >`SELECT email,s.name,duties,team,v.id AS "divisionId",v.name AS division FROM placee_staff s JOIN staff_team t ON t.id=s.team_id JOIN staff_division v ON v.id=t.division_id WHERE department=${dept} AND status='Active' AND role<>'Super Admin' AND (${wide} OR v.id=${user.divisionId}) AND (${wide} OR ${divisionLead} OR email=${user.email} OR (${lead} AND supervisor=${user.email} AND role='Executive')) ORDER BY s.name`;
        const owners = staff.map((s) => s.email);
        if (action === "assignWork") {
          const target = staff.find((s) => s.email === b.owner);
          if (
            !canAssign ||
            !target ||
            !allowed.includes(b.duty) ||
            (target.duties && !target.duties.includes(b.duty))
          )
            throw new ForbiddenException();
          const title = String(b.title || "").trim();
          if (!title || title.length > 160)
            throw new BadRequestException("Use a short task title.");
          await tx.$executeRaw`WITH added AS (INSERT INTO placee_work(division_id,department,duty,title,owner) VALUES(${target.divisionId},${dept},${b.duty},${title},${target.email}) RETURNING id) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},${user.email},${"Assigned " + dept + " / " + b.duty + " to " + target.email},'Work #'||id FROM added`;
        }
        if (action === "editWork" || action === "deleteWork") {
          const archive = action === "deleteWork";
          if (!Number.isInteger(b.id) || (archive ? !canDelete : !canEdit))
            throw new ForbiddenException();
          const title = typeof b.title === "string" ? b.title.trim() : "";
          if (!archive && (!title || title.length > 160))
            throw new BadRequestException("Enter a short title.");
          const changed =
            await tx.$executeRaw`WITH changed AS (UPDATE placee_work SET archived_at=CASE WHEN ${archive} THEN now() ELSE NULL END,title=CASE WHEN ${archive} THEN title ELSE ${title} END WHERE id=${b.id} AND archived_at IS NULL AND stage='Assigned' AND department=${dept} AND duty=ANY(${allowed}::text[]) AND (${wide} OR division_id=${user.divisionId}) AND (owner=${user.email} OR (${elevated} AND (${wide} OR owner=ANY(${owners}::text[])))) RETURNING id) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},${user.email},${dept + (archive ? " archived" : " edited")},'Work #'||id FROM changed`;
          if (!changed)
            throw new ForbiddenException("Task changed or access denied.");
        }
        if (action === "moveWork" || action === "returnWork") {
          const returning = action === "returnWork";
          const feedback =
            typeof b.feedback === "string" ? b.feedback.trim() : "";
          if (
            returning &&
            (b.stage !== "In review" || !feedback || feedback.length > 300)
          )
            throw new BadRequestException(
              "Enter a review note (1-300 characters).",
            );
          const next = returning
            ? "In progress"
            : b.stage === "Assigned"
              ? "In progress"
              : b.stage === "In progress"
                ? "In review"
                : b.stage === "In review"
                  ? "Completed"
                  : null;
          if (
            !next ||
            !Number.isInteger(b.id) ||
            (b.stage === "In review" ? !canApprove : !canEdit)
          )
            throw new ForbiddenException();
          const n =
            await tx.$executeRaw`WITH moved AS (UPDATE placee_work SET stage=${next},feedback=CASE WHEN ${returning} THEN ${feedback} ELSE NULL END,submitted_by=CASE WHEN ${next}='In review' THEN ${user.email} ELSE submitted_by END WHERE (${b.stage}<>'In review' OR ${permanent} OR ${temporary?.until ?? null}::timestamptz>clock_timestamp()) AND archived_at IS NULL AND (${wide} OR division_id=${user.divisionId}) AND (${b.stage}<>'In review' OR (owner<>${user.email} AND submitted_by IS DISTINCT FROM ${user.email})) AND id=${b.id} AND stage=${b.stage} AND department=${dept} AND duty=ANY(${allowed}::text[]) AND (owner=${user.email} OR (${elevated} AND (${wide} OR owner=ANY(${owners}::text[])))) RETURNING id) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},${user.email},${dept + " / " + next + (temporary && b.stage === "In review" ? " (temporary reviewer)" : "")},'Work #'||id FROM moved`;
          if (!n)
            throw new ForbiddenException("Task changed or access denied.");
        }
        const tasks =
          await tx.$queryRaw`SELECT id,title,duty,owner,stage,feedback,(SELECT name FROM staff_division WHERE id=division_id) AS division,(${canApprove} AND ((owner<>${user.email} AND submitted_by IS DISTINCT FROM ${user.email}))) AS "canApprove" FROM placee_work WHERE archived_at IS NULL AND (${wide} OR division_id=${user.divisionId}) AND department=${dept} AND duty=ANY(${allowed}::text[]) AND (${wide} OR owner=ANY(${owners}::text[])) ORDER BY (stage='Completed'), id DESC`;
        if (action === "exportWork") {
          await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${user.email},'Exported tasks',${dept})`;
          return { tasks };
        }
        return {
          canEdit,
          approvalUntil: temporary?.until ?? null,
          canManage: elevated,
          canDelete,
          canExport,
          tasks,
          staff: canAssign ? staff : [],
          canAssign,
          allowed,
          email: user.email,
        };
      });
    }
    if (user && action === "workspace") {
      if (
        typeof b.page !== "string" ||
        !pages.includes(b.page) ||
        !user.pages.includes(b.page)
      )
        throw new ForbiddenException();
      const [summary] = await this.db.$queryRaw<
        { active: number }[]
      >`SELECT count(*)::int AS active FROM placee_staff WHERE department=${user.labels[b.page]} AND status='Active' AND (${user.role === "Super Admin" || ["Department Head", "Admin"].includes(user.role)} OR ((SELECT division_id FROM staff_team WHERE id=team_id)=${user.divisionId} AND (${["Division Manager", "Manager"].includes(user.role)} OR email=${user.email} OR (${user.role === "Team Leader"} AND supervisor=${user.email}))))`;
      return {
        department: user.labels[b.page],
        canSubscribe:
          b.page === "Subscriptions" && subscriptionRights(user).view,
        canReviewSellers: b.page === "Seller" && sellerAccess(user),
        canBrowseCustomers: b.page === "Customers" && customerAccess(user),
        active: summary.active,
        role: user.role,
        name: user.name,
      };
    }
    if (user && user.role !== "Super Admin") throw new ForbiddenException();
    if (action === "revoke" && user && email !== user.email) {
      await this.db.$transaction([
        this.db
          .$executeRaw`UPDATE placee_staff SET session_hash=null WHERE email=${email}`,
        audit(user.email, email),
      ]);
      return { ok: true };
    }
    if (user && action === "createDivision") {
      const department = b.department ?? "Finance";
      if (!departments.includes(department)) throw new BadRequestException();
      const name =
        typeof b.name === "string" ? b.name.trim().replace(/\s+/g, " ") : "";
      if (!name || name.length > 64)
        throw new BadRequestException("Enter a division name.");
      return this.db.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE placee_staff IN SHARE ROW EXCLUSIVE MODE`;
        const n =
          await tx.$executeRaw`WITH added AS (INSERT INTO staff_division(department_id,name) SELECT d.id,${name} FROM staff_department d WHERE d.name=${department} AND NOT EXISTS(SELECT 1 FROM staff_division WHERE department_id=d.id AND lower(name)=lower(${name})) AND EXISTS(SELECT 1 FROM placee_staff WHERE session_hash=${token(req)} AND role='Super Admin' AND status='Active') RETURNING id) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},${user.email},${"Created " + department + " division"},${name} FROM added`;
        if (!n)
          throw new BadRequestException("Check the division name and session.");
        return { ok: true };
      });
    }
    if (action === "list")
      return {
        divisions: await this.db
          .$queryRaw`SELECT v.id,v.name,d.name AS department FROM staff_division v JOIN staff_department d ON d.id=v.department_id ORDER BY v.name`,
        departments,
        duties,
        pages,
        staff: await this.db
          .$queryRaw`SELECT email,name,department,role,pages,status,temporary,team,supervisor,duties,limited,designation,delegated,payroll_maker AS "payrollMaker",task_actions AS "taskActions",approval_until AS "approvalUntil",(SELECT division_id FROM staff_team WHERE id=team_id) AS "divisionId",staff_no AS "employeeId",COALESCE(session_hash IS NOT NULL AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval,false) AS online,login_ip AS "loginIp",last_activity AS "lastActivity" FROM placee_staff ORDER BY name`,
        events: await this.db
          .$queryRaw`SELECT actor,event,target,created FROM placee_staff_events ORDER BY id DESC LIMIT 50`,
      };
    if (!setup && action !== "save") throw new BadRequestException();
    const role = setup ? "Super Admin" : b.role,
      department = setup ? "Administration" : b.department,
      status = setup ? "Active" : b.status,
      name = String(b.name || "").trim();
    const team =
      String(b.team || "General")
        .trim()
        .slice(0, 64) || "General";
    const delegated =
      role === "Admin"
        ? [
            ...new Set<string>([
              department,
              ...(Array.isArray(b.delegated) ? b.delegated : []),
            ]),
          ]
        : [];
    if (delegated.some((d) => !departments.includes(d)))
      throw new BadRequestException();
    const grants =
      role === "Admin"
        ? delegated.map((d) => routes.get(d)!)
        : assigned(role, department);
    if (
      !name ||
      name.length > 100 ||
      !departments.includes(department) ||
      !["Active", "Suspended", "Inactive", "Deleted"].includes(status) ||
      ![
        "Admin",
        "Super Admin",
        "Department Head",
        "Division Manager",
        "Manager",
        "Team Leader",
        "Executive",
      ].includes(role) ||
      email === user?.email
    )
      throw new BadRequestException(
        "Check staff details. You cannot edit your own access.",
      );
    let taskActions =
      role === "Super Admin" ? actions : (b.taskActions ?? defaults);
    if (
      !Array.isArray(taskActions) ||
      taskActions.some((a) => !actions.includes(a))
    )
      throw new BadRequestException("Invalid task permission.");
    const limited = role !== "Super Admin" && b.limited === true;
    const selected = ["Admin", "Super Admin"].includes(role)
      ? []
      : duties[department].filter(
          (d) =>
            b.duties == null ||
            (Array.isArray(b.duties) && b.duties.includes(d)),
        );
    if (!["Admin", "Super Admin"].includes(role) && !selected.length)
      throw new BadRequestException("Choose at least one work queue.");
    const supervisor =
      String(b.supervisor || "")
        .trim()
        .toLowerCase() || null;
    const secret = password ? await hash(password) : null;
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE placee_staff IN SHARE ROW EXCLUSIVE MODE`;
      if (
        setup &&
        (await tx.$queryRaw<any[]>`SELECT 1 FROM placee_staff LIMIT 1`).length
      )
        throw new ForbiddenException();
      if (
        user &&
        !(
          await tx.$queryRaw<
            any[]
          >`SELECT 1 FROM placee_staff WHERE session_hash=${token(req)} AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval AND role='Super Admin' AND status='Active'`
        ).length
      )
        throw new ForbiddenException();
      const [previous] = await tx.$queryRaw<
        {
          role: string;
          task_actions: string[] | null;
          designation: string;
          department: string;
          division_id: number;
        }[]
      >`SELECT role,task_actions,designation,department,division_id FROM placee_staff JOIN staff_team ON staff_team.id=team_id WHERE email=${email}`;
      if (
        b.taskActions == null &&
        previous?.role === role &&
        previous?.task_actions
      )
        taskActions = previous.task_actions;
      const requested =
        b.divisionId ??
        (previous?.department === department ? previous.division_id : null);
      const designation = String(
        b.designation ?? previous?.designation ?? "",
      ).trim();
      if (
        designation.length > 80 ||
        (b.divisionId != null && !Number.isSafeInteger(b.divisionId))
      )
        throw new BadRequestException();
      const [division] = await tx.$queryRaw<
        { id: number; name: string }[]
      >`SELECT v.id,v.name FROM staff_division v JOIN staff_department d ON d.id=v.department_id WHERE d.name=${department} AND (CASE WHEN ${requested}::int IS NULL THEN v.name='General' ELSE v.id=${requested}::int END)`;
      if (
        !division ||
        (role === "Division Manager" && division.name === "General") ||
        (department !== "Finance" &&
          role === "Manager" &&
          division.name !== "General")
      )
        throw new BadRequestException("Choose a valid division.");
      const [unit] = await tx.$queryRaw<
        { id: number }[]
      >`INSERT INTO staff_team(division_id,name) VALUES(${division.id},${team}) ON CONFLICT(division_id,name) DO UPDATE SET name=excluded.name RETURNING id`;
      if (supervisor) {
        const permitted =
          role === "Executive"
            ? ["Team Leader", "Manager", "Division Manager", "Department Head"]
            : role === "Team Leader"
              ? ["Manager", "Division Manager", "Department Head"]
              : ["Manager", "Division Manager"].includes(role)
                ? ["Department Head"]
                : [];
        const valid = await tx.$queryRaw<
          { email: string }[]
        >`SELECT email FROM placee_staff WHERE email=${supervisor} AND email<>${email} AND status='Active' AND department=${department} AND role=ANY(${permitted}::text[]) AND (role='Department Head' OR (role IN ('Division Manager','Manager') AND team_id IN (SELECT id FROM staff_team WHERE division_id=${division.id})) OR (role='Team Leader' AND team_id=${unit.id}))`;
        if (!valid.length)
          throw new BadRequestException(
            "Select an active supervisor in this department and team.",
          );
      }
      if (!setup && b.create !== true) {
        const detached = await tx.$queryRaw<
          { email: string }[]
        >`UPDATE placee_staff SET supervisor=null WHERE supervisor=${email} AND (${status}<>'Active' OR department<>${department} OR NOT ((${role}='Department Head' AND role IN ('Manager','Division Manager','Team Leader','Executive')) OR (${role} IN ('Division Manager','Manager') AND role IN ('Team Leader','Executive') AND team_id IN (SELECT id FROM staff_team WHERE division_id=${division.id})) OR (${role}='Team Leader' AND team_id=${unit.id} AND role='Executive'))) RETURNING email`;
        for (const report of detached)
          await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${user?.email},${"Supervisor removed " + email},${report.email})`;
      }
      if (setup || b.create === true) {
        if (!secret) throw new BadRequestException("Password required.");
        const count =
          await tx.$executeRaw`INSERT INTO placee_staff(supervisor,duties,limited,team,email,name,department,role,pages,status,secret,temporary) VALUES(${supervisor},${selected}::text[],${limited},${team},${email},${name},${department},${role},${grants}::text[],${status},${secret},${!setup}) ON CONFLICT DO NOTHING`;
        if (!count) throw new BadRequestException("Staff ID already exists.");
      } else {
        const count =
          await tx.$executeRaw`UPDATE placee_staff SET supervisor=${supervisor},duties=${selected}::text[],limited=${limited},team=${team},name=${name},department=${department},role=${role},pages=${grants}::text[],status=${status},session_hash=null,secret=COALESCE(${secret}::text,secret),temporary=temporary OR ${!!secret},blocked=null,failures=0 WHERE email=${email}`;
        if (!count) throw new BadRequestException();
      }
      if (status !== "Active" || role === "Super Admin") {
        const cancelled =
          await tx.$executeRaw`UPDATE staff_exit SET state='Cancelled',resolved_by=${user?.email ?? email},resolved_at=now() WHERE employee=(SELECT staff_no FROM placee_staff WHERE email=${email}) AND state='Pending'`;
        if (cancelled)
          await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${user?.email ?? email},'Offboarding cancelled by staff change',${email})`;
      }
      const hours = b.approvalHours ?? 0;
      if (
        ![0, 1, 4, 8, 24].includes(hours) ||
        (hours &&
          (limited ||
            status !== "Active" ||
            ![
              "Admin",
              "Department Head",
              "Manager",
              "Division Manager",
              "Team Leader",
            ].includes(role) ||
            !taskActions.includes("View") ||
            taskActions.includes("Approve")))
      )
        throw new BadRequestException("Check temporary approval settings.");
      const maker = b.payrollMaker === true;
      if (
        maker &&
        (department !== "Finance" ||
          division.name !== "Payroll" ||
          role !== "Division Manager" ||
          limited ||
          status !== "Active")
      )
        throw new BadRequestException(
          "Payroll preparation requires an active unrestricted Finance Payroll Division Manager.",
        );
      await tx.$executeRaw`UPDATE placee_staff SET payroll_maker=${maker},approval_until=CASE WHEN ${hours}::int>0 THEN clock_timestamp()+make_interval(hours=>${hours}::int) ELSE NULL END,task_actions=${taskActions}::text[],team_id=${unit.id},delegated=${delegated}::text[],designation=${designation} WHERE email=${email}`;
      await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${user?.email || email},${[action, department, division.name, team, designation, role, status, supervisor || "unassigned", ...grants, ...selected, "tasks=" + taskActions.join(","), "payroll maker=" + maker, "temporary approval hours=" + hours, limited ? "restricted" : "standard", secret ? "password set" : ""].join(" ")},${email})`;
    });
    return { ok: true };
  }
}
