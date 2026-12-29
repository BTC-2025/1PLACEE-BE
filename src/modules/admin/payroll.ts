import { staffIdleInterval } from "./session-policy";
import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
export async function initPayroll(db: PrismaService) {
  await db.$executeRaw`ALTER TABLE placee_staff ADD COLUMN IF NOT EXISTS payroll_maker boolean NOT NULL DEFAULT false`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS staff_payroll(
employee integer NOT NULL REFERENCES placee_staff(staff_no),period date NOT NULL,
revision integer NOT NULL, maker integer NOT NULL REFERENCES placee_staff(staff_no),
gross bigint NOT NULL CHECK(gross>=0),deductions bigint NOT NULL CHECK(deductions BETWEEN 0 AND gross),
attendance jsonb NOT NULL, state text NOT NULL DEFAULT 'Pending', reason text, checker integer REFERENCES placee_staff(staff_no),
created timestamptz NOT NULL DEFAULT now(), decided timestamptz,
PRIMARY KEY(employee,period,revision), CHECK(employee<>maker AND (checker IS NULL OR (checker<>maker AND checker<>employee))))`;
}
function paise(v: unknown) {
  if (typeof v !== "string" || !/^\d{1,10}(?:\.\d{1,2})?$/.test(v))
    throw new BadRequestException(
      "Enter rupees with up to two decimal places.",
    );
  const [whole, part = ""] = v.split(".");
  return Number(whole) * 100 + Number(part.padEnd(2, "0"));
}
type Actor = { employeeId: number; email: string };
export async function payroll(
  db: PrismaService,
  user: Actor,
  session: string,
  ip: string,
  b: Record<string, unknown>,
) {
  return db.$transaction(async (tx) => {
    const me = user.employeeId;
    const [actor] = await tx.$queryRaw<
      { maker: boolean; root: boolean; last: string }[]
    >`SELECT (s.payroll_maker AND NOT s.limited AND s.role='Division Manager' AND s.department='Finance' AND v.name='Payroll') AS maker,s.role='Super Admin' AS root,to_char(date_trunc('month',now() AT TIME ZONE 'Asia/Kolkata')-interval '1 month','YYYY-MM') AS last FROM placee_staff s JOIN staff_team t ON t.id=s.team_id JOIN staff_division v ON v.id=t.division_id WHERE s.staff_no=${me} AND s.session_hash=${session} AND s.status='Active' AND NOT s.temporary AND s.expires>now() AND s.last_activity>now()-${staffIdleInterval()}::interval FOR SHARE OF s`;
    if (!actor) throw new ForbiddenException();
    const period = b.period ?? actor.last;
    if (
      typeof period !== "string" ||
      !/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(period) ||
      period > actor.last
    )
      throw new BadRequestException("Choose a completed month.");
    const start = period + "-01",
      employee = b.employee ?? me,
      own = employee === me;
    const manage = actor.root || actor.maker;
    if (!own && !manage) throw new ForbiddenException();
    if (
      typeof employee !== "number" ||
      !Number.isInteger(employee) ||
      employee < 1 ||
      employee > 2147483647
    )
      throw new BadRequestException();
    if (!own) {
      const [target] = await tx.$queryRaw<
        { id: number }[]
      >`SELECT staff_no AS id FROM placee_staff WHERE staff_no=${employee} AND role<>'Super Admin' AND status<>'Deleted' FOR UPDATE`;
      if (!target) throw new ForbiddenException();
    }
    const people = manage
      ? await tx.$queryRaw`SELECT staff_no AS id,name,department FROM placee_staff WHERE staff_no<>${me} AND role<>'Super Admin' AND status<>'Deleted' ORDER BY name`
      : [];
    const [summary] = await tx.$queryRaw<
      {
        days: number;
        minutes: number;
        open: number;
        late: number;
        pending: number;
        leave: number;
      }[]
    >`SELECT count(left_at)::int AS days,coalesce(sum(floor(extract(epoch FROM (left_at-arrived))/60)),0)::int AS minutes,
count(*) FILTER(WHERE arrived IS NOT NULL AND left_at IS NULL)::int AS open,
coalesce(sum(greatest(0,floor(extract(epoch FROM ((arrived AT TIME ZONE 'Asia/Kolkata')-(day+starts)))/60)-grace_minutes)),0)::int AS late,
(SELECT count(*)::int FROM staff_leave WHERE employee=${employee} AND state='Pending' AND first_day<${start}::date+interval '1 month' AND last_day>=${start}::date) AS pending,
(SELECT coalesce(sum(least(last_day,(${start}::date+interval '1 month')::date-1)-greatest(first_day,${start}::date)+1),0)::int FROM staff_leave WHERE employee=${employee} AND state='Approved' AND first_day<${start}::date+interval '1 month' AND last_day>=${start}::date) AS leave
FROM staff_days WHERE employee=${employee} AND day>=${start}::date AND day<${start}::date+interval '1 month'`;
    const latest = async () =>
      (
        await tx.$queryRaw<
          { revision: number; maker: number; state: string; current: boolean }[]
        >`SELECT revision,maker,state,reason,gross::text AS gross,deductions::text AS deductions,(gross-deductions)::text AS net,attendance,attendance=${JSON.stringify(summary)}::jsonb AS current FROM staff_payroll WHERE employee=${employee} AND period=${start}::date AND (NOT ${own} OR state='Approved') ORDER BY revision DESC LIMIT 1`
      )[0] ?? null;
    let row = await latest();
    if (b.action !== "payroll") {
      if (own || (b.action === "draftPay" ? !actor.maker : !actor.root))
        throw new ForbiddenException();
      if (b.revision !== (row?.revision ?? 0))
        throw new ConflictException("Refresh before continuing.");
      if (b.action !== "returnPay" && (summary.open || summary.pending))
        throw new ConflictException(
          "Resolve open attendance and pending leave first.",
        );
      if (b.action === "draftPay") {
        if (row && row.state !== "Returned")
          throw new ConflictException(
            "This month already has a draft or approval.",
          );
        const gross = paise(b.gross),
          deductions = paise(b.deductions);
        if (deductions > gross)
          throw new BadRequestException("Deductions exceed gross pay.");
        await tx.$executeRaw`INSERT INTO staff_payroll(employee,period,revision,maker,gross,deductions,attendance) VALUES(${employee},${start}::date,${Number(b.revision) + 1},${me},${gross},${deductions},${JSON.stringify(summary)}::jsonb)`;
      } else {
        if (!row || row.state !== "Pending" || row.maker === me)
          throw new ForbiddenException();
        const approve = b.action === "approvePay";
        if (approve && !row.current)
          throw new ConflictException(
            "Attendance changed. Return for recalculation.",
          );
        const reason = typeof b.reason === "string" ? b.reason.trim() : "";
        if (!approve && (!reason || reason.length > 300))
          throw new BadRequestException("Enter a short reason.");
        await tx.$executeRaw`UPDATE staff_payroll SET state=${approve ? "Approved" : "Returned"},checker=${me},decided=now(),reason=${approve ? null : reason} WHERE employee=${employee} AND period=${start}::date AND revision=${row.revision}`;
      }
      row = await latest();
      await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${user.email},${String(b.action) + " " + period + " v" + row.revision},${"PL-" + employee})`;
    }
    return {
      period,
      last: actor.last,
      people,
      summary,
      row,
      canDraft: !own && actor.maker && (!row || row.state === "Returned"),
      canApprove:
        !own && actor.root && row?.state === "Pending" && row.maker !== me,
    };
  });
}
