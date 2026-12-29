import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import type { PrismaService } from "../../prisma/prisma.service";
import { checkRateLimit } from "../notifications-analytics";

const COOKIE_NAME = "placee_biz_session";
const SEAT_ROLES = new Set(["BUYER", "SELLER_OPS", "FINANCE"]);

export async function initBusinessAccountTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS business_seat (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      "passwordHash" TEXT NOT NULL,
      permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "createdBy" TEXT NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_business_seat_account ON business_seat (account, role)
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS business_session (
      "tokenHash" TEXT PRIMARY KEY,
      "seatId" TEXT NOT NULL REFERENCES business_seat(id) ON DELETE CASCADE,
      account TEXT NOT NULL,
      "expiresAt" TIMESTAMPTZ NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hex] = stored.split(":");
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, "hex");
  const actual = scryptSync(password, salt, 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function readCookie(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return "";
}

function cleanStr(val: unknown, max: number): string {
  return typeof val === "string" ? val.trim().slice(0, max) : "";
}

function seatLimitForTier(tier: string | null | undefined): number {
  const t = (tier || "").toLowerCase();
  if (t.includes("platinum")) return 25;
  if (t.includes("gold")) return 10;
  if (t.includes("silver")) return 3;
  return 2;
}

export async function resolveBusinessSeat(
  prisma: PrismaService,
  cookieHeader: string | undefined,
) {
  const raw = readCookie(cookieHeader, COOKIE_NAME);
  if (!raw) return null;
  const digest = hashToken(raw);
  const [row] = await prisma.$queryRaw<
    Array<{
      seatId: string;
      account: string;
      email: string;
      name: string;
      role: string;
      permissions: unknown;
      companyName: string;
      kycStatus: string;
    }>
  >`
    SELECT s.id AS "seatId", s.account, s.email, s.name, s.role, s.permissions,
      b."companyName", b."kycStatus"
    FROM business_session sess
    JOIN business_seat s ON s.id = sess."seatId"
    JOIN "BusinessAccount" b ON b.id = s.account
    JOIN "User" u ON u.id = b."userId"
    WHERE sess."tokenHash" = ${digest}
      AND sess."expiresAt" > now()
      AND s."isActive" = true
      AND u."isActive" = true
  `;
  return row ?? null;
}

export async function handleBusinessAccounts(
  prisma: PrismaService,
  req: { headers: { cookie?: string } },
  res: { setHeader: (k: string, v: string) => void } | undefined,
  body: Record<string, unknown>,
) {
  const action = cleanStr(body.action, 40) || "me";

  if (action === "logout") {
    const raw = readCookie(req.headers.cookie, COOKIE_NAME);
    if (raw) {
      await prisma.$executeRaw`DELETE FROM business_session WHERE "tokenHash" = ${hashToken(raw)}`;
    }
    res?.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  }

  if (action === "register_primary") {
    const email = cleanStr(body.email, 150).toLowerCase();
    if (!checkRateLimit(`biz-reg:${email || "anon"}`, 20)) {
      throw new HttpException("Too many registration attempts. Try again shortly.", 429);
    }
    const companyName = cleanStr(body.companyName, 150);
    const gstin = cleanStr(body.gstin, 30).toUpperCase();
    const name = cleanStr(body.name, 100);
    const password = typeof body.password === "string" ? body.password : "";
    if (!companyName || !gstin || !name || !email.includes("@") || password.length < 8) {
      throw new BadRequestException("Provide companyName, gstin, name, valid email, and password (8+ chars).");
    }
    const existingSeat = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM business_seat WHERE email = ${email}`;
    if (existingSeat.length) throw new ConflictException("Email already registered.");

    const rawToken = randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 8 * 3600 * 1000);
    const seatId = randomUUID();

    const account = await prisma.$transaction(async (tx) => {
      let [biz] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "BusinessAccount" WHERE upper(gstin) = ${gstin}`;
      if (biz) {
        const [hasPrimary] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM business_seat WHERE account = ${biz.id} AND role = 'PRIMARY'`;
        if (hasPrimary) throw new ConflictException("Primary owner already exists for this GSTIN.");
      } else {
        biz = await tx.businessAccount.create({
          data: {
            companyName,
            gstin,
            pan: "PENDING-PAN",
            city: "Local",
            kycStatus: "PENDING",
            user: {
              create: {
                name,
                email,
                password: randomUUID(),
                role: "B2B_BUYER",
              },
            },
          },
          select: { id: true },
        });
      }

      await tx.$executeRaw`
        INSERT INTO business_seat (id, account, email, name, role, "passwordHash", permissions, "isActive", "createdBy")
        VALUES (${seatId}, ${biz.id}, ${email}, ${name}, 'PRIMARY', ${hashPassword(password)}, '["*"]'::jsonb, true, ${email})
      `;
      await tx.$executeRaw`
        INSERT INTO business_session ("tokenHash", "seatId", account, "expiresAt")
        VALUES (${hashToken(rawToken)}, ${seatId}, ${biz.id}, ${expires})
      `;
      return biz.id;
    });

    res?.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${8 * 3600}`,
    );
    return { ok: true, seatId, account, role: "PRIMARY", email, name };
  }

  if (action === "login") {
    const email = cleanStr(body.email, 150).toLowerCase();
    if (!checkRateLimit(`biz-login:${email || "anon"}`, 20)) {
      throw new HttpException("Too many login attempts. Try again shortly.", 429);
    }
    const password = typeof body.password === "string" ? body.password : "";
    const [seat] = await prisma.$queryRaw<
      Array<{ id: string; account: string; name: string; role: string; passwordHash: string; isActive: boolean; userActive: boolean }>
    >`
      SELECT s.id, s.account, s.name, s.role, s."passwordHash", s."isActive", u."isActive" AS "userActive"
      FROM business_seat s
      JOIN "BusinessAccount" b ON b.id = s.account
      JOIN "User" u ON u.id = b."userId"
      WHERE s.email = ${email}
    `;
    if (!seat || !verifyPassword(password, seat.passwordHash)) {
      throw new UnauthorizedException("Invalid business email or password.");
    }
    if (!seat.isActive || !seat.userActive) {
      throw new ForbiddenException("This business seat or account is inactive.");
    }
    const rawToken = randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 8 * 3600 * 1000);
    await prisma.$executeRaw`
      INSERT INTO business_session ("tokenHash", "seatId", account, "expiresAt")
      VALUES (${hashToken(rawToken)}, ${seat.id}, ${seat.account}, ${expires})
    `;
    res?.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${8 * 3600}`,
    );
    return { ok: true, seatId: seat.id, account: seat.account, role: seat.role, email, name: seat.name };
  }

  const current = await resolveBusinessSeat(prisma, req.headers.cookie);
  if (!current) throw new UnauthorizedException("Sign in to your business account first.");

  const [term] = await prisma.$queryRaw<Array<{ tier: string; secondarySeats: number | null }>>`
    SELECT tier, "secondarySeats" FROM subscription_term
    WHERE account = ${current.account} AND cancelled IS NULL AND starts <= now() AND ends > now()
    ORDER BY id DESC LIMIT 1
  `.catch(() => []);
  const maxSeats =
    term?.secondarySeats === -1
      ? 1000000
      : typeof term?.secondarySeats === "number" && term.secondarySeats >= 0
        ? term.secondarySeats + 1
        : seatLimitForTier(term?.tier);

  if (action === "me") {
    return { ...current, maxSeats };
  }

  if (action === "list_seats") {
    const seats = await prisma.$queryRaw`
      SELECT id, email, name, role, permissions, "isActive", "createdBy", "createdAt"
      FROM business_seat
      WHERE account = ${current.account}
      ORDER BY (role = 'PRIMARY') DESC, "createdAt" ASC
    `;
    return { account: current.account, maxSeats, seats };
  }

  if (current.role !== "PRIMARY") {
    throw new ForbiddenException("Only the Primary business owner can manage seats.");
  }

  if (action === "create_seat") {
    const name = cleanStr(body.name, 100);
    const email = cleanStr(body.email, 150).toLowerCase();
    const role = cleanStr(body.role, 30).toUpperCase();
    const password = typeof body.password === "string" ? body.password : "";
    if (!name || !email.includes("@") || !SEAT_ROLES.has(role) || password.length < 8) {
      throw new BadRequestException("Provide name, valid email, role (BUYER/SELLER_OPS/FINANCE), and password (8+ chars).");
    }
    const seatId = randomUUID();
    await prisma.$transaction(async (tx) => {
      const [cntRow] = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT count(*)::int AS cnt FROM business_seat WHERE account = ${current.account} AND "isActive" = true`;
      if ((cntRow?.cnt ?? 0) >= maxSeats) {
        throw new ForbiddenException(`Active seat limit (${maxSeats}) reached for your current plan.`);
      }
      const [dup] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM business_seat WHERE email = ${email}`;
      if (dup) throw new ConflictException("Seat email already exists.");

      const perms = role === "BUYER"
        ? ["rfq:create", "orders:place"]
        : role === "SELLER_OPS"
          ? ["catalog:submit", "orders:pack"]
          : ["invoices:view"];
      await tx.$executeRaw`
        INSERT INTO business_seat (id, account, email, name, role, "passwordHash", permissions, "isActive", "createdBy")
        VALUES (${seatId}, ${current.account}, ${email}, ${name}, ${role}, ${hashPassword(password)}, ${JSON.stringify(perms)}::jsonb, true, ${current.email})
      `;
    });
    return { ok: true, seatId, email, role };
  }

  if (action === "toggle_seat") {
    const seatId = cleanStr(body.seatId, 100);
    const isActive = Boolean(body.isActive);
    if (!seatId) throw new BadRequestException("seatId is required.");
    const [target] = await prisma.$queryRaw<Array<{ id: string; role: string }>>`
      SELECT id, role FROM business_seat WHERE id = ${seatId} AND account = ${current.account}`;
    if (!target) throw new NotFoundException("Seat not found.");
    if (target.role === "PRIMARY" && !isActive) {
      throw new BadRequestException("Primary owner seat cannot be deactivated.");
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE business_seat SET "isActive" = ${isActive}, "updatedAt" = now()
        WHERE id = ${seatId} AND account = ${current.account}`;
      if (!isActive) {
        await tx.$executeRaw`DELETE FROM business_session WHERE "seatId" = ${seatId}`;
      }
    });
    return { ok: true, seatId, isActive };
  }

  throw new BadRequestException("Unsupported business account action.");
}
