import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";

export async function initFinanceSyncTable(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS finance_sync_log (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      "refId" TEXT NOT NULL,
      provider TEXT NOT NULL,
      "externalRef" TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING_CONFIG',
      payload JSONB NOT NULL,
      "errorText" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (kind, "refId")
    )
  `);
}

export class ExternalFinanceAdapter {
  private readonly apiUrl = (process.env.FINANCE_API_URL || "").trim().replace(/\/+$/, "");
  private readonly apiKey = (process.env.FINANCE_API_KEY || "").trim();
  private readonly webhookSecret = process.env.FINANCE_WEBHOOK_SECRET || "local-finance-webhook-secret";

  isConfigured(): boolean {
    return Boolean(this.apiUrl && this.apiKey);
  }

  verifyWebhook(payload: string, signature: string): boolean {
    if (!payload || !/^[a-f0-9]{64}$/i.test(signature)) return false;
    const expected = createHmac("sha256", this.webhookSecret).update(payload).digest("hex");
    return timingSafeEqual(Buffer.from(signature.toLowerCase()), Buffer.from(expected));
  }

  signForTest(payload: string): string {
    return createHmac("sha256", this.webhookSecret).update(payload).digest("hex");
  }

  async syncPayout(
    prisma: PrismaService,
    input: { kind: "SETTLEMENT" | "REFUND" | "PAYROLL_SUMMARY"; refId: string; payload: Record<string, unknown> },
  ) {
    const provider = this.isConfigured() ? "EXTERNAL_FINANCE_HTTP" : "LOCAL_FINANCE_SANDBOX";
    let status = this.isConfigured() ? "SYNCED" : "PENDING_CONFIG";
    let externalRef: string | null = null;
    let errorText: string | null = null;

    if (this.isConfigured()) {
      try {
        const res = await fetch(`${this.apiUrl}/v1/payouts`, {
          method: "POST",
          signal: AbortSignal.timeout(5000),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            "Idempotency-Key": `${input.kind}-${input.refId}`,
          },
          body: JSON.stringify(input.payload),
        });
        if (!res.ok) {
          status = "FAILED";
          errorText = `HTTP ${res.status}`;
        } else {
          const data = (await res.json().catch(() => ({}))) as { referenceId?: string };
          externalRef = typeof data.referenceId === "string" ? data.referenceId : null;
        }
      } catch (e) {
        status = "FAILED";
        errorText = e instanceof Error ? e.message.slice(0, 200) : "Connection failed";
      }
    }

    await prisma.$executeRaw`
      INSERT INTO finance_sync_log (id, kind, "refId", provider, "externalRef", status, payload, "errorText")
      VALUES (${randomUUID()}, ${input.kind}, ${input.refId}, ${provider}, ${externalRef}, ${status}, ${JSON.stringify(input.payload)}::jsonb, ${errorText})
      ON CONFLICT (kind, "refId") DO UPDATE SET
        provider = EXCLUDED.provider,
        "externalRef" = COALESCE(EXCLUDED."externalRef", finance_sync_log."externalRef"),
        status = EXCLUDED.status,
        payload = EXCLUDED.payload,
        "errorText" = EXCLUDED."errorText",
        "updatedAt" = now()
    `;
    return { configured: this.isConfigured(), provider, status, externalRef, errorText };
  }
}

export async function handleFinanceWebhook(
  prisma: PrismaService,
  adapter: ExternalFinanceAdapter,
  rawPayload: string,
  signature: string,
) {
  if (!adapter.verifyWebhook(rawPayload, signature)) {
    throw new UnauthorizedException("Invalid Finance webhook signature.");
  }
  let parsed: { refId?: string; event?: string; externalRef?: string };
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    throw new BadRequestException("Malformed Finance webhook payload.");
  }
  const refId = typeof parsed.refId === "string" ? parsed.refId.trim() : "";
  const event = typeof parsed.event === "string" ? parsed.event.trim() : "";
  const nextStatus = event === "payout.paid" ? "PAID" : event === "payout.failed" ? "FAILED" : "";
  if (!refId || !nextStatus) {
    throw new BadRequestException("Unsupported Finance webhook event or missing refId.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      UPDATE finance_sync_log
      SET status = ${nextStatus}, "externalRef" = COALESCE(${parsed.externalRef || null}, "externalRef"), "updatedAt" = now()
      WHERE "refId" = ${refId}
    `;
    await tx.$executeRaw`
      UPDATE settlement_payout
      SET status = ${nextStatus}, "externalRef" = COALESCE(${parsed.externalRef || null}, "externalRef"), "updatedAt" = now()
      WHERE id = ${refId} AND status = 'QUEUED'
    `;
  });

  return { ok: true, refId, status: nextStatus };
}

