import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";
import { checkRateLimit } from "./notifications-analytics";

export const SHOPPER_COOKIE = "placee_shopper_session";
// Cookies are shared across localhost ports. Keep the existing Business name
// and select only the Retail cookie for requests from the local Retail app.
export function shopperCookieName(origin?: string) {
  const retail = origin === "http://localhost:3003" || origin === "http://127.0.0.1:3003";
  return retail && process.env.NODE_ENV !== "production" && process.env.LOCAL_CATALOG_PUBLISH === "true"
    ? "placee_retail_session" : SHOPPER_COOKIE;
}

export function scopeShopperCookies(cookie: string, origin?: string) {
  const name = shopperCookieName(origin);
  if (name === SHOPPER_COOKIE) return cookie;
  return cookie.split(";").map(part => part.trim())
    .filter(part => !part.startsWith(SHOPPER_COOKIE + "="))
    .map(part => part.startsWith(name + "=") ? SHOPPER_COOKIE + part.slice(name.length) : part)
    .join("; ");
}

const SESSION_TTL_MS = 8 * 3600 * 1000;

export async function initShopperAuthTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_credential (
      email TEXT PRIMARY KEY,
      "passwordHash" TEXT,
      "displayEmail" TEXT NOT NULL DEFAULT '',
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_session (
      "tokenHash" TEXT PRIMARY KEY,
      "userEmail" TEXT NOT NULL,
      profile TEXT NOT NULL,
      role TEXT NOT NULL,
      "expiresAt" TIMESTAMPTZ NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_shopper_session_email ON shopper_session ("userEmail")
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_address (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT 'Home',
      recipient TEXT NOT NULL,
      phone TEXT NOT NULL,
      line1 TEXT NOT NULL,
      line2 TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      pincode TEXT NOT NULL,
      "isDefault" BOOLEAN NOT NULL DEFAULT false,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_shopper_address_owner ON shopper_address (owner, "isDefault" DESC, "updatedAt" DESC)
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shopper_profile_meta (
      owner TEXT PRIMARY KEY,
      phone TEXT NOT NULL DEFAULT '',
      "defaultStorefront" TEXT NOT NULL DEFAULT 'B2C',
      preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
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

function isValidEmail(email: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}

function profileToLegacyIdentity(profile?: string) {
  if (profile === "vinoth")
    return {
      profile: "vinoth",
      email: "vinoth-local@1placee.invalid",
      gstin: "LOCAL-VINOTH",
      name: "Vinothkumar",
    };
  if (profile === "catalog")
    return {
      profile: "catalog",
      email: "catalog-demo@1placee.invalid",
      gstin: "LOCAL-CATALOG-DEMO",
      name: "Local catalog demo",
    };
  if (profile && /^[a-f0-9]{64}$/.test(profile)) {
    return {
      profile,
      email: profile + "@demo.1placee.invalid",
      gstin: "LOCAL-" + profile,
      name: "Demo business",
    };
  }
  return null;
}

export type ResolvedShopper = {
  email: string;
  name: string;
  role: string;
  profile: string;
  gstin: string;
  displayEmail: string;
  hasPassword: boolean;
  authenticatedByCookie: boolean;
};

export async function resolveShopperCookie(
  prisma: PrismaService,
  cookieHeader: string | undefined,
): Promise<ResolvedShopper | null> {
  const raw = readCookie(cookieHeader, SHOPPER_COOKIE);
  if (!raw) return null;
  const digest = hashToken(raw);
  const [row] = await prisma.$queryRaw<
    Array<{
      userEmail: string;
      profile: string;
      role: string;
      name: string;
      isActive: boolean;
      displayEmail: string | null;
      passwordHash: string | null;
    }>
  >`
    SELECT s."userEmail", s.profile, u.role::text AS role, u.name, u."isActive",
      c."displayEmail", c."passwordHash"
    FROM shopper_session s
    JOIN "User" u ON u.email = s."userEmail"
    LEFT JOIN shopper_credential c ON c.email = s."userEmail"
    WHERE s."tokenHash" = ${digest} AND s."expiresAt" > now()
  `;
  if (!row || !row.isActive) return null;
  const legacy = profileToLegacyIdentity(row.profile);
  const gstin =
    legacy?.gstin ||
    "LOCAL-" + createHash("sha256").update(row.userEmail).digest("hex").slice(0, 16).toUpperCase();
  return {
    email: row.userEmail,
    name: row.name,
    role: row.role,
    profile: row.profile,
    gstin,
    displayEmail: row.displayEmail || row.userEmail,
    hasPassword: Boolean(row.passwordHash),
    authenticatedByCookie: true,
  };
}

export async function resolveShopperOrLocal(
  prisma: PrismaService,
  cookieHeader: string | undefined,
  fallbackProfile: string | undefined,
  allowLocalFallback = process.env.NODE_ENV !== "production" && process.env.LOCAL_CATALOG_PUBLISH === "true",
): Promise<ResolvedShopper> {
  const hasCookie = Boolean(readCookie(cookieHeader, SHOPPER_COOKIE));
  if (hasCookie) {
    const resolved = await resolveShopperCookie(prisma, cookieHeader);
    if (!resolved) throw new UnauthorizedException("Session expired. Please sign in again.");
    return resolved;
  }
  if (!allowLocalFallback) {
    throw new UnauthorizedException("Sign in required.");
  }
  const legacy = profileToLegacyIdentity(fallbackProfile);
  if (!legacy) throw new ForbiddenException("Choose a local profile or sign in.");
  return {
    email: legacy.email,
    name: legacy.name,
    role: legacy.profile === "catalog" ? "SELLER" : "B2C_BUYER",
    profile: legacy.profile,
    gstin: legacy.gstin,
    displayEmail: legacy.email,
    hasPassword: false,
    authenticatedByCookie: false,
  };
}

async function issueSession(
  prisma: PrismaService,
  res: { setHeader: (k: string, v: string) => void } | undefined,
  input: { email: string; profile: string; role: string },
  cookieName: string,
) {
  const rawToken = randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + SESSION_TTL_MS);
  await prisma.$executeRaw`
    INSERT INTO shopper_session ("tokenHash", "userEmail", profile, role, "expiresAt")
    VALUES (${hashToken(rawToken)}, ${input.email}, ${input.profile}, ${input.role}, ${expires})
  `;
  res?.setHeader(
    "Set-Cookie",
    `${cookieName}=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  );
  return rawToken;
}

export async function handleShopperAuth(
  prisma: PrismaService,
  req: { headers: { cookie?: string; origin?: string }; ip?: string },
  res: { setHeader: (k: string, v: string) => void } | undefined,
  body: Record<string, unknown>,
  allowDemoEnter: boolean,
) {
  const cookieName = shopperCookieName(req.headers.origin);
  const action = cleanStr(body.action, 40) || "me";

  if (action === "logout") {
    const raw = readCookie(req.headers.cookie, SHOPPER_COOKIE);
    if (raw) {
      await prisma.$executeRaw`DELETE FROM shopper_session WHERE "tokenHash" = ${hashToken(raw)}`;
    }
    res?.setHeader("Set-Cookie", `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  }

  if (action === "status") {
    const current = await resolveShopperCookie(prisma, req.headers.cookie);
    return {
      user: current
        ? {
            email: current.email,
            displayEmail: current.displayEmail,
            name: current.name,
            role: current.role,
            profile: current.profile,
            hasPassword: current.hasPassword,
          }
        : null,
    };
  }

  if (action === "me") {
    const current = await resolveShopperCookie(prisma, req.headers.cookie);
    if (!current) throw new UnauthorizedException("Not signed in.");
    return {
      user: {
        email: current.email,
        displayEmail: current.displayEmail,
        name: current.name,
        role: current.role,
        profile: current.profile,
        hasPassword: current.hasPassword,
      },
    };
  }

  if (action === "register") {
    const email = cleanStr(body.email, 180).toLowerCase();
    if (!checkRateLimit(`shop-reg:${req.ip || "local"}:${email}`, 20)) {
      throw new HttpException("Too many registration attempts. Retry shortly.", 429);
    }
    const name = cleanStr(body.name, 80);
    const password = typeof body.password === "string" ? body.password : "";
    const accountType = body.accountType === "seller" ? "SELLER" : "B2C_BUYER";
    if (!name || !isValidEmail(email) || password.length < 8 || password.length > 128) {
      throw new BadRequestException("Provide name, valid email, and password (8-128 characters).");
    }
    const profileHash = createHash("sha256").update(email).digest("hex");
    const legacyEmail = profileHash + "@demo.1placee.invalid";

    // Reject if a passworded credential already exists for either exact or mapped email
    const existingCred = await prisma.$queryRaw<Array<{ email: string; passwordHash: string | null }>>`
      SELECT email, "passwordHash" FROM shopper_credential WHERE email IN (${email}, ${legacyEmail})
    `;
    if (existingCred.some((c) => Boolean(c.passwordHash))) {
      throw new ConflictException("An account with this email already exists. Please sign in.");
    }

    const existingUser = await prisma.user.findFirst({
      where: { email: { in: [email, legacyEmail] } },
      select: { id: true },
    });
    if (existingUser) {
      throw new ConflictException("An account with this email already exists. Sign in or set a password.");
    }

    const targetEmail = email;
    const user = await prisma.user.create({
      data: {
        name,
        email: targetEmail,
        password: randomUUID(),
        role: accountType,
      },
      select: { email: true, name: true, role: true },
    });
    await prisma.$executeRaw`
      INSERT INTO shopper_credential (email, "passwordHash", "displayEmail")
      VALUES (${user.email}, ${hashPassword(password)}, ${email})
      ON CONFLICT (email) DO UPDATE SET "passwordHash" = EXCLUDED."passwordHash", "displayEmail" = EXCLUDED."displayEmail", "updatedAt" = now()
    `;
    await issueSession(prisma, res, { email: user.email, profile: profileHash, role: user.role }, cookieName);
    return {
      ok: true,
      user: {
        email: user.email,
        displayEmail: email,
        name: user.name,
        role: user.role,
        profile: profileHash,
        hasPassword: true,
      },
    };
  }

  if (action === "login") {
    const email = cleanStr(body.email, 180).toLowerCase();
    if (!checkRateLimit(`shop-login:${req.ip || "local"}:${email}`, 20)) {
      throw new HttpException("Too many login attempts. Retry shortly.", 429);
    }
    const password = typeof body.password === "string" ? body.password : "";
    if (!isValidEmail(email) || !password) {
      throw new BadRequestException("Enter your email and password.");
    }
    const profileHash = createHash("sha256").update(email).digest("hex");
    const legacyEmail = profileHash + "@demo.1placee.invalid";

    const [cred] = await prisma.$queryRaw<
      Array<{ email: string; passwordHash: string | null; displayEmail: string }>
    >`
      SELECT email, "passwordHash", "displayEmail" FROM shopper_credential
      WHERE email IN (${email}, ${legacyEmail}) OR lower("displayEmail") = ${email}
      LIMIT 1
    `;
    if (!cred?.passwordHash || !verifyPassword(password, cred.passwordHash)) {
      throw new UnauthorizedException("Invalid email or password.");
    }
    const user = await prisma.user.findUnique({
      where: { email: cred.email },
      select: { email: true, name: true, role: true, isActive: true },
    });
    if (!user || !user.isActive) {
      throw new ForbiddenException("This account is inactive.");
    }
    const profile =
      user.email === "vinoth-local@1placee.invalid"
        ? "vinoth"
        : user.email === "catalog-demo@1placee.invalid"
          ? "catalog"
          : profileHash;
    await issueSession(prisma, res, { email: user.email, profile, role: user.role }, cookieName);
    return {
      ok: true,
      user: {
        email: user.email,
        displayEmail: cred.displayEmail || email,
        name: user.name,
        role: user.role,
        profile,
        hasPassword: true,
      },
    };
  }

  if (action === "demo_enter") {
    if (!allowDemoEnter) {
      throw new ForbiddenException("Demo profile sign-in is disabled outside localhost dev.");
    }
    const profileKey = cleanStr(body.profile, 80);
    const emailRaw = cleanStr(body.email, 180).toLowerCase();
    let legacy = profileToLegacyIdentity(profileKey);
    if (!legacy && emailRaw) {
      if (emailRaw === "vinoth-local@1placee.invalid" || emailRaw === "vinothkumar@1placee.com") {
        legacy = {
          profile: emailRaw === "vinothkumar@1placee.com" ? createHash("sha256").update(emailRaw).digest("hex") : "vinoth",
          email: emailRaw,
          gstin: emailRaw === "vinoth-local@1placee.invalid" ? "LOCAL-VINOTH" : "LOCAL-VINOTH-MAIN",
          name: "Vinothkumar",
        };
      } else if (emailRaw === "catalog-demo@1placee.invalid") {
        legacy = profileToLegacyIdentity("catalog");
      } else if (isValidEmail(emailRaw)) {
        const h = createHash("sha256").update(emailRaw).digest("hex");
        legacy = { profile: h, email: h + "@demo.1placee.invalid", gstin: "LOCAL-" + h, name: cleanStr(body.name, 80) || "Demo user" };
      }
    }
    if (!legacy) throw new BadRequestException("Choose a valid local profile.");

    // Prevent passwordless bypass if this account has upgraded to a password
    const [cred] = await prisma.$queryRaw<Array<{ passwordHash: string | null }>>`
      SELECT "passwordHash" FROM shopper_credential WHERE email = ${legacy.email}
    `;
    if (cred?.passwordHash) {
      throw new ForbiddenException("This account now requires a password. Use Sign in with password.");
    }

    const existing = await prisma.user.findUnique({
      where: { email: legacy.email },
      select: { email: true, name: true, role: true, isActive: true },
    });
    if (!existing) {
      if (!body.signup) {
        throw new BadRequestException("No existing demo account found for that email.");
      }
      const created = await prisma.user.create({
        data: { name: legacy.name, email: legacy.email, password: randomUUID(), role: "B2C_BUYER" },
        select: { email: true, name: true, role: true },
      });
      await issueSession(prisma, res, { email: created.email, profile: legacy.profile, role: created.role }, cookieName);
      return {
        ok: true,
        user: { email: created.email, displayEmail: emailRaw || created.email, name: created.name, role: created.role, profile: legacy.profile, hasPassword: false },
      };
    }
    if (!existing.isActive) throw new ForbiddenException("This account is inactive.");
    await issueSession(prisma, res, { email: existing.email, profile: legacy.profile, role: existing.role }, cookieName);
    return {
      ok: true,
      user: {
        email: existing.email,
        displayEmail: emailRaw || existing.email,
        name: existing.name,
        role: existing.role,
        profile: legacy.profile,
        hasPassword: false,
      },
    };
  }

  if (action === "set_password") {
    const current = await resolveShopperCookie(prisma, req.headers.cookie);
    if (!current) throw new UnauthorizedException("Sign in first.");
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw new BadRequestException("Choose a password between 8 and 128 characters.");
    }
    const [existing] = await prisma.$queryRaw<Array<{ passwordHash: string | null }>>`
      SELECT "passwordHash" FROM shopper_credential WHERE email = ${current.email}
    `;
    if (existing?.passwordHash && !verifyPassword(currentPassword, existing.passwordHash)) {
      throw new UnauthorizedException("Current password is incorrect.");
    }
    await prisma.$executeRaw`
      INSERT INTO shopper_credential (email, "passwordHash", "displayEmail")
      VALUES (${current.email}, ${hashPassword(newPassword)}, ${current.displayEmail})
      ON CONFLICT (email) DO UPDATE SET "passwordHash" = EXCLUDED."passwordHash", "updatedAt" = now()
    `;
    return { ok: true, hasPassword: true };
  }

  throw new BadRequestException("Unsupported shopper auth action.");
}

export async function handleShopperProfile(
  prisma: PrismaService,
  ownerEmail: string,
  body: Record<string, unknown>,
) {
  const action = cleanStr(body.action, 20) || "get";
  if (action === "update") {
    const name = cleanStr(body.name, 80);
    const phone = cleanStr(body.phone, 20);
    const defaultStorefront = body.defaultStorefront === "B2B" ? "B2B" : "B2C";
    const preferences =
      body.preferences && typeof body.preferences === "object" && !Array.isArray(body.preferences)
        ? body.preferences
        : {};
    if (name) {
      await prisma.user.update({
        where: { email: ownerEmail },
        data: { name },
        select: { id: true },
      });
    }
    await prisma.$executeRaw`
      INSERT INTO shopper_profile_meta (owner, phone, "defaultStorefront", preferences)
      VALUES (${ownerEmail}, ${phone}, ${defaultStorefront}, ${JSON.stringify(preferences)}::jsonb)
      ON CONFLICT (owner) DO UPDATE SET
        phone = EXCLUDED.phone,
        "defaultStorefront" = EXCLUDED."defaultStorefront",
        preferences = EXCLUDED.preferences,
        "updatedAt" = now()
    `;
  }
  const user = await prisma.user.findUnique({
    where: { email: ownerEmail },
    select: { id: true, name: true, email: true, role: true, isActive: true, createdAt: true },
  });
  const [meta] = await prisma.$queryRaw<
    Array<{ phone: string; defaultStorefront: string; preferences: unknown }>
  >`SELECT phone, "defaultStorefront", preferences FROM shopper_profile_meta WHERE owner = ${ownerEmail}`;
  return {
    ...user,
    phone: meta?.phone || "",
    defaultStorefront: meta?.defaultStorefront || "B2C",
    preferences: meta?.preferences || {},
  };
}

export async function handleShopperAddresses(
  prisma: PrismaService,
  ownerEmail: string,
  body: Record<string, unknown>,
) {
  const action = cleanStr(body.action, 20) || "list";
  if (action === "upsert") {
    const recipient = cleanStr(body.recipient, 100);
    const phone = cleanStr(body.phone, 20);
    const line1 = cleanStr(body.line1, 180);
    const line2 = cleanStr(body.line2, 180);
    const city = cleanStr(body.city, 80);
    const state = cleanStr(body.state, 80);
    const pincode = cleanStr(body.pincode, 12);
    const label = cleanStr(body.label, 40) || "Home";
    const isDefault = Boolean(body.isDefault);
    if (!recipient || !phone || !line1 || !city || !state || !/^\d{6}$/.test(pincode)) {
      throw new BadRequestException("Provide recipient, phone, address line 1, city, state, and valid 6-digit PIN code.");
    }
    const id = cleanStr(body.id, 80) || randomUUID();
    await prisma.$transaction(async (tx) => {
      if (isDefault) {
        await tx.$executeRaw`UPDATE shopper_address SET "isDefault" = false WHERE owner = ${ownerEmail}`;
      }
      const existing = await tx.$queryRaw<Array<{ owner: string }>>`
        SELECT owner FROM shopper_address WHERE id = ${id}
      `;
      if (existing.length && existing[0].owner !== ownerEmail) {
        throw new ForbiddenException("Address belongs to another account.");
      }
      await tx.$executeRaw`
        INSERT INTO shopper_address (id, owner, label, recipient, phone, line1, line2, city, state, pincode, "isDefault")
        VALUES (${id}, ${ownerEmail}, ${label}, ${recipient}, ${phone}, ${line1}, ${line2}, ${city}, ${state}, ${pincode}, ${isDefault})
        ON CONFLICT (id) DO UPDATE SET
          label = EXCLUDED.label, recipient = EXCLUDED.recipient, phone = EXCLUDED.phone,
          line1 = EXCLUDED.line1, line2 = EXCLUDED.line2, city = EXCLUDED.city,
          state = EXCLUDED.state, pincode = EXCLUDED.pincode, "isDefault" = EXCLUDED."isDefault",
          "updatedAt" = now()
      `;
    });
  } else if (action === "set_default") {
    const id = cleanStr(body.id, 80);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE shopper_address SET "isDefault" = false WHERE owner = ${ownerEmail}`;
      const changed = await tx.$executeRaw`
        UPDATE shopper_address SET "isDefault" = true, "updatedAt" = now() WHERE id = ${id} AND owner = ${ownerEmail}
      `;
      if (!changed) throw new NotFoundException("Address not found.");
    });
  } else if (action === "remove") {
    const id = cleanStr(body.id, 80);
    const removed = await prisma.$executeRaw`
      DELETE FROM shopper_address WHERE id = ${id} AND owner = ${ownerEmail}
    `;
    if (!removed) throw new NotFoundException("Address not found.");
  } else if (action !== "list") {
    throw new BadRequestException("Unsupported address action.");
  }

  return prisma.$queryRaw`
    SELECT id, label, recipient, phone, line1, line2, city, state, pincode, "isDefault", "updatedAt"
    FROM shopper_address
    WHERE owner = ${ownerEmail}
    ORDER BY "isDefault" DESC, "updatedAt" DESC
    LIMIT 25
  `;
}
