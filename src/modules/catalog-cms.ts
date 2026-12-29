import type { PrismaService } from "../prisma/prisma.service";
import type { INestApplication } from "@nestjs/common";

export function configureCmsUpload(app: INestApplication) {
  // A 4 MiB image expands to ~5.34 MiB in JSON. Leave other endpoints at the default limit.
  // Mount a router so Nest still installs its normal JSON parser on other routes.
  const express = require("express");
  const uploads = express.Router();
  uploads.post("/", express.json({ limit: "6mb" }));
  app.use("/api/v1/catalog/cms/section/media", uploads);
}

export async function initCmsTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS catalog_category (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      "parentId" TEXT,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "sortOrder" INT NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE catalog_category ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'BOTH'
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE catalog_category ADD COLUMN IF NOT EXISTS "attributeSchema" JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS homepage_section (
      id TEXT PRIMARY KEY,
      slot TEXT NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT 'B2C',
      "isSponsored" BOOLEAN NOT NULL DEFAULT false,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "sortOrder" INT NOT NULL DEFAULT 0,
      config JSONB NOT NULL DEFAULT '{}'::jsonb,
      "updatedBy" TEXT,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_catalog_category_active ON catalog_category ("isActive", channel, "sortOrder")
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_homepage_section_active ON homepage_section ("isActive", channel, "sortOrder")
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE homepage_section ADD COLUMN IF NOT EXISTS "startsAt" TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS "endsAt" TIMESTAMPTZ
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ad_event (
      id TEXT PRIMARY KEY,
      "campaignId" TEXT NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('IMPRESSION', 'CLICK')),
      channel TEXT NOT NULL DEFAULT 'B2C',
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE ad_event ADD COLUMN IF NOT EXISTS "dedupKey" TEXT
  `);
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_event_dedup ON ad_event ("campaignId", event, "dedupKey") WHERE "dedupKey" IS NOT NULL
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_ad_event_campaign ON ad_event ("campaignId", event)
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS homepage_section_media (
      id TEXT PRIMARY KEY,
      "sectionId" TEXT NOT NULL,
      variant TEXT NOT NULL CHECK (variant IN ('desktop', 'mobile')),
      "mimeType" TEXT NOT NULL,
      data BYTEA NOT NULL,
      "updatedBy" TEXT,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE ("sectionId", variant)
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_homepage_section_media_sec ON homepage_section_media ("sectionId")
  `);
}

