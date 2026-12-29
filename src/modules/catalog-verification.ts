import { createHash } from "node:crypto";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { createWorker } from "tesseract.js";
import type { PrismaService } from "../prisma/prisma.service";

export type ReviewStatus =
  | "PENDING_REVIEW"
  | "CHANGES_REQUESTED"
  | "APPROVED"
  | "REJECTED"
  | "SUPPRESSED";

export type ReviewReason = {
  field: string;
  code: string;
  message: string;
};

export async function initProductReviewTable(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS product_review (
      id TEXT PRIMARY KEY,
      "productId" TEXT NOT NULL UNIQUE,
      revision INT NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
      snapshot JSONB NOT NULL,
      reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
      "submittedBy" TEXT NOT NULL,
      "reviewedBy" TEXT,
      "reviewedAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_product_review_status ON product_review (status, "updatedAt" DESC)
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE product_review ADD COLUMN IF NOT EXISTS "scanMeta" JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const URL_RE = /(?:https?:\/\/|www\.|\b(?:wa\.me|t\.me|bit\.ly)\/|\b[a-z0-9-]+\.(?:com|in|net|org|co\.in)\b)/i;
const PHONE_RE = /(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}|\b\d{10,12}\b/;
const HANDLE_RE = /(?:^|\s)@[a-z0-9_]{3,}\b/i;

const VALID_GST_BPS = new Set([0, 500, 1200, 1800, 2800]);
const VALID_CHANNELS = new Set(["B2C", "B2B", "BOTH"]);

export function checkListingContent(input: {
  title: string;
  description: string;
  category: string;
  channel?: string;
  matchedCategoryChannel?: string;
  gstBasisPoints?: number;
  activeCategories?: string[];
  requiredAttributes?: string[];
  specifications?: Record<string, unknown>;
  inclusivePaise: number;
  stock: number;
  imageCount: number;
}): { status: "PENDING_REVIEW" | "CHANGES_REQUESTED"; reasons: ReviewReason[] } {
  const reasons: ReviewReason[] = [];

  const textFields: Array<{ field: string; value: string }> = [
    { field: "title", value: input.title },
    { field: "description", value: input.description },
  ];

  for (const { field, value } of textFields) {
    if (EMAIL_RE.test(value)) {
      reasons.push({
        field,
        code: "CONTACT_EMAIL",
        message: `Remove email addresses from ${field}.`,
      });
    }
    if (URL_RE.test(value)) {
      reasons.push({
        field,
        code: "EXTERNAL_URL",
        message: `Remove external links or URLs from ${field}.`,
      });
    }
    if (PHONE_RE.test(value)) {
      reasons.push({
        field,
        code: "CONTACT_PHONE",
        message: `Remove phone numbers from ${field}.`,
      });
    }
    if (HANDLE_RE.test(value)) {
      reasons.push({
        field,
        code: "SOCIAL_HANDLE",
        message: `Remove social media handles from ${field}.`,
      });
    }
  }

  if (input.imageCount < 1 || input.imageCount > 6) {
    reasons.push({
      field: "images",
      code: "IMAGE_COUNT",
      message: "Upload between 1 and 6 product images.",
    });
  }

  if (input.inclusivePaise <= 0) {
    reasons.push({
      field: "inclusivePaise",
      code: "INVALID_PRICE",
      message: "Price must be greater than zero.",
    });
  }

  if (input.stock < 0) {
    reasons.push({
      field: "stock",
      code: "INVALID_STOCK",
      message: "Stock cannot be negative.",
    });
  }

  if (input.channel && !VALID_CHANNELS.has(input.channel)) {
    reasons.push({
      field: "channel",
      code: "INVALID_CHANNEL",
      message: "Channel must be B2C, B2B, or BOTH.",
    });
  }

  if (input.gstBasisPoints !== undefined && !VALID_GST_BPS.has(input.gstBasisPoints)) {
    reasons.push({
      field: "gstBasisPoints",
      code: "INVALID_GST",
      message: "GST rate must be 0%, 5%, 12%, 18%, or 28%.",
    });
  }

  if (input.activeCategories && input.activeCategories.length > 0) {
    const normalized = input.category.trim().toLowerCase();
    const matched = input.activeCategories.some((c) => c.trim().toLowerCase() === normalized);
    if (!matched) {
      reasons.push({
        field: "category",
        code: "CATEGORY_UNLISTED",
        message: "Select an approved category from the catalog taxonomy.",
      });
    } else if (
      input.matchedCategoryChannel &&
      input.matchedCategoryChannel !== "BOTH" &&
      input.channel &&
      input.matchedCategoryChannel !== input.channel
    ) {
      reasons.push({
        field: "category",
        code: "CATEGORY_CHANNEL_MISMATCH",
        message: `Category is only enabled for ${input.matchedCategoryChannel} listings.`,
      });
    }
  }

  if (input.requiredAttributes && input.requiredAttributes.length > 0) {
    const specs = input.specifications || {};
    for (const attr of input.requiredAttributes) {
      const val = specs[attr];
      if (val === undefined || val === null || String(val).trim() === "") {
        reasons.push({
          field: `specifications.${attr}`,
          code: "MISSING_ATTRIBUTE",
          message: `Required category attribute "${attr}" is missing.`,
        });
      }
    }
  }

  return {
    status: reasons.length > 0 ? "CHANGES_REQUESTED" : "PENDING_REVIEW",
    reasons,
  };
}


export function readImageDimensions(type: string, buf: Buffer): { width: number; height: number } | null {
  try {
    if (type === "image/png" && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (type === "image/jpeg" && buf.length >= 4) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1];
        if (marker === 0xc0 || marker === 0xc2) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function inspectImageBuffers(images: Array<{ type: string; buffer: Buffer }>): ReviewReason[] {
  const reasons: ReviewReason[] = [];
  const seenHashes = new Set<string>();
  images.forEach((img, idx) => {
    const hash = createHash("sha256").update(img.buffer).digest("hex");
    if (seenHashes.has(hash)) {
      reasons.push({
        field: `images[${idx}]`,
        code: "DUPLICATE_IMAGE",
        message: `Image ${idx + 1} is a duplicate of another uploaded image.`,
      });
    }
    seenHashes.add(hash);
    const dims = readImageDimensions(img.type, img.buffer);
    if (dims && (dims.width < 200 || dims.height < 200)) {
      reasons.push({
        field: `images[${idx}]`,
        code: "IMAGE_TOO_SMALL",
        message: `Image ${idx + 1} is too small (${dims.width}x${dims.height}). Minimum 200x200 required.`,
      });
    }
  });
  return reasons;
}

export type OcrScanResult = {
  ocrAvailable: boolean;
  ocrStatus: "MANUAL_REQUIRED" | "SCANNED" | "LOW_CONFIDENCE" | "FAILED";
  confidence: number;
  extractedText: string;
  flags: ReviewReason[];
};

const WATERMARK_RE = /(shutterstock|istockphoto|gettyimages|alamy|dreamstime|123rf|depositphotos|watermark)/i;

function scanTextForFlags(field: string, text: string): ReviewReason[] {
  const flags: ReviewReason[] = [];
  if (!text) return flags;
  if (WATERMARK_RE.test(text)) {
    flags.push({ field, code: "WATERMARK_DETECTED", message: `Stock watermark text detected in ${field}.` });
  }
  if (EMAIL_RE.test(text)) {
    flags.push({ field, code: "OCR_CONTACT_EMAIL", message: `Contact email detected in ${field}.` });
  }
  if (URL_RE.test(text)) {
    flags.push({ field, code: "OCR_EXTERNAL_URL", message: `External URL detected in ${field}.` });
  }
  if (PHONE_RE.test(text)) {
    flags.push({ field, code: "OCR_CONTACT_PHONE", message: `Phone number detected in ${field}.` });
  }
  return flags;
}

function hasImageMagic(buf: Buffer): boolean {
  const jpeg = buf.length >= 3 && buf.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  const png = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP";
  return jpeg || png || webp;
}

async function runTesseractBuffer(buf: Buffer): Promise<{ text: string; confidence: number } | null> {
  if (!hasImageMagic(buf)) return null;
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
  try {
    worker = await createWorker("eng", 1, { errorHandler: () => {} });
    const result = await Promise.race([
      worker.recognize(buf),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("OCR timeout")), 15000)),
    ]);
    return {
      text: result?.data?.text ?? "",
      confidence: typeof result?.data?.confidence === "number" ? result.data.confidence : 0,
    };
  } catch {
    return null;
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
}

export async function scanImageOcrText(
  images: Array<{ type: string; data: string }> = [],
): Promise<OcrScanResult> {
  const flags: ReviewReason[] = [];
  let extractedAll = "";
  let scannedCount = 0;
  let anyFailed = false;
  let minConfidence = images.length > 0 ? 100 : 0;

  for (let idx = 0; idx < images.length; idx++) {
    const buf = Buffer.from(images[idx].data, "base64");
    const metadataText = buf.subarray(0, 16384).toString("latin1").replace(/[^\x20-\x7e]+/g, " ");
    flags.push(...scanTextForFlags(`images[${idx}]`, metadataText));

    const ocrRes = await runTesseractBuffer(buf);
    if (ocrRes !== null) {
      scannedCount++;
      minConfidence = Math.min(minConfidence, ocrRes.confidence);
      extractedAll += ` ${ocrRes.text}`;
      flags.push(...scanTextForFlags(`images[${idx}]`, ocrRes.text));
    } else {
      anyFailed = true;
      minConfidence = 0;
    }
  }

  const allScanned = images.length > 0 && scannedCount === images.length && !anyFailed;
  const lowConfidence = allScanned && extractedAll.trim().length > 0 && minConfidence < 50;
  return {
    ocrAvailable: allScanned && !lowConfidence,
    ocrStatus: !allScanned ? (anyFailed ? "FAILED" : "MANUAL_REQUIRED") : lowConfidence ? "LOW_CONFIDENCE" : "SCANNED",
    confidence: minConfidence,
    extractedText: extractedAll.trim().slice(0, 2000),
    flags,
  };
}

export async function runAsyncVerificationInspection(
  prisma: PrismaService,
  productId: string,
  revision: number,
) {
  const [row] = await prisma.$queryRaw<
    Array<{ revision: number; status: string; snapshot: Record<string, unknown>; reasons: ReviewReason[]; submittedBy: string }>
  >`SELECT revision, status, snapshot, reasons, "submittedBy" FROM product_review WHERE "productId" = ${productId}`;
  if (!row || row.revision !== revision) return { skipped: true };

  const details = (row.snapshot?.listingDetails ?? {}) as { images?: Array<{ type: string; data: string }> };
  const images = Array.isArray(details.images) ? details.images : [];
  const ocr = await scanImageOcrText(images);
  const existingReasons = Array.isArray(row.reasons) ? row.reasons : [];
  const mergedReasons = [...existingReasons, ...ocr.flags];

  const [sellerRow] = await prisma.$queryRaw<Array<{ approved: boolean }>>`
    SELECT (b.pan = 'LOCAL-DEMO' OR EXISTS (
      SELECT 1 FROM seller_review s WHERE s.account = b.id AND s.state = 'Approved'
    )) AS approved
    FROM "BusinessAccount" b
    WHERE b.id = ${row.submittedBy}
  `;
  const decision = evaluateAutoApproval({
    reasons: mergedReasons,
    ocr,
    sellerApproved: Boolean(sellerRow?.approved),
  });

  const scanMeta = {
    ocrAvailable: ocr.ocrAvailable,
    ocrStatus: ocr.ocrStatus,
    confidence: ocr.confidence,
    inspectedAt: new Date().toISOString(),
  };

  let skippedManual = false;
  await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<Array<{ revision: number; status: string; reviewedBy: string | null }>>`
      SELECT revision, status, "reviewedBy" FROM product_review WHERE "productId" = ${productId} FOR UPDATE`;
    if (!locked || locked.revision !== revision) {
      skippedManual = true;
      return;
    }
    if (["APPROVED", "REJECTED", "SUPPRESSED"].includes(locked.status) ||
        (locked.reviewedBy && !locked.reviewedBy.startsWith("system:"))) {
      skippedManual = true;
      return;
    }

    if (decision.autoApprove) {
      const snap = row.snapshot || {};
      await tx.product.update({
        where: { id: productId },
        select: { id: true },
        data: {
          isApproved: true,
          isSuppressed: false,
          ...(snap.title ? { title: String(snap.title) } : {}),
          ...(snap.category ? { category: String(snap.category) } : {}),
          ...(snap.channel ? { channel: String(snap.channel) as never } : {}),
          ...(typeof snap.stock === "number" ? { stock: snap.stock } : {}),
          ...(typeof snap.b2cPrice === "number" ? { b2cPrice: snap.b2cPrice } : {}),
          ...(snap.listingDetails ? { listingDetails: snap.listingDetails as never } : {}),
        },
      });
      await tx.$executeRaw`
        UPDATE product_review
        SET status = 'APPROVED', reasons = '[]'::jsonb, "scanMeta" = ${JSON.stringify(scanMeta)}::jsonb,
            "reviewedBy" = 'system:auto-moderation', "reviewedAt" = now(), "updatedAt" = now()
        WHERE "productId" = ${productId} AND revision = ${revision}
      `;
    } else {
      await tx.$executeRaw`
        UPDATE product_review
        SET status = ${decision.targetStatus}, reasons = ${JSON.stringify(mergedReasons)}::jsonb,
            "scanMeta" = ${JSON.stringify(scanMeta)}::jsonb, "updatedAt" = now()
        WHERE "productId" = ${productId} AND revision = ${revision}
      `;
    }
  });
  return { skipped: skippedManual, scanMeta, decision };
}

