import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { PrismaService } from "../prisma/prisma.service";

export type OrderStatus =
  | "NEW_ORDER"
  | "PACKED"
  | "SHIPPED"
  | "DELIVERED"
  | "RETURN_REQUESTED"
  | "REFUNDED"
  | "CANCELLED";

const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  NEW_ORDER: ["PACKED", "CANCELLED"],
  PACKED: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: ["RETURN_REQUESTED"],
  RETURN_REQUESTED: ["REFUNDED"],
  REFUNDED: [],
  CANCELLED: [],
};

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface PaymentIntentRequest {
  orderId: string;
  amountPaise: number;
  currency: "INR";
  idempotencyKey: string;
}

export interface PaymentAdapter {
  readonly provider: string;
  createIntent(req: PaymentIntentRequest): Promise<{ intentId: string; status: "PENDING" | "AUTHORIZED" }>;
  verifyWebhook(payload: string, signature: string): boolean;
}

export interface SettlementRequest {
  sellerId: string;
  orderId: string;
  netAmountPaise: number;
  idempotencyKey: string;
}

export interface SettlementAdapter {
  readonly provider: string;
  queuePayout(req: SettlementRequest): Promise<{ payoutId: string; status: "QUEUED" | "FAILED" }>;
}

export async function initPaymentLedgerTable(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS payment_transaction (
      id TEXT PRIMARY KEY,
      "orderId" TEXT NOT NULL,
      provider TEXT NOT NULL,
      "intentId" TEXT NOT NULL UNIQUE,
      "amountPaise" INT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL DEFAULT 'PENDING',
      "idempotencyKey" TEXT NOT NULL UNIQUE,
      "rawMeta" JSONB NOT NULL DEFAULT '{}'::jsonb,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_payment_tx_order ON payment_transaction ("orderId", "createdAt" DESC)
  `);
}

export class SandboxPaymentAdapter implements PaymentAdapter {
  readonly provider = "LOCAL_SANDBOX";
  private readonly webhookSecret: string;

  constructor(secret?: string) {
    this.webhookSecret = secret || process.env.PAYMENT_WEBHOOK_SECRET || "local-sandbox-webhook-secret";
  }

  async createIntent(req: PaymentIntentRequest) {
    if (!req.orderId || !Number.isInteger(req.amountPaise) || req.amountPaise <= 0 || !req.idempotencyKey) {
      throw new BadRequestException("Invalid payment intent request.");
    }
    return { intentId: `sbx_${randomUUID().replace(/-/g, "").slice(0, 16)}`, status: "PENDING" as const };
  }

  verifyWebhook(payload: string, signature: string): boolean {
    if (!payload || !/^[a-f0-9]{64}$/i.test(signature)) return false;
    const expected = createHmac("sha256", this.webhookSecret).update(payload).digest("hex");
    return timingSafeEqual(Buffer.from(signature.toLowerCase()), Buffer.from(expected));
  }

  signForTest(payload: string): string {
    return createHmac("sha256", this.webhookSecret).update(payload).digest("hex");
  }
}

export async function recordPaymentIntent(
  prisma: PrismaService,
  adapter: PaymentAdapter,
  req: PaymentIntentRequest,
) {
  const [existing] = await prisma.$queryRaw<
    Array<{ id: string; intentId: string; status: string; amountPaise: number }>
  >`SELECT id, "intentId", status, "amountPaise" FROM payment_transaction WHERE "idempotencyKey" = ${req.idempotencyKey}`;
  if (existing) return existing;

  const created = await adapter.createIntent(req);
  const id = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO payment_transaction (id, "orderId", provider, "intentId", "amountPaise", currency, status, "idempotencyKey")
    VALUES (${id}, ${req.orderId}, ${adapter.provider}, ${created.intentId}, ${req.amountPaise}, ${req.currency}, ${created.status}, ${req.idempotencyKey})
    ON CONFLICT ("idempotencyKey") DO NOTHING
  `;
  return { id, intentId: created.intentId, status: created.status, amountPaise: req.amountPaise };
}

export async function handlePaymentWebhook(
  prisma: PrismaService,
  adapter: PaymentAdapter,
  rawPayload: string,
  signature: string,
) {
  if (!adapter.verifyWebhook(rawPayload, signature)) {
    throw new UnauthorizedException("Invalid payment webhook signature.");
  }
  let parsed: { intentId?: string; event?: string };
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    throw new BadRequestException("Malformed webhook payload.");
  }
  const intentId = typeof parsed.intentId === "string" ? parsed.intentId.trim() : "";
  const event = typeof parsed.event === "string" ? parsed.event.trim() : "";
  const nextStatus =
    event === "payment.captured" ? "CAPTURED"
    : event === "payment.failed" ? "FAILED"
    : event === "refund.processed" ? "REFUNDED"
    : "";
  if (!intentId || !nextStatus) {
    throw new BadRequestException("Unsupported webhook event or missing intentId.");
  }
  const updated = await prisma.$executeRaw`
    UPDATE payment_transaction
    SET status = ${nextStatus}, "rawMeta" = ${rawPayload}::jsonb, "updatedAt" = now()
    WHERE "intentId" = ${intentId}
      AND NOT (status = 'REFUNDED')
      AND NOT (status = 'CAPTURED' AND ${nextStatus} = 'FAILED')
  `;
  return { ok: true, updated: Number(updated), intentId, status: nextStatus };
}

