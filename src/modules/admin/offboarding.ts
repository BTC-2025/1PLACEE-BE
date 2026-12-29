import { staffIdleInterval } from "./session-policy";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";

export async function initExits(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS staff_exit(id serial PRIMARY KEY,employee integer NOT NULL REFERENCES placee_staff(staff_no),requested_by text NOT NULL,requested_at timestamptz NOT NULL DEFAULT now(),state text NOT NULL DEFAULT 'Pending',resolved_by text,resolved_at timestamptz)`;
  await db.$executeRaw`CREATE UNIQUE INDEX IF NOT EXISTS one_pending_exit ON staff_exit(employee) WHERE state='Pending'`;
}

type Actor = {
  email: string;
  role: string;
  department: string;
  limited: boolean;
  tasksOnly: boolean;
  duties: string[] | null;
};
export function canStartExit(actor: Actor) {
  return (
    actor.role === "Super Admin" ||
    (actor.department === "HR" &&
      actor.role === "Manager" &&
      !actor.limited &&
      !actor.tasksOnly &&
      !!actor.duties?.includes("Offboarding"))
  );
}
export async function exitReview(
  db: PrismaService,
  actor: Actor,
  session: string,
  ip: string,
  body: Record<string, unknown>,
) {
  const { action, employee, request } = body;
  const root = actor.role === "Super Admin";
  if (
    !canStartExit(actor) ||
    (!root && !["exitInfo", "startExit"].includes(String(action)))
  )
    throw new ForbiddenException();
  if (
    typeof employee !== "number" ||
    !Number.isInteger(employee) ||
    employee < 1 ||
    employee > 2147483647
  )
    throw new BadRequestException();
  return db.$transaction(async (tx) => {
    if (action !== "exitInfo")
      await tx.$executeRaw`LOCK TABLE placee_staff IN SHARE ROW EXCLUSIVE MODE`;
    const [person] = await tx.$queryRaw<
      { email: string; pending: number | null; maker: string | null }[]
    >`SELECT email,(SELECT requested_by FROM staff_exit WHERE employee=s.staff_no AND state='Pending') AS maker,(SELECT id FROM staff_exit WHERE employee=s.staff_no AND state='Pending') AS pending FROM placee_staff s WHERE staff_no=${employee} AND email<>${actor.email} AND status='Active' AND role<>'Super Admin' AND EXISTS(SELECT 1 FROM placee_staff WHERE email=${actor.email} AND session_hash=${session} AND status='Active' AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval) FOR UPDATE OF s`;
    if (!person) throw new ForbiddenException();
    const [checks] = await tx.$queryRaw<
      {
        tasks: number;
        reports: number;
        attendance: number;
        leave: number;
        shifts: number;
      }[]
    >`SELECT
(SELECT count(*)::int FROM placee_work WHERE owner=${person.email} AND archived_at IS NULL AND stage<>'Completed') AS tasks,
(SELECT count(*)::int FROM placee_staff WHERE supervisor=${person.email} AND status='Active') AS reports,
(SELECT count(*)::int FROM staff_days WHERE employee=${employee} AND arrived IS NOT NULL AND left_at IS NULL) AS attendance,
(SELECT count(*)::int FROM staff_leave WHERE employee=${employee} AND state='Pending') AS leave,
(SELECT count(*)::int FROM staff_days WHERE employee=${employee} AND day>=(now() AT TIME ZONE 'Asia/Kolkata')::date AND starts IS NOT NULL AND arrived IS NULL) AS shifts`;
    if (action === "exitInfo")
      return {
        checks,
        request: person.pending,
        canCancel: root,
        canFinish: root && person.maker !== actor.email,
      };
    let event: string;
    if (action === "startExit") {
      if (person.pending) throw new BadRequestException("Already pending.");
      await tx.$executeRaw`INSERT INTO staff_exit(employee,requested_by) VALUES(${employee},${actor.email})`;
      event = "Offboarding requested";
    } else {
      if (!root || !person.pending || person.pending !== request)
        throw new ForbiddenException();
      const finish = action === "finishExit";
      if (!finish && action !== "cancelExit") throw new BadRequestException();
      if (finish) {
        if (person.maker === actor.email)
          throw new ForbiddenException("Another Super Admin must approve.");
        if (Object.values(checks).some(Boolean))
          throw new BadRequestException(
            "Clear pending items and refresh before closing access.",
          );
        await tx.$executeRaw`UPDATE placee_staff SET status='Inactive',session_hash=NULL,expires=NULL,approval_until=NULL,supervisor=NULL WHERE staff_no=${employee}`;
        await tx.$executeRaw`UPDATE placee_staff SET supervisor=NULL WHERE supervisor=${person.email}`;
      }
      await tx.$executeRaw`UPDATE staff_exit SET state=${finish ? "Completed" : "Cancelled"},resolved_at=now(),resolved_by=${actor.email} WHERE id=${person.pending}`;
      event = finish ? "Offboarding completed" : "Offboarding cancelled";
    }
    await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${actor.email},${event},${person.email})`;
    return { ok: true };
  });
}