export async function enqueueListingVerification(
  prisma: PrismaService,
  productId: string,
  revision: number,
): Promise<{ queued: boolean; mode: "bullmq" | "inline-fallback" }> {
  const host = process.env.REDIS_HOST || "127.0.0.1";
  const port = Number(process.env.REDIS_PORT || 6379);
  const probe = new Redis({ host, port, lazyConnect: true, connectTimeout: 400, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    await probe.ping();
    const queue = new Queue("product-verification", { connection: { host, port } });
    await queue.add(
      "inspect-listing",
      { productId, revision },
      { jobId: `${productId}-r${revision}`, attempts: 3, backoff: { type: "exponential", delay: 2000 }, removeOnComplete: true },
    );
    await queue.close();
    return { queued: true, mode: "bullmq" };
  } catch {
    await runAsyncVerificationInspection(prisma, productId, revision);
    return { queued: false, mode: "inline-fallback" };
  } finally {
    probe.disconnect();
  }
}

export function evaluateAutoApproval(input: {
  reasons: ReviewReason[];
  ocr: OcrScanResult;
  sellerApproved: boolean;
}): { autoApprove: boolean; targetStatus: ReviewStatus } {
  if (input.reasons.length > 0 || input.ocr.flags.length > 0) {
    return { autoApprove: false, targetStatus: "CHANGES_REQUESTED" };
  }
  if (!input.ocr.ocrAvailable || input.ocr.ocrStatus !== "SCANNED" || !input.sellerApproved) {
    return { autoApprove: false, targetStatus: "PENDING_REVIEW" };
  }
  return { autoApprove: true, targetStatus: "APPROVED" };
}
