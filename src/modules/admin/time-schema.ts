import { PrismaService } from "../../prisma/prisma.service";
export async function initTime(db: PrismaService) {
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS staff_days(employee int REFERENCES placee_staff(staff_no),day date,starts time,ends time,arrived timestamptz,left_at timestamptz,PRIMARY KEY(employee,day))`;
  await db.$executeRaw`ALTER TABLE staff_days ADD COLUMN IF NOT EXISTS grace_minutes integer NOT NULL DEFAULT 0`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS attendance_policy(singleton boolean PRIMARY KEY CHECK(singleton),revision integer NOT NULL DEFAULT 1,grace integer NOT NULL DEFAULT 0 CHECK(grace BETWEEN 0 AND 1439),unscheduled boolean NOT NULL DEFAULT true)`;
  await db.$executeRaw`INSERT INTO attendance_policy(singleton) VALUES(true) ON CONFLICT DO NOTHING`;
  await db.$executeRaw`CREATE UNIQUE INDEX IF NOT EXISTS staff_open_clock ON staff_days(employee) WHERE arrived IS NOT NULL AND left_at IS NULL`;
  await db.$executeRaw`CREATE TABLE IF NOT EXISTS staff_leave(id serial PRIMARY KEY,employee int NOT NULL REFERENCES placee_staff(staff_no),first_day date NOT NULL,last_day date NOT NULL,kind text NOT NULL,state text NOT NULL DEFAULT 'Pending',reviewer text,created timestamptz DEFAULT now())`;
}
