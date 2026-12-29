import { staffIdleInterval } from "./session-policy";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";

export async function initPerformance(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS staff_review(
id serial PRIMARY KEY, employee integer NOT NULL REFERENCES placee_staff(staff_no),
division_id integer NOT NULL REFERENCES staff_division(id), period text NOT NULL,
summary text NOT NULL, submitted timestamptz NOT NULL DEFAULT now(),
reviewer integer REFERENCES placee_staff(staff_no),feedback text,next_goal text,
reviewed timestamptz,acknowledged timestamptz, UNIQUE(employee,period))`;
}

function note(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 1500)
    throw new BadRequestException("Enter 1 to 1500 characters per field.");
  return value.trim();
}
type Actor = {
  employeeId: number;
  email: string;
  role: string;
  limited: boolean;
  divisionId: number;
  department: string;
};
export async function performance(
  db: PrismaService,
  user: Actor,
  session: string,
  ip: string,
  b: Record<string, unknown>,
) {
  const me = user.employeeId;
  const root = user.role === "Super Admin";
  const supervisor =
    !user.limited &&
    ["Manager", "Department Head", "Division Manager", "Team Leader"].includes(
      user.role,
    );
  return db.$transaction(async (tx) => {
    const [clock] = await tx.$queryRaw<
      { month: string }[]
    >`SELECT to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month FROM placee_staff WHERE staff_no=${me} AND session_hash=${session} AND status='Active' AND NOT temporary AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval FOR SHARE`;
    if (!clock) throw new ForbiddenException();
    const staff =
      root || supervisor
        ? await tx.$queryRaw<
            { id: number; name: string; department: string; division: number }[]
          >`SELECT s.staff_no AS id,s.name,s.department,t.division_id AS division FROM placee_staff s JOIN staff_team t ON t.id=s.team_id WHERE s.status='Active' AND s.role<>'Super Admin' AND s.staff_no<>${me} AND (${root} OR (s.supervisor=${user.email} AND s.department=${user.department} AND (${user.role === "Department Head"} OR t.division_id=${user.divisionId}))) ORDER BY s.name`
        : [];
    const employee = b.employee ?? me;
    const own = employee === me;
    const person = staff.find((p) => p.id === employee);
    if (!own && !person) throw new ForbiddenException();
    const id = person?.id ?? me;
    const division = person?.division ?? user.divisionId;
    if (!own) {
      const [current] = await tx.$queryRaw<
        { id: number }[]
      >`SELECT s.staff_no AS id FROM placee_staff s JOIN staff_team t ON t.id=s.team_id WHERE s.staff_no=${id} AND s.status='Active' AND s.role<>'Super Admin' AND t.division_id=${division} AND (${root} OR (s.supervisor=${user.email} AND s.department=${user.department})) FOR SHARE OF s`;
      if (!current) throw new ForbiddenException();
    }
    let change: { id: number }[] = [];
    if (b.action === "submitReview") {
      if (!own || root) throw new ForbiddenException();
      if (
        typeof b.period !== "string" ||
        !/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(b.period) ||
        b.period > clock.month
      )
        throw new BadRequestException("Choose a valid month up to this month.");
      change =
        await tx.$queryRaw`INSERT INTO staff_review(employee,division_id,period,summary) VALUES(${me},${division},${b.period},${note(b.summary)}) ON CONFLICT DO NOTHING RETURNING id`;
      if (!change.length)
        throw new BadRequestException("Already submitted for this month.");
    }
    if (b.action === "giveFeedback" || b.action === "ackReview") {
      if (
        typeof b.id !== "number" ||
        !Number.isSafeInteger(b.id) ||
        b.id < 1 ||
        b.id > 2147483647
      )
        throw new BadRequestException();
      if (b.action === "giveFeedback") {
        if (own) throw new ForbiddenException();
        change =
          await tx.$queryRaw`UPDATE staff_review SET reviewer=${me},feedback=${note(b.feedback)},next_goal=${note(b.goal)},reviewed=now() WHERE id=${b.id} AND employee=${id} AND (${root} OR division_id=${division}) AND reviewed IS NULL RETURNING id`;
      } else {
        if (!own) throw new ForbiddenException();
        change =
          await tx.$queryRaw`UPDATE staff_review SET acknowledged=now() WHERE id=${b.id} AND employee=${me} AND reviewed IS NOT NULL AND acknowledged IS NULL RETURNING id`;
      }
      if (!change.length)
        throw new ForbiddenException("Review changed or access denied.");
    }
    if (change.length)
      await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ip},${user.email},${String(b.action)},${"Review #" + change[0].id + " / PL-" + id})`;
    const reviews =
      await tx.$queryRaw`SELECT r.id,r.period,r.summary,r.feedback,r.next_goal AS goal,r.acknowledged,r.reviewed,s.name AS reviewer FROM staff_review r LEFT JOIN placee_staff s ON s.staff_no=r.reviewer WHERE r.employee=${id} AND (${own || root} OR r.division_id=${division}) ORDER BY r.period DESC`;
    return { me, month: clock.month, canSubmit: own && !root, staff, reviews };
  });
}