export interface LogisticsAdapter {
  readonly provider: string;
  createShipment(req: { orderId: string; carrier: string }): Promise<{ awb: string; status: string }>;
}

export class SandboxLogisticsAdapter implements LogisticsAdapter {
  readonly provider = "LOCAL_LOGISTICS_SANDBOX";
  async createShipment(req: { orderId: string; carrier: string }) {
    const awb = `1PL-${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    return { awb, status: "PICKUP_SCHEDULED" };
  }
}

export async function initShipmentTable(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS shipment_tracking (
      id TEXT PRIMARY KEY,
      "orderId" TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      awb TEXT NOT NULL UNIQUE,
      carrier TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PICKUP_SCHEDULED',
      events JSONB NOT NULL DEFAULT '[]'::jsonb,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_shipment_tracking_status ON shipment_tracking (status, "updatedAt" DESC)
  `);
}

export async function upsertShipmentForOrder(
  prisma: Pick<PrismaService, "$executeRaw" | "$queryRaw">,
  orderId: string,
  status: "PICKUP_SCHEDULED" | "IN_TRANSIT" | "DELIVERED",
  note: string,
  carrier = "1PLACEE Express (Sandbox)",
) {
  const adapter = new SandboxLogisticsAdapter();
  const created = await adapter.createShipment({ orderId, carrier });
  const event = { status, note, at: new Date().toISOString() };
  await prisma.$executeRaw`
    INSERT INTO shipment_tracking (id, "orderId", provider, awb, carrier, status, events)
    VALUES (${randomUUID()}, ${orderId}, ${adapter.provider}, ${created.awb}, ${carrier}, ${status}, ${JSON.stringify([event])}::jsonb)
    ON CONFLICT ("orderId") DO UPDATE SET
      status = EXCLUDED.status,
      events = shipment_tracking.events || ${JSON.stringify([event])}::jsonb,
      "updatedAt" = now()
  `;
  const [row] = await prisma.$queryRaw<
    Array<{ awb: string; carrier: string; status: string; events: unknown }>
  >`SELECT awb, carrier, status, events FROM shipment_tracking WHERE "orderId" = ${orderId}`;
  return row;
}

