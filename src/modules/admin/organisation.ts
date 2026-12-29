import { PrismaService } from "../../prisma/prisma.service";

const finance = [
  "Purchase Accounts",
  "Sales Accounts",
  "Warehouse Accounts",
  "Seller Settlements",
  "GST & Tax",
  "Refunds",
  "Payment Reconciliation",
  "Payroll",
  "Financial Audit",
];

export async function initOrganisation(
  db: PrismaService,
  departments: string[],
) {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`LOCK TABLE placee_staff IN SHARE ROW EXCLUSIVE MODE`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS staff_migrations(name text PRIMARY KEY)`;
    if (
      await tx.$executeRaw`INSERT INTO staff_migrations VALUES ('legacy_roles') ON CONFLICT DO NOTHING`
    ) {
      await tx.$executeRaw`UPDATE placee_staff SET role=CASE WHEN role='Admin' THEN 'Manager' ELSE 'Executive' END,session_hash=null WHERE role IN ('Admin','Staff')`;
    }
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS staff_department(id serial PRIMARY KEY,name text UNIQUE NOT NULL)`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS staff_division(id serial PRIMARY KEY,department_id int NOT NULL REFERENCES staff_department(id),name text NOT NULL, UNIQUE(department_id,name))`;
    await tx.$executeRaw`CREATE TABLE IF NOT EXISTS staff_team(id serial PRIMARY KEY,division_id int NOT NULL REFERENCES staff_division(id),name text NOT NULL, UNIQUE(division_id,name))`;
    await tx.$executeRaw`ALTER TABLE placee_staff ADD COLUMN IF NOT EXISTS team_id int REFERENCES staff_team(id), ADD COLUMN IF NOT EXISTS designation text NOT NULL DEFAULT ''`;
    await tx.$executeRaw`ALTER TABLE placee_work ADD COLUMN IF NOT EXISTS division_id int REFERENCES staff_division(id), ADD COLUMN IF NOT EXISTS submitted_by text`;
    await tx.$executeRaw`INSERT INTO staff_department(name) SELECT unnest(${departments}::text[]) UNION SELECT department FROM placee_staff UNION SELECT department FROM placee_work ON CONFLICT DO NOTHING`;
    await tx.$executeRaw`INSERT INTO staff_division(department_id,name) SELECT id,'General' FROM staff_department UNION SELECT id,unnest(${finance}::text[]) FROM staff_department WHERE name='Finance' ON CONFLICT DO NOTHING`;
    await tx.$executeRaw`INSERT INTO staff_team(division_id,name) SELECT DISTINCT v.id,s.team FROM placee_staff s JOIN staff_department d ON d.name=s.department JOIN staff_division v ON v.department_id=d.id WHERE s.team_id IS NULL AND v.name='General' ON CONFLICT DO NOTHING`;
    await tx.$executeRaw`UPDATE placee_staff s SET team_id=t.id FROM staff_team t JOIN staff_division v ON v.id=t.division_id JOIN staff_department d ON d.id=v.department_id WHERE s.team_id IS NULL AND s.department=d.name AND v.name='General' AND t.name=s.team`;
    await tx.$executeRaw`UPDATE placee_work w SET division_id=v.id FROM staff_division v JOIN staff_department d ON d.id=v.department_id WHERE w.division_id IS NULL AND w.department=d.name AND v.name='General'`;
  });
}
