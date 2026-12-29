import { staffIdleInterval } from "./session-policy";
﻿import {
  Body,
  Controller,
  Header,
  Post,
  Req,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { requireStaff, ipOf, token } from "./access";

function date(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^20\d\d-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw new BadRequestException("Choose a valid date.");
  return value;
}
function minutes(v: string) {
  if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v))
    throw new BadRequestException("Choose a valid shift time.");
  return Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
}
@Controller("admin/time")
export class TimeController {
  constructor(private db: PrismaService) {}
  @Post()
  @Header("Cache-Control", "no-store")
  async run(
    @Req() req: Parameters<typeof requireStaff>[1],
    @Body() body: Record<string, any>,
  ) {
    if (!req.headers.origin) throw new ForbiddenException();
    const user = await requireStaff(this.db, req, "");
    const me = user.employeeId;
    const root = user.role === "Super Admin";
    const hr =
      user.department === "HR" &&
      !user.tasksOnly &&
      user.role === "Manager" &&
      user.duties?.includes("Attendance") &&
      !user.limited;
    const lead =
      [
        "Team Leader",
        "Manager",
        "Department Head",
        "Division Manager",
      ].includes(user.role) && !user.limited;
    const { action } = body;
    const employee = body.employee ?? me;
    if (
      !Number.isSafeInteger(employee) ||
      employee < 1 ||
      employee > 2147483647
    )
      throw new BadRequestException();
    return this.db.$transaction(async (tx) => {
      const [target] = await tx.$queryRaw<
        {
          supervisor: string | null;
          role: string;
          department: string;
          today: string;
        }[]
      >`SELECT supervisor,role,department,(now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today FROM placee_staff WHERE staff_no=${employee} AND status='Active' FOR UPDATE`;
      if (!target) throw new ForbiddenException();
      const self = employee === me;
      const manager =
        lead &&
        target.supervisor === user.email &&
        target.department === user.department;
      const review =
        !self && (root || (hr && target.role !== "Super Admin") || manager);
      if (!self && !review) throw new ForbiddenException();
      const { today } = target;
      const audit = (event: string) =>
        tx.$executeRaw`INSERT INTO placee_staff_events(actor,ip,event,target) VALUES(${user.email},${ipOf(req)},${event},${"PL-" + employee})`;
      if (action === "policy") {
        if (!root || !self || target.role !== "Super Admin")
          throw new ForbiddenException();
        const { grace, unscheduled, revision } = body;
        if (
          !Number.isInteger(grace) ||
          grace < 0 ||
          grace > 1439 ||
          typeof unscheduled !== "boolean" ||
          !Number.isSafeInteger(revision)
        )
          throw new BadRequestException(
            "Check the grace period and policy version.",
          );
        const updated =
          await tx.$executeRaw`UPDATE attendance_policy SET revision=revision+1,grace=${grace},unscheduled=${unscheduled} WHERE singleton AND revision=${revision} AND EXISTS(SELECT 1 FROM placee_staff WHERE staff_no=${me} AND session_hash=${token(req)} AND NOT temporary AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval)`;
        if (!updated)
          throw new ConflictException(
            "Policy or session changed. Refresh and try again.",
          );
        await audit(
          "Attendance policy v" +
            (revision + 1) +
            " grace=" +
            grace +
            " unscheduled=" +
            unscheduled,
        );
        return { ok: true };
      }
      const [policy] = await tx.$queryRaw<
        { revision: number; grace: number; unscheduled: boolean }[]
      >`SELECT revision,grace,unscheduled FROM attendance_policy WHERE singleton FOR SHARE`;
      if (action === "view") {
        const people =
          await tx.$queryRaw`SELECT staff_no AS id,name,department,(SELECT count(*)::int FROM staff_leave WHERE employee=staff_no AND state='Pending') AS pending FROM placee_staff WHERE status='Active' AND staff_no<>${me} AND (${root} OR (${!!hr} AND role<>'Super Admin') OR (${lead} AND supervisor=${user.email} AND department=${user.department})) ORDER BY department,name`;
        const days =
          await tx.$queryRaw`SELECT day::text,to_char(starts,'HH24:MI') AS starts,to_char(ends,'HH24:MI') AS ends,arrived,left_at AS departure,
 floor(extract(epoch FROM (COALESCE(left_at,now())-arrived))/60)::int AS minutes,
 grace_minutes AS grace,greatest(0,floor(extract(epoch FROM ((arrived AT TIME ZONE 'Asia/Kolkata')-(day+starts)))/60)-grace_minutes)::int AS late
 FROM staff_days WHERE employee=${employee} AND (day>=${today}::date-30 OR (arrived IS NOT NULL AND left_at IS NULL)) ORDER BY day`;
        const leaves =
          await tx.$queryRaw`SELECT id,first_day::text AS start,last_day::text AS finish,kind,state FROM staff_leave WHERE employee=${employee} AND (state='Pending' OR last_day>=${today}::date-30) ORDER BY id DESC`;
        return {
          today,
          me,
          people,
          days,
          leaves,
          review,
          policy,
          canSetPolicy: root && self,
          scheduled: (
            await tx.$queryRaw<
              { scheduled: boolean }[]
            >`SELECT EXISTS(SELECT 1 FROM staff_days WHERE employee=${employee} AND starts IS NOT NULL AND arrived IS NULL AND (day=${today}::date OR (day=${today}::date-1 AND starts>ends AND ends>(now() AT TIME ZONE 'Asia/Kolkata')::time))) AS scheduled`
          )[0].scheduled,
          schedule: review || root,
        };
      }
      if (action === "shift" || action === "clear") {
        if (!review && !(root && self)) throw new ForbiddenException();
        const day = date(body.day);
        if (day < today)
          throw new BadRequestException("Past shifts are locked.");
        if (action === "clear") {
          if (
            !(await tx.$executeRaw`DELETE FROM staff_days WHERE employee=${employee} AND day=${day}::date AND arrived IS NULL`)
          )
            throw new ConflictException("Shift unavailable or started.");
          await audit("Removed shift " + day);
        } else {
          const { starts, ends } = body;
          const duration = (minutes(ends) - minutes(starts) + 1440) % 1440;
          if (!duration)
            throw new BadRequestException("Start and end must differ.");
          const overlap = await tx.$queryRaw<
            unknown[]
          >`SELECT 1 FROM staff_days WHERE employee=${employee} AND day<>${day}::date AND starts IS NOT NULL AND (day+starts)<(${day}::date+${starts}::time+${duration}::int*interval '1 minute') AND (day+ends+CASE WHEN ends<starts THEN interval '1 day' ELSE interval '0 days' END)>(${day}::date+${starts}::time)`;
          if (overlap.length)
            throw new ConflictException("Shift overlaps another shift.");
          if (
            !(await tx.$executeRaw`INSERT INTO staff_days(employee,day,starts,ends) SELECT ${employee},${day}::date,${starts}::time,${ends}::time WHERE NOT EXISTS(SELECT 1 FROM staff_leave WHERE employee=${employee} AND state='Approved' AND ${day}::date BETWEEN first_day AND last_day) ON CONFLICT(employee,day) DO UPDATE SET starts=excluded.starts,ends=excluded.ends WHERE staff_days.arrived IS NULL`)
          )
            throw new ConflictException("Shift started or leave approved.");
          await audit("Shift " + day + " " + starts + "-" + ends);
        }
      } else if (action === "in") {
        if (!self) throw new ForbiddenException();
        const [previous] = await tx.$queryRaw<
          { day: string }[]
        >`SELECT day::text FROM staff_days WHERE employee=${me} AND day=${today}::date-1 AND starts>ends AND ends>(now() AT TIME ZONE 'Asia/Kolkata')::time AND arrived IS NULL`;
        const day = previous?.day || today;
        if (
          !(await tx.$executeRaw`INSERT INTO staff_days(employee,day,arrived,grace_minutes) SELECT ${me},${day}::date,now(),${policy.grace} WHERE (${policy.unscheduled} OR EXISTS(SELECT 1 FROM staff_days WHERE employee=${me} AND day=${day}::date AND starts IS NOT NULL)) AND NOT EXISTS(SELECT 1 FROM staff_leave WHERE employee=${me} AND state='Approved' AND ${day}::date BETWEEN first_day AND last_day) AND NOT EXISTS(SELECT 1 FROM staff_days WHERE employee=${me} AND arrived IS NOT NULL AND left_at IS NULL) ON CONFLICT(employee,day) DO UPDATE SET arrived=now(),grace_minutes=excluded.grace_minutes WHERE staff_days.arrived IS NULL`)
        )
          throw new ConflictException(
            "Check your shift, existing check-in or approved leave.",
          );
        await audit("Check-in " + day);
      } else if (action === "out") {
        if (!self) throw new ForbiddenException();
        if (
          !(await tx.$executeRaw`UPDATE staff_days SET left_at=now() WHERE employee=${me} AND arrived IS NOT NULL AND left_at IS NULL`)
        )
          throw new ConflictException("No active check-in.");
        await audit("Check-out");
      } else if (action === "apply") {
        if (!self) throw new ForbiddenException();
        const start = date(body.start),
          finish = date(body.finish);
        if (
          start < today ||
          finish < start ||
          !["Casual", "Sick", "Annual", "Unpaid"].includes(body.kind)
        )
          throw new BadRequestException("Check leave dates and type.");
        if (
          !(await tx.$executeRaw`INSERT INTO staff_leave(employee,first_day,last_day,kind) SELECT ${me},${start}::date,${finish}::date,${body.kind} WHERE NOT EXISTS(SELECT 1 FROM staff_leave WHERE employee=${me} AND state IN ('Pending','Approved') AND first_day<=${finish}::date AND last_day>=${start}::date) AND NOT EXISTS(SELECT 1 FROM staff_days WHERE employee=${me} AND arrived IS NOT NULL AND day BETWEEN ${start}::date AND ${finish}::date)`)
        )
          throw new ConflictException(
            "Dates overlap attendance or another leave request.",
          );
        await audit("Leave requested " + start + " to " + finish);
      } else if (["Approved", "Declined", "Withdrawn"].includes(action)) {
        if (action === "Withdrawn" ? !self : !review)
          throw new ForbiddenException();
        if (!Number.isInteger(body.id)) throw new BadRequestException();
        const [changed] = await tx.$queryRaw<
          { id: number }[]
        >`UPDATE staff_leave l SET state=${action},reviewer=${user.email} WHERE employee=${employee} AND id=${body.id} AND state='Pending' AND (${action}<>'Approved' OR NOT EXISTS(SELECT 1 FROM staff_days WHERE employee=${employee} AND arrived IS NOT NULL AND day BETWEEN l.first_day AND l.last_day)) RETURNING id`;
        if (!changed)
          throw new ConflictException(
            "Request changed or attendance recorded.",
          );
        if (action === "Approved")
          await tx.$executeRaw`DELETE FROM staff_days d USING staff_leave l WHERE l.id=${body.id} AND d.employee=l.employee AND d.day BETWEEN l.first_day AND l.last_day AND d.arrived IS NULL`;
        await audit("Leave #" + body.id + " " + action);
      } else throw new BadRequestException();
      return { ok: true };
    });
  }
}