export async function initSettlementTables(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS settlement_payout (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      "sellerId" TEXT,
      "orderId" TEXT NOT NULL,
      "grossPaise" INT NOT NULL,
      "feePaise" INT NOT NULL DEFAULT 0,
      "netPaise" INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      "idempotencyKey" TEXT NOT NULL UNIQUE,
      "externalRef" TEXT,
      "createdBy" TEXT NOT NULL,
      "approvedBy" TEXT,
      "approvedAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_settlement_payout_status ON settlement_payout (status, "createdAt" DESC)
  `);
}

export class SandboxSettlementAdapter implements SettlementAdapter {
  readonly provider = "LOCAL_FINANCE_SANDBOX";
  async queuePayout(req: SettlementRequest) {
    return {
      payoutId: `SBX-PAYOUT-${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`,
      status: "QUEUED" as const,
    };
  }
}

export async function createSettlementDraft(
  prisma: PrismaService,
  input: {
    kind: "SELLER_SETTLEMENT" | "BUYER_REFUND";
    sellerId?: string | null;
    orderId: string;
    grossPaise: number;
    feePaise: number;
    createdBy: string;
    idempotencyKey: string;
  },
) {
  if (!input.orderId || !Number.isInteger(input.grossPaise) || input.grossPaise <= 0 ||
      !Number.isInteger(input.feePaise) || input.feePaise < 0 || input.feePaise >= input.grossPaise) {
    throw new BadRequestException("Invalid settlement or refund amounts.");
  }
  const [existing] = await prisma.$queryRaw<Array<{ id: string; status: string; netPaise: number }>>`
    SELECT id, status, "netPaise" FROM settlement_payout WHERE "idempotencyKey" = ${input.idempotencyKey}`;
  if (existing) return existing;

  const id = randomUUID();
  const netPaise = input.grossPaise - input.feePaise;
  await prisma.$executeRaw`
    INSERT INTO settlement_payout (id, kind, "sellerId", "orderId", "grossPaise", "feePaise", "netPaise", status, "idempotencyKey", "createdBy")
    VALUES (${id}, ${input.kind}, ${input.sellerId || null}, ${input.orderId}, ${input.grossPaise}, ${input.feePaise}, ${netPaise}, 'DRAFT', ${input.idempotencyKey}, ${input.createdBy})
    ON CONFLICT ("idempotencyKey") DO NOTHING
  `;
  return { id, status: "DRAFT", netPaise };
}

export async function decideSettlement(
  prisma: PrismaService,
  adapter: SettlementAdapter,
  input: { id: string; approve: boolean; actorEmail: string },
) {
  const { ForbiddenException, ConflictException, NotFoundException } = await import("@nestjs/common");
  return prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<
      Array<{ id: string; sellerId: string | null; orderId: string; netPaise: number; status: string; createdBy: string; idempotencyKey: string }>
    >`SELECT id, "sellerId", "orderId", "netPaise", status, "createdBy", "idempotencyKey" FROM settlement_payout WHERE id = ${input.id} FOR UPDATE`;
    if (!row) throw new NotFoundException("Settlement record not found.");
    if (row.status !== "DRAFT") throw new ConflictException("Only DRAFT records can be decided.");
    if (row.createdBy === input.actorEmail) {
      throw new ForbiddenException("Separate reviewer required (maker cannot approve own draft).");
    }
    if (!input.approve) {
      await tx.$executeRaw`
        UPDATE settlement_payout SET status = 'REJECTED', "approvedBy" = ${input.actorEmail}, "approvedAt" = now(), "updatedAt" = now()
        WHERE id = ${row.id}
      `;
      return { ok: true, id: row.id, status: "REJECTED", externalRef: null };
    }
    const queued = await adapter.queuePayout({
      sellerId: row.sellerId || "buyer-refund",
      orderId: row.orderId,
      netAmountPaise: row.netPaise,
      idempotencyKey: row.idempotencyKey,
    });
    await tx.$executeRaw`
      UPDATE settlement_payout
      SET status = ${queued.status}, "externalRef" = ${queued.payoutId}, "approvedBy" = ${input.actorEmail}, "approvedAt" = now(), "updatedAt" = now()
      WHERE id = ${row.id}
    `;
    return { ok: true, id: row.id, status: queued.status, externalRef: queued.payoutId };
  });
}
