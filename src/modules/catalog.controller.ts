import { Prisma } from "@prisma/client";
import { Req as StaffRequest, Res as StaffResponse } from "@nestjs/common";
import { eligibleSeller } from "./admin/sellers";
import {ipOf,requireStaff} from "./admin/access";
import {
  BadRequestException, Body, CanActivate, ConflictException, Controller, ExecutionContext, ForbiddenException, Get, Header,
  Headers, HttpException, Injectable, NotFoundException, OnModuleInit, Param, Post, Query, StreamableFile, UploadedFiles,
  UseGuards, UseInterceptors,
} from "@nestjs/common";
import { checkListingContent, enqueueListingVerification, initProductReviewTable, inspectImageBuffers } from "./catalog-verification";
import { initCmsTables } from "./catalog-cms";
import { canTransitionOrder, createSettlementDraft, decideSettlement, handlePaymentWebhook, initPaymentLedgerTable, initSettlementTables, initShipmentTable, recordPaymentIntent, SandboxPaymentAdapter, SandboxSettlementAdapter, upsertShipmentForOrder } from "./order-fulfillment";
import { ExternalFinanceAdapter, handleFinanceWebhook, initFinanceSyncTable } from "./external-finance";
import { checkRateLimit, getDepartmentWorkspaceData, getOperationalAnalytics, initNotificationTables, listNotifications, markNotificationRead, pushNotification } from "./notifications-analytics";
import { handleShopperCart, handleShopperWishlist, initShopperStorageTables } from "./shopper-storage";
import {
  handleShopperAddresses,
  handleShopperAuth,
  handleShopperProfile,
  initShopperAuthTables,
  resolveShopperOrLocal,
} from "./shopper-auth";
import { FilesInterceptor } from "@nestjs/platform-express";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { IsInt, IsJSON, IsOptional, IsString, Max, MaxLength, Min, Matches } from "class-validator";
import { Type } from "class-transformer";
import { PrismaService } from "../prisma/prisma.service";

class PublishProduct {
  @IsString() @Matches(/\S/) @MaxLength(180) title!: string;
  @IsString() @Matches(/\S/) @MaxLength(150) category!: string;
  @IsString() @Matches(/\S/) @MaxLength(5000) description!: string;
  @IsString() @Matches(/\S/) @MaxLength(90) sku!: string;
  @IsString() @Matches(/^\d{4,8}$/) hsn!: string;
  @IsString() @Matches(/^[a-f0-9-]{36}$/) requestId!: string;
  @IsOptional() @IsString() @MaxLength(120) brand?: string;
  @IsOptional() @IsString() @MaxLength(120) model?: string;
  @IsOptional() @IsString() @MaxLength(16) channel?: string;
  @IsOptional() @IsString() @MaxLength(100) productId?: string;
  @IsOptional() @IsJSON() @MaxLength(10000) specifications?: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(1000000000) inclusivePaise!: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(10000) gstBasisPoints!: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(1000000) stock!: number;
}

type Upload = { buffer: Buffer };



@Injectable()
class LocalCatalogPublishGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{
      headers: { origin?: string };
      socket: { remoteAddress?: string };
    }>();
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress || "");
    if (process.env.NODE_ENV === "production" || process.env.LOCAL_CATALOG_PUBLISH !== "true" || !local ||
        !["http://localhost:3000", "http://127.0.0.1:3000"].includes(request.headers.origin || "")) {
      throw new ForbiddenException("Publishing requires an authenticated seller. Local publishing is disabled or unavailable.");
    }
    return true;
  }
}

@Injectable()
class LocalCheckoutGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const { headers, socket } = context.switchToHttp().getRequest();
    return process.env.NODE_ENV !== "production" && process.env.LOCAL_CATALOG_PUBLISH === "true" &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress) &&
      ["http://localhost:3000", "http://localhost:3003"].includes(headers.origin);
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function cleanText(value: unknown, max: number) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function productVideo(value: unknown) {
  const text = cleanText(value, 1000);
  if (!text) return "";
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password && /\.(mp4|webm)$/i.test(url.pathname) ? url.href : "";
  } catch {
    return "";
  }
}

function localProfile(profile?: string) {
  if (profile === "vinoth") return { email: "vinoth-local@1placee.invalid", gstin: "LOCAL-VINOTH", name: "Vinothkumar" };
  if (profile === "catalog") return { email: "catalog-demo@1placee.invalid", gstin: "LOCAL-CATALOG-DEMO", name: "Local catalog demo" };
  if (profile && /^[a-f0-9]{64}$/.test(profile)) {
    return { email: profile + "@demo.1placee.invalid", gstin: "LOCAL-" + profile, name: "Demo business" };
  }
  throw new ForbiddenException("Choose a local profile.");
}

@Controller("catalog")
export class CatalogController implements OnModuleInit {
  constructor(private readonly prisma: PrismaService) {}
  async onModuleInit() {
    await initProductReviewTable(this.prisma);
    await initCmsTables(this.prisma);
    await initPaymentLedgerTable(this.prisma);
    await initShipmentTable(this.prisma);
    await initSettlementTables(this.prisma);
    await initFinanceSyncTable(this.prisma);
    await initNotificationTables(this.prisma);
    await initShopperStorageTables(this.prisma);
    await initShopperAuthTables(this.prisma);
  }

  @Post("auth/shopper")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async shopperAuth(
    @StaffRequest() req: any,
    @StaffResponse({ passthrough: true }) res: { setHeader: (k: string, v: string) => void },
    @Body() body: Record<string, unknown>,
  ) {
    const allowDemo = process.env.NODE_ENV !== "production" && process.env.LOCAL_CATALOG_PUBLISH === "true";
    return handleShopperAuth(this.prisma, req, res, body, allowDemo);
  }

  @Post("b2c/profile/local")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async shopperProfile(
    @StaffRequest() req: any,
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
  ) {
    const actor = await resolveShopperOrLocal(this.prisma, req.headers?.cookie, profileName);
    return handleShopperProfile(this.prisma, actor.email, body);
  }

  @Post("b2c/addresses/local")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async shopperAddresses(
    @StaffRequest() req: any,
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
  ) {
    const actor = await resolveShopperOrLocal(this.prisma, req.headers?.cookie, profileName);
    return handleShopperAddresses(this.prisma, actor.email, body);
  }

  @Post("b2c/orders/mine")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async myOrders(
    @StaffRequest() req: any,
    @Headers("x-local-profile") profileName: string,
  ) {
    const actor = await resolveShopperOrLocal(this.prisma, req.headers?.cookie, profileName);
    return this.prisma.$queryRaw`
      SELECT o.id AS "orderId", o.status::text AS status, o.channel::text AS channel,
        o."createdAt", r.receipt->'items' AS items, r.receipt->'total' AS total,
        r.receipt->'gst' AS gst, r.receipt->>'storefront' AS storefront,
        r.receipt->>'paymentMode' AS "paymentMode", r.receipt->'afterSales' AS "afterSales",
        s.awb, s.carrier, s.events AS "shipmentEvents", r.receipt->>'deliveryDate' AS "deliveryDate",
          r.receipt->'codCollection'->>'at' AS "collectedAt", s.status AS "shipmentStatus"
      FROM "Order" o
      JOIN "User" u ON u.id = o."buyerId"
      LEFT JOIN "CheckoutReceipt" r ON r."orderId" = o.id
      LEFT JOIN shipment_tracking s ON s."orderId" = o.id
      WHERE u.email = ${actor.email} AND u."isActive"
      ORDER BY o."createdAt" DESC
      LIMIT 100
    `;
  }

  @Post("b2c/account/local")
  @UseGuards(LocalCheckoutGuard)
  async account(@Body() body: Record<string, unknown>) {
    const email = cleanText(body.email, 180).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequestException("Enter a valid email.");
    const id = createHash("sha256").update(email).digest("hex");
    const profile = localProfile(id);
    const name = cleanText(body.name, 80);
    if (body.signup && !name) throw new BadRequestException("Enter your name.");
    const user = body.signup
      ? await this.prisma.user.upsert({ where: { email: profile.email }, update: {},
          create: { name, email: profile.email, password: randomUUID() } })
      : await this.prisma.user.findUnique({ where: { email: profile.email } });
    if (!user?.isActive) throw new BadRequestException("No active demo account found. Create an account first.");
    return { id, name: user.name, email };
  }

  @Post("b2c/returns/local")
  @UseGuards(LocalCheckoutGuard)
  async returns(@StaffRequest() staffReq:any, @Body() body: Record<string, unknown>, @Headers("origin") origin: string) {
    const agent=await requireStaff(this.prisma,staffReq,"Returns",false,body.action==="list"?"read":body.action==="refund"?"manage":"lead");
    if (origin !== "http://localhost:3000") throw new ForbiddenException();
    if (body.action !== "list") {
      const transitions: Record<string, [string,string]> = {
        approve: ["Requested","Approved"], reject: ["Requested","Declined"],
        collect: ["Approved","Collected"], refund: ["Collected","Refunded (demo)"],
        dispatch: ["Collected","Replacement shipped"], deliver: ["Replacement shipped","Replacement delivered"]
      };
      const action = String(body.action);
      if (!Object.prototype.hasOwnProperty.call(transitions, action)) throw new BadRequestException();
      const [before, after] = transitions[action];
      const type = action === "refund" ? "return" : "replacement";
      const orderId = cleanText(body.id, 100);
      await this.prisma.$transaction(async (tx) => {
        const modified = await tx.$queryRaw<Array<{ orderId: string; totalPaise: number | null }>>`
          WITH modified AS (
            UPDATE "CheckoutReceipt"
            SET receipt = jsonb_set(receipt, '{afterSales,status}', to_jsonb(${after}::text))
            WHERE "orderId" = ${orderId}
              AND receipt #>> '{afterSales,status}' = ${before}
              AND (${before !== "Collected"} OR receipt #>> '{afterSales,type}' = ${type})
            RETURNING "orderId", (receipt->>'total')::int AS "totalPaise"
          )
          SELECT "orderId", "totalPaise" FROM modified
        `;
        if (!modified.length) throw new BadRequestException("Request changed. Refresh and try again.");
        await tx.$executeRaw`
          INSERT INTO placee_staff_events(ip, actor, event, target)
          VALUES(${ipOf(staffReq)}, ${agent.email}, ${before + " to " + after}, ${orderId})
        `;
        if (action === "refund") {
          await tx.$executeRaw`
            UPDATE "Product" p SET stock = p.stock + i.qty
            FROM "OrderItem" i
            WHERE i."orderId" = ${orderId} AND p.id = i."productId"
          `;
          const refundPaise = Math.max(0, Number(modified[0]?.totalPaise ?? 0));
          await tx.$executeRaw`
            INSERT INTO settlement_payout (id, kind, "sellerId", "orderId", "grossPaise", "feePaise", "netPaise", status, "idempotencyKey", "createdBy")
            VALUES (${randomUUID()}, 'BUYER_REFUND', null, ${orderId}, ${refundPaise}, 0, ${refundPaise}, 'DRAFT', ${"refund:" + orderId}, ${agent.email})
            ON CONFLICT ("idempotencyKey") DO NOTHING
          `;
        }
      });
    }
    return this.prisma.$queryRaw`
      SELECT "orderId", receipt->'afterSales' AS request, receipt->'items' AS items,
        receipt->'total' AS total, receipt->>'storefront' AS storefront
      FROM "CheckoutReceipt" WHERE receipt ? 'afterSales' ORDER BY receipt #>> '{afterSales,createdAt}' DESC`;
  }

  @Post("b2c/checkout/local")
  @UseGuards(LocalCheckoutGuard)
  async checkout(
    @Body() body: Record<string, unknown>,
    @Headers("origin") origin: string,
    @StaffRequest() staffReq?: any,
  ) {
    const lines = body.items;
    if (!Array.isArray(lines) || !lines.length || lines.length > 30) throw new BadRequestException("Choose products first.");
    const items = lines.map(asObject).map(({ id, quantity }) => {
      if (typeof id !== "string" || !/^[a-z0-9-]{1,100}$/.test(id) ||
          typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 100)
        throw new BadRequestException("Invalid product or quantity.");
      return { id, quantity };
    }).sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(items.map(item => item.id)).size !== items.length) throw new BadRequestException("Duplicate product.");
    const key = cleanText(body.key, 100);
    const address = Object.fromEntries(["name","phone","street","city","pin"].map(k => [k, cleanText(asObject(body.address)[k], 180)]));
    const placing = body.place === true;
    const profile = await resolveShopperOrLocal(
      this.prisma,
      staffReq?.headers?.cookie,
      body.profile === "guest" && !placing ? "vinoth" : String(body.profile ?? "vinoth"),
    );
    const buyerEmail = profile.email;
    const storefront = origin === "http://localhost:3003" ? "Retail" : origin === "http://localhost:3000" ? "Business B2C" : null;
    if (placing && (!/^[a-f0-9-]{36}$/.test(key) || !address.name || !address.street || !address.city ||
        !/^[1-9]\d{5}$/.test(address.pin) || !/^\d{10}$/.test(address.phone)))
      throw new BadRequestException("Enter a complete address, six-digit PIN and ten-digit phone.");

    return this.prisma.$transaction(async tx => {
      const [account] = await tx.$queryRaw<{isActive:boolean}[]>`SELECT "isActive" FROM "User" WHERE email=${buyerEmail} FOR SHARE`;
      if (account && !account.isActive && body.profile !== "guest") throw new ForbiddenException("Account inactive. Contact support.");
      if (placing) {
        await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${key}))) AS acquire`;
      }
      if (/^[a-f0-9-]{36}$/.test(key)) {
        const [previous] = await tx.$queryRaw<Array<{receipt:unknown; matches:boolean}>>`
          SELECT r.receipt, (u.email=${buyerEmail} AND u."isActive" AND ${body.profile!=="guest"}
            AND r.receipt->>'storefront'=${storefront}) AS matches
          FROM "CheckoutReceipt" r JOIN "Order" o ON o.id=r."orderId"
          JOIN "User" u ON u.id=o."buyerId" WHERE r.id=${key}`;
        if (previous) {
          if (!previous.matches) throw new ConflictException("This checkout has ended. Start a new checkout.");
          return previous.receipt;
        }
      }
      const recipients = new Set<string>();
      const priced = [];
      for (const item of items) {
        const [row] = await tx.$queryRaw<Array<{title:string;stock:number;price:number;gst:number;sellerEmail:string}>>`
          SELECT p.title,p.stock,u.email AS "sellerEmail",(p."listingDetails"->>'inclusivePaise')::int AS price,
            (p."listingDetails"->>'gstBasisPoints')::int AS gst
          FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId"
          WHERE p.id=${item.id} AND p.channel IN ('B2C', 'BOTH') AND p."isApproved" AND NOT p."isSuppressed"
            AND p."listingDetails" IS NOT NULL AND ${eligibleSeller()} FOR UPDATE OF p FOR SHARE OF b,u`;
        if (!row || row.stock < item.quantity) throw new BadRequestException("A selected item has insufficient stock or is unavailable.");
        if (row.sellerEmail === buyerEmail) {
          throw new BadRequestException("You cannot buy a product from your own seller account.");
        }
        recipients.add(row.sellerEmail);
        priced.push({ ...item, title: row.title, price: row.price, net: Math.round(row.price * 10000 / (10000 + row.gst)) });
      }
      const total = priced.reduce((sum, line) => sum + line.price * line.quantity, 0);
      if (Math.round(total / 100) > 2_147_483_647) throw new BadRequestException("Order total exceeds the limit.");
      const net = priced.reduce((sum, line) => sum + line.net * line.quantity, 0);
      const gatewayKey = process.env.RAZORPAY_KEY_ID;
      const secret = process.env.RAZORPAY_KEY_SECRET;
      const gateway = gatewayKey?.startsWith("rzp_test_") && secret ? gatewayKey : null;
      const quote = { items: priced, total, net, gst: total - net, delivery: 0, gateway };
      if (!placing) return quote;
      if (body.expected !== total) throw new BadRequestException("Price changed. Refresh your quote and review the total.");
      let paymentMode = "DEMO_COD";
      let paymentId: string | undefined;
      if (body.method && body.method !== "cod") {
        if (!["upi","card","netbanking"].includes(String(body.method))) throw new BadRequestException("Invalid method.");
        if (gateway && secret) {
          const binding = createHash("sha256").update(JSON.stringify([key,priced,address])).digest("hex");
          if (body.prepare === true) return { ...quote, binding };
          const proof = asObject(body.proof);
          const order = cleanText(proof.razorpay_order_id,80);
          paymentId = cleanText(proof.razorpay_payment_id,80);
          const signature = cleanText(proof.razorpay_signature,100);
          const expected = createHmac("sha256",secret).update(order+"|"+paymentId).digest("hex");
          if (!/^order_\w+$/.test(order) || !/^pay_\w+$/.test(paymentId) || !/^[a-f0-9]{64}$/.test(signature) ||
              !timingSafeEqual(Buffer.from(signature),Buffer.from(expected))) throw new BadRequestException("Invalid payment signature.");
          const headers = { Authorization: "Basic "+Buffer.from(gateway+":"+secret).toString("base64") };
          const [orderResponse, paymentResponse] = await Promise.all(["orders/"+order,"payments/"+paymentId].map(path =>
            fetch("https://api.razorpay.com/v1/"+path,{headers,signal:AbortSignal.timeout(3000)})));
          if (!orderResponse.ok || !paymentResponse.ok) throw new BadRequestException("Payment check unavailable. Retry verification.");
          const remote = await orderResponse.json();
          const paid = await paymentResponse.json();
          if (remote.notes?.binding !== binding || paid.order_id !== order || paid.amount !== total ||
              paid.currency !== "INR" || paid.status !== "captured" || paid.id !== paymentId)
            throw new BadRequestException("Payment has not been matched and captured. Retry verification.");
          paymentMode = "TEST_"+String(paid.method).toUpperCase();
        } else {
          if (body.simulation !== "success") throw new BadRequestException("Demo payment declined. Try again or choose another method.");
          paymentMode = "SIMULATED_"+String(body.method).toUpperCase();
        }
      }
      const buyer = await tx.user.upsert({ where: {email:buyerEmail}, update:{},
        create:{ email:buyerEmail,name:profile.name,password:randomUUID() } });
      if (!buyer.isActive) throw new ForbiddenException("Account inactive.");
      const order = await tx.order.create({ data:{
        buyerId:buyer.id, totalAmount:Math.round(total/100), paymentMode,
        items:{create:priced.map(line=>({productId:line.id,qty:line.quantity,unitPrice:Math.round(line.price/100)}))}
      }, select:{id:true} });
      for (const line of priced) await tx.product.update({where:{id:line.id},data:{stock:{decrement:line.quantity}}});
      const deliveryWindows = await tx.$queryRaw<Array<{ terms: string }>>`
        SELECT DISTINCT ON ("productId") terms FROM "StoreCampaign"
        WHERE "productId" = ANY(${priced.map(line => line.id)}::text[]) AND kind='delivery'
          AND approved AND expires > now() AND label=${address.pin}
        ORDER BY "productId", expires DESC
      `;
      const ranges = deliveryWindows.map(window => window.terms.match(/^(\d+)-(\d+)$/));
      const estimatedDays = ranges.length === priced.length && ranges.every(Boolean)
        ? [Math.max(...ranges.map(range => Number(range?.[1]))), Math.max(...ranges.map(range => Number(range?.[2])))]
        : null;
      const receipt = {...quote,estimatedDays,storefront,orderId:order.id,paymentMode,paymentId};
      await tx.$executeRaw`INSERT INTO "CheckoutReceipt" (id,"orderId",address,receipt)
        VALUES (${key},${order.id},${JSON.stringify(address)}::jsonb,${JSON.stringify(receipt)}::jsonb)`;
      for (const recipient of recipients) {
        await pushNotification(tx, {
          recipient, channel: "ORDER", title: "New B2C order",
          body: "Order " + order.id + " is ready for packing.", href: "/orders#b2c",
        });
      }
      return receipt;
    }, {timeout:10000}).then(async result => {
      if (!body.prepare || !result || typeof result !== "object" || !("binding" in result)) return result;
      const gateway = process.env.RAZORPAY_KEY_ID;
      const secret = process.env.RAZORPAY_KEY_SECRET;
      if (!gateway?.startsWith("rzp_test_") || !secret) throw new BadRequestException("Test gateway unavailable.");
      const response = await fetch("https://api.razorpay.com/v1/orders", {
        method:"POST", signal:AbortSignal.timeout(10000),
        headers:{"Content-Type":"application/json",Authorization:"Basic "+Buffer.from(gateway+":"+secret).toString("base64")},
        body:JSON.stringify({amount:body.expected,currency:"INR",receipt:key,notes:{binding:result.binding}})
      });
      if (!response.ok) throw new BadRequestException("Could not open test checkout. Check Razorpay settings.");
      return {...result,gatewayOrder:(await response.json()).id};
    });
  }

  @Post("payments/sandbox/intent")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async createSandboxPaymentIntent(@Body() body: Record<string, unknown>) {
    const orderId = cleanText(body.orderId, 100);
    const amountPaise = Number(body.amountPaise);
    const idempotencyKey = cleanText(body.idempotencyKey, 100) || randomUUID();
    return recordPaymentIntent(this.prisma, new SandboxPaymentAdapter(), {
      orderId,
      amountPaise,
      currency: "INR",
      idempotencyKey,
    });
  }

  @Post("payments/webhook")
  @Header("Cache-Control", "no-store")
  async paymentWebhook(
    @Headers("x-webhook-signature") signature: string,
    @Body() body: Record<string, unknown>,
  ) {
    if (!checkRateLimit("pay-webhook", 120)) throw new HttpException("Rate limit exceeded.", 429);
    return handlePaymentWebhook(
      this.prisma,
      new SandboxPaymentAdapter(),
      JSON.stringify(body || {}),
      signature || "",
    );
  }

  @Post("finance/settlements")
  @Header("Cache-Control", "no-store")
  async settlements(@StaffRequest() staffReq: any, @Body() body: Record<string, unknown>) {
    const action = String(body.action || "list");
    const agent = await requireStaff(
      this.prisma,
      staffReq,
      "Finance",
      false,
      action === "list" ? "read" : action === "draft" ? "manage" : "lead",
    );
    if (action === "list") {
      return this.prisma.$queryRaw`
        SELECT id, kind, "sellerId", "orderId", "grossPaise", "feePaise", "netPaise", status, "externalRef", "createdBy", "approvedBy", "approvedAt", "createdAt"
        FROM settlement_payout
        ORDER BY "createdAt" DESC
        LIMIT 100
      `;
    }
    if (action === "draft") {
      const kind = body.kind === "BUYER_REFUND" ? "BUYER_REFUND" : "SELLER_SETTLEMENT";
      const result = await createSettlementDraft(this.prisma, {
        kind,
        sellerId: cleanText(body.sellerId, 100) || null,
        orderId: cleanText(body.orderId, 100),
        grossPaise: Number(body.grossPaise),
        feePaise: Number(body.feePaise || 0),
        createdBy: agent.email,
        idempotencyKey: cleanText(body.idempotencyKey, 100) || randomUUID(),
      });
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"Settlement draft " + kind},${result.id})`;
      return result;
    }
    if (action === "sync_logs") {
      const adapter = new ExternalFinanceAdapter();
      const logs = await this.prisma.$queryRaw`
        SELECT id, kind, "refId", provider, "externalRef", status, "errorText", "updatedAt"
        FROM finance_sync_log
        ORDER BY "updatedAt" DESC
        LIMIT 50
      `;
      return { configured: adapter.isConfigured(), logs };
    }
    if (action === "approve" || action === "reject") {
      const id = cleanText(body.id, 100);
      const res = await decideSettlement(this.prisma, new SandboxSettlementAdapter(), {
        id,
        approve: action === "approve",
        actorEmail: agent.email,
      });
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"Settlement " + action},${id})`;
      if (action === "approve") {
        const sync = await new ExternalFinanceAdapter().syncPayout(this.prisma, {
          kind: "SETTLEMENT",
          refId: id,
          payload: { settlementId: id, externalRef: res.externalRef },
        });
        return { ...res, sync };
      }
      return res;
    }
    throw new BadRequestException("Unsupported settlement action.");
  }

  @Post("finance/webhook")
  @Header("Cache-Control", "no-store")
  async financeWebhook(
    @Headers("x-finance-signature") signature: string,
    @Body() body: Record<string, unknown>,
  ) {
    if (!checkRateLimit("fin-webhook", 120)) throw new HttpException("Rate limit exceeded.", 429);
    return handleFinanceWebhook(
      this.prisma,
      new ExternalFinanceAdapter(),
      JSON.stringify(body || {}),
      signature || "",
    );
  }

  @Post("department/admin")
  @Header("Cache-Control", "no-store")
  async adminDepartment(@StaffRequest() staffReq: any, @Body() body: Record<string, unknown>) {
    const dept = cleanText(body.department, 40);
    if (!["Administration", "Marketing", "Warehouse", "Trust", "ITSecurity"].includes(dept)) {
      throw new BadRequestException("Unsupported department.");
    }
    const action = cleanText(body.action, 40);
    if (dept === "Marketing" && action === "toggle_campaign") {
      const agent = await requireStaff(this.prisma, staffReq, "Marketing", false, "lead");
      const id = cleanText(body.id, 128);
      const approved = body.approved === true;
      if (!id) throw new BadRequestException("Campaign ID required.");
      const changed = await this.prisma.$executeRaw`
        WITH updated AS (
          UPDATE "StoreCampaign" c
          SET approved = ${approved}
          FROM "Product" p
          JOIN "BusinessAccount" b ON b.id = p."sellerId"
          JOIN "User" u ON u.id = b."userId"
          WHERE c.id = ${id}
            AND c.expires > now()
            AND c."productId" = p.id
            AND c.approved <> ${approved}
            AND (NOT ${approved} OR (p."isApproved" AND NOT p."isSuppressed" AND ${eligibleSeller()}))
          RETURNING c.id
        )
        INSERT INTO placee_staff_events(ip, actor, event, target)
        SELECT ${ipOf(staffReq)}, ${agent.email}, ${approved ? "Marketing campaign approved" : "Marketing campaign paused"}, id
        FROM updated
      `;
      if (!changed) throw new BadRequestException("Campaign unavailable or already in that state.");
      return getDepartmentWorkspaceData(this.prisma, dept);
    }
    if (dept === "Warehouse" && action === "pack_order") {
      const agent = await requireStaff(this.prisma, staffReq, "Warehouse", false, "lead");
      const orderId = cleanText(body.orderId, 100);
      if (!orderId) throw new BadRequestException("Order ID required.");
      await this.prisma.$transaction(async (tx) => {
        const [ord] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
          SELECT id, status::text AS status FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
        if (!ord || ord.status !== "NEW_ORDER") {
          throw new BadRequestException("Order is not awaiting packing.");
        }
        await tx.$executeRaw`UPDATE "Order" SET status = 'PACKED'::"OrderStatus" WHERE id = ${orderId}`;
        await upsertShipmentForOrder(tx, orderId, "PICKUP_SCHEDULED", "Packed by warehouse");
        await tx.$executeRaw`
          INSERT INTO placee_staff_events(ip, actor, event, target)
          VALUES(${ipOf(staffReq)}, ${agent.email}, 'Warehouse packed order', ${orderId})
        `;
      });
      return getDepartmentWorkspaceData(this.prisma, dept);
    }
    if (dept === "Warehouse" && action === "dispatch_order") {
      const agent = await requireStaff(this.prisma, staffReq, "Warehouse", false, "lead");
      const orderId = cleanText(body.orderId, 100);
      if (!orderId) throw new BadRequestException("Order ID required.");
      await this.prisma.$transaction(async (tx) => {
        const [ord] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
          SELECT id, status::text AS status FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
        if (!ord || ord.status !== "PACKED") {
          throw new BadRequestException("Order must be packed before dispatch.");
        }
        await tx.$executeRaw`UPDATE "Order" SET status = 'SHIPPED'::"OrderStatus" WHERE id = ${orderId}`;
        await upsertShipmentForOrder(tx, orderId, "IN_TRANSIT", "Dispatched from Warehouse");
        await tx.$executeRaw`
          INSERT INTO placee_staff_events(ip, actor, event, target)
          VALUES(${ipOf(staffReq)}, ${agent.email}, 'Warehouse dispatched order', ${orderId})
        `;
      });
      return getDepartmentWorkspaceData(this.prisma, dept);
    }
    if (dept === "Warehouse" && action === "receive_stock") {
      const agent = await requireStaff(this.prisma, staffReq, "Warehouse", false, "lead");
      const productId = cleanText(body.productId, 100);
      const qty = Number(body.qty);
      if (!productId || !Number.isInteger(qty) || qty < 1 || qty > 10000) {
        throw new BadRequestException("Enter a valid receiving quantity (1-10000).");
      }
      const updated = await this.prisma.$queryRaw<Array<{ id: string; stock: number }>>`
        UPDATE "Product" SET stock = stock + ${qty} WHERE id = ${productId} RETURNING id, stock
      `;
      if (!updated.length) throw new NotFoundException("Product not found.");
      await this.prisma.$executeRaw`
        INSERT INTO placee_staff_events(ip, actor, event, target)
        VALUES(${ipOf(staffReq)}, ${agent.email}, ${"Warehouse received stock +" + qty}, ${productId})
      `;
      return getDepartmentWorkspaceData(this.prisma, dept);
    }
    if (dept === "Trust" && (action === "suppress_listing" || action === "restore_listing")) {
      const agent = await requireStaff(this.prisma, staffReq, "Trust", false, "lead");
      const productId = cleanText(body.productId, 100);
      if (!productId) throw new BadRequestException("Product ID required.");
      const nextStatus = action === "suppress_listing" ? "SUPPRESSED" : "PENDING_REVIEW";
      const nextSuppressed = action === "suppress_listing";
      await this.prisma.$transaction(async (tx) => {
        const updated = await tx.$executeRaw`
          UPDATE "Product"
          SET "isSuppressed" = ${nextSuppressed},
              "isApproved" = CASE WHEN ${nextSuppressed} THEN false ELSE "isApproved" END
          WHERE id = ${productId}
        `;
        if (!updated) throw new NotFoundException("Product not found.");
        await tx.$executeRaw`
          UPDATE product_review
          SET status = ${nextStatus}, "reviewedBy" = ${agent.email}, "reviewedAt" = now(), "updatedAt" = now()
          WHERE "productId" = ${productId}
        `;
        await tx.$executeRaw`
          INSERT INTO placee_staff_events(ip, actor, event, target)
          VALUES(${ipOf(staffReq)}, ${agent.email}, ${action === "suppress_listing" ? "Trust suppressed listing" : "Trust restored listing to review"}, ${productId})
        `;
      });
      return getDepartmentWorkspaceData(this.prisma, dept);
    }
    if (dept === "ITSecurity" && action === "revoke_session") {
      const agent = await requireStaff(this.prisma, staffReq, "ITSecurity", false, "lead");
      const targetEmail = cleanText(body.email, 120).toLowerCase();
      if (!targetEmail || targetEmail === agent.email) {
        throw new BadRequestException("Cannot revoke own active session.");
      }
      const revoked = await this.prisma.$executeRaw`
        UPDATE placee_staff
        SET session_hash = null
        WHERE email = ${targetEmail}
          AND (${agent.role === "Super Admin"} OR role <> 'Super Admin')
      `;
      if (!revoked) throw new ForbiddenException("Session unavailable or Super Admin protected.");
      await this.prisma.$executeRaw`
        INSERT INTO placee_staff_events(ip, actor, event, target)
        VALUES(${ipOf(staffReq)}, ${agent.email}, 'ITSecurity revoked session', ${targetEmail})
      `;
      return getDepartmentWorkspaceData(this.prisma, dept);
    }
    await requireStaff(this.prisma, staffReq, dept, false, "read");
    return getDepartmentWorkspaceData(this.prisma, dept);
  }

  @Post("analytics/admin")
  @Header("Cache-Control", "no-store")
  async adminAnalytics(@StaffRequest() staffReq: any) {
    await requireStaff(this.prisma, staffReq, "Analytics", false, "read");
    return getOperationalAnalytics(this.prisma);
  }

  @Post("notifications/local")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async localNotifications(
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName || "catalog");
    if (body.action === "read") {
      return markNotificationRead(this.prisma, profile.email, cleanText(body.id, 100));
    }
    if (body.action === "read_all") {
      await this.prisma.$executeRaw`
        UPDATE user_notification SET "readAt" = now() WHERE recipient = ${profile.email} AND "readAt" IS NULL
      `;
      return { ok: true };
    }
    return listNotifications(this.prisma, profile.email);
  }

  @Post("b2c/cart/local")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async localCart(
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName);
    return handleShopperCart(this.prisma, profile.email, body);
  }

  @Post("b2c/wishlist/local")
  @UseGuards(LocalCheckoutGuard)
  @Header("Cache-Control", "no-store")
  async localWishlist(
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName);
    return handleShopperWishlist(this.prisma, profile.email, body);
  }

  @Post("logistics/admin")
  @Header("Cache-Control", "no-store")
  async adminLogistics(@StaffRequest() staffReq: any, @Body() body: Record<string, unknown>) {
    await requireStaff(this.prisma, staffReq, "Pickups", false, "read");
    const status = cleanText(body.status, 40);
    return this.prisma.$queryRaw`
      SELECT id, "orderId", provider, awb, carrier, status, events, "createdAt", "updatedAt"
      FROM shipment_tracking
      WHERE (${status === ""} OR status = ${status})
      ORDER BY "updatedAt" DESC
      LIMIT 100
    `;
  }

  @Post("payments/admin")
  @Header("Cache-Control", "no-store")
  async adminPayments(@StaffRequest() staffReq: any) {
    await requireStaff(this.prisma, staffReq, "Finance", false, "read");
    return this.prisma.$queryRaw`
      SELECT id, "orderId", provider, "intentId", "amountPaise", currency, status, "createdAt", "updatedAt"
      FROM payment_transaction
      ORDER BY "createdAt" DESC
      LIMIT 100
    `;
  }

  @Post("b2c/orders/admin")
  @Header("Cache-Control", "no-store")
  async adminOrders(@StaffRequest() staffReq: any, @Body() body: Record<string, unknown>) {
    const action = String(body.action || "list");
    const agent = await requireStaff(this.prisma, staffReq, "Orders", false, action === "list" ? "read" : "lead");
    if (action === "list") {
      const status = cleanText(body.status, 40);
      const q = cleanText(body.q, 100);
      const pattern = `%${q}%`;
      const b2cOrders = await this.prisma.$queryRaw`
        SELECT o.id, o.status::text AS status, o."createdAt",
          r.receipt->>'storefront' AS storefront,
          (r.receipt->>'total')::int AS "totalPaise",
          r.receipt->>'paymentMode' AS "paymentMode",
          r.receipt->'codCollection'->>'at' AS "collectedAt",
          u.name AS "buyerName"
        FROM "Order" o
        JOIN "User" u ON u.id = o."buyerId"
        LEFT JOIN "CheckoutReceipt" r ON r."orderId" = o.id
        WHERE (${status === ""} OR o.status::text = ${status})
          AND (${q === ""} OR o.id ILIKE ${pattern} OR u.name ILIKE ${pattern})
        ORDER BY o."createdAt" DESC
        LIMIT 50
      `;
      const b2bOrders = await this.prisma.$queryRaw`
        SELECT p.id, p.status, p."totalPaise", p.quantity, p."createdAt", r.title,
          b."companyName" AS "buyerName", s."companyName" AS "sellerName"
        FROM rfq_po p
        JOIN "RfqRequest" r ON r.id = p.request
        JOIN "BusinessAccount" b ON b.id = p.buyer
        JOIN "BusinessAccount" s ON s.id = p.seller
        WHERE (${status === ""} OR p.status = ${status})
          AND (${q === ""} OR p.id ILIKE ${pattern} OR r.title ILIKE ${pattern})
        ORDER BY p."createdAt" DESC
        LIMIT 50
      `.catch(() => []);
      return { b2cOrders, b2bOrders };
    }
    if (action === "cancel") {
      const orderId = cleanText(body.id, 100);
      const reason = cleanText(body.reason, 300) || "Cancelled by Orders Admin";
      if (!orderId) throw new BadRequestException("Order ID is required.");
      await this.prisma.$transaction(async (tx) => {
        const [ord] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
          SELECT id, status::text AS status FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
        if (!ord) throw new NotFoundException("Order not found.");
        if (!canTransitionOrder(ord.status as never, "CANCELLED")) {
          throw new BadRequestException("Order cannot be cancelled after shipping.");
        }
        await tx.$executeRaw`
          UPDATE "Product" p SET stock = p.stock + i.qty
          FROM "OrderItem" i WHERE i."orderId" = ${orderId} AND p.id = i."productId"
        `;
        await tx.$executeRaw`UPDATE "Order" SET status = 'CANCELLED'::"OrderStatus" WHERE id = ${orderId}`;
        await tx.$executeRaw`
          INSERT INTO placee_staff_events(ip, actor, event, target)
          VALUES(${ipOf(staffReq)}, ${agent.email}, 'Order cancelled', ${orderId + " " + reason})
        `;
      });
      return { ok: true, id: orderId, status: "CANCELLED" };
    }
    throw new BadRequestException("Unsupported Orders action.");
  }

  @Post("b2c/fulfillment/local")
  @UseGuards(LocalCheckoutGuard)
  async fulfillment(@StaffRequest() staffReq:any, @Body() body: Record<string, unknown>, @Headers("origin") origin: string) {
    if(typeof body.action !== "string") throw new BadRequestException();
    const storefront = origin === "http://localhost:3003" ? "Retail" : "Business B2C";
    const agent = ["pickup","collect","deliver","schedule"].includes(body.action)
      ? await requireStaff(this.prisma, staffReq, "Pickups", false, ["deliver","schedule"].includes(body.action) ? "lead" : "read")
      : null;
    const profile = await resolveShopperOrLocal(
      this.prisma,
      agent ? undefined : staffReq?.headers?.cookie,
      String(body.profile ?? (body.action === "track" ? "vinoth" : "catalog")),
    );
    if (body.action === "invoice") {
      const id = cleanText(body.id, 100);
      const [record] = await this.prisma.$queryRaw<Array<{
        createdAt: Date; status: string;
        receipt: { total: number; gst: number; paymentMode: string; codCollection?: { at: string };
          items: Array<{ title: string; quantity: number; price: number }> };
      }>>`
        SELECT o."createdAt",o.status,r.receipt FROM "CheckoutReceipt" r
        JOIN "Order" o ON o.id=r."orderId" JOIN "User" u ON u.id=o."buyerId"
        WHERE o.id=${id} AND u.email=${profile.email} AND u."isActive"
          AND r.receipt->>'storefront'=${storefront}
          AND o.status::text IN ('PACKED','SHIPPED','DELIVERED')`;
      if (!record) throw new NotFoundException("Invoice unavailable.");
      const { total, gst, paymentMode, codCollection, items } = record.receipt;
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(gst) || !Array.isArray(items) ||
          !items.length || items.some(item => !Number.isSafeInteger(item.price) || !Number.isSafeInteger(item.quantity))) {
        throw new BadRequestException("Order pricing is incomplete.");
      }
      const money = (amount: number) => "INR " + (amount / 100).toFixed(2);
      const payment = paymentMode === "DEMO_COD"
        ? (codCollection ? "Sandbox COD collected at " + codCollection.at : "Sandbox COD collection not recorded")
        : paymentMode;
      return { text: [
        "1PLACEE | Sandbox invoice | Not a tax invoice", "Order " + id,
        "Ordered " + record.createdAt.toISOString(), "Order status " + record.status, "",
        ...items.map(item => item.title + " | " + item.quantity + " x " + money(item.price) + " = " + money(item.quantity * item.price)),
        "", "GST included " + money(gst), "Total " + money(total), payment,
      ].join("\n") };
    }
    if (body.action === "return" || body.action === "replacement") {
      const reason = cleanText(body.reason, 300);
      if (!reason) throw new BadRequestException("Enter a reason.");
      const request = JSON.stringify({ type: body.action, reason, status: "Requested", createdAt: new Date() });
      const changed = await this.prisma.$executeRaw`
        UPDATE "CheckoutReceipt" r SET receipt = jsonb_set(r.receipt, '{afterSales}', ${request}::jsonb)
        FROM "Order" o JOIN "User" u ON u.id=o."buyerId"
        WHERE r."orderId"=o.id AND o.id=${cleanText(body.id,100)} AND o.status='DELIVERED'
          AND u.email=${profile.email} AND u."isActive" AND NOT (r.receipt ? 'afterSales')
          AND r.receipt->>'storefront'=${storefront}`;
      if (!changed) throw new BadRequestException("Request unavailable or already submitted.");
    }
    if (body.action === "cancel") {
      const orderId = cleanText(body.id, 100);
      const reason = cleanText(body.reason, 300) || "Cancelled by buyer";
      if (!orderId) throw new BadRequestException("Order ID is required.");
      await this.prisma.$transaction(async (tx) => {
        const [ord] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
          SELECT o.id, o.status::text AS status
          FROM "Order" o JOIN "User" u ON u.id = o."buyerId"
          JOIN "CheckoutReceipt" r ON r."orderId"=o.id
          WHERE o.id = ${orderId} AND u.email = ${profile.email} AND u."isActive"
            AND r.receipt->>'storefront'=${storefront}
          FOR UPDATE OF o
        `;
        if (!ord) throw new NotFoundException("Order not found.");
        if (!canTransitionOrder(ord.status as never, "CANCELLED")) {
          throw new BadRequestException("Order cannot be cancelled after shipping.");
        }
        await tx.$executeRaw`
          UPDATE "Product" p SET stock = p.stock + i.qty
          FROM "OrderItem" i
          WHERE i."orderId" = ${orderId} AND p.id = i."productId"
        `;
        await tx.$executeRaw`UPDATE "Order" SET status = 'CANCELLED'::"OrderStatus" WHERE id = ${orderId}`;
        await tx.$executeRaw`
          UPDATE "CheckoutReceipt"
          SET receipt = jsonb_set(receipt, '{cancelledReason}', ${JSON.stringify(reason)}::jsonb)
          WHERE "orderId" = ${orderId}
        `;
      });
      await pushNotification(this.prisma, {
        recipient: profile.email,
        channel: "ORDER",
        title: "Order cancelled",
        body: `Order ${orderId} was cancelled and stock restored.`,
        href: "/orders",
      }).catch(() => {});
    }
    if (["history","return","replacement","cancel"].includes(String(body.action))) {
      return this.prisma.$queryRaw`
        SELECT o.id AS "orderId", o.status, o."createdAt", r.receipt->'items' AS items,
          r.receipt->'total' AS total, r.receipt->'gst' AS gst, r.receipt->'estimatedDays' AS "estimatedDays",
          r.receipt->>'paymentMode' AS "paymentMode", r.receipt->'afterSales' AS "afterSales",
          s.awb, s.carrier, s.events AS "shipmentEvents", r.receipt->>'deliveryDate' AS "deliveryDate",
          r.receipt->'codCollection'->>'at' AS "collectedAt", s.status AS "shipmentStatus"
        FROM "CheckoutReceipt" r JOIN "Order" o ON o.id=r."orderId" JOIN "User" u ON u.id=o."buyerId"
        LEFT JOIN shipment_tracking s ON s."orderId" = o.id
        WHERE u.email=${profile.email} AND u."isActive" AND r.receipt->>'storefront'=${storefront}
        ORDER BY o."createdAt" DESC`;
    }
    if (body.action === "track") {
      const [order] = await this.prisma.$queryRaw<Array<{orderId:string;status:string}>>`
        SELECT o.id AS "orderId",o.status,o."createdAt",r.receipt->'items' AS items,r.receipt->'total' AS total,
          r.receipt->'estimatedDays' AS "estimatedDays", r.receipt->'gst' AS gst,
          r.receipt->>'paymentMode' AS "paymentMode", s.awb, s.carrier, s.events AS "shipmentEvents", r.receipt->>'deliveryDate' AS "deliveryDate",
          r.receipt->'codCollection'->>'at' AS "collectedAt"
        FROM "CheckoutReceipt" r JOIN "Order" o ON o.id=r."orderId"
        LEFT JOIN shipment_tracking s ON s."orderId"=o.id
        JOIN "User" u ON u.id=o."buyerId" WHERE r.id=${cleanText(body.key,36)} AND u."isActive" AND u.email IN (${profile.email}, 'checkout-demo@1placee.invalid')
          AND r.receipt->>'storefront'=${storefront}`;
      if (!order) throw new NotFoundException("Order unavailable.");
      return order;
    }
    if (origin !== "http://localhost:3000") throw new ForbiddenException();
    if (body.action === "summary") {
      const [counts] = await this.prisma.$queryRaw<Array<{packing:number;ready:number}>>`
        SELECT count(*) FILTER (WHERE o.status='NEW_ORDER')::int AS packing,
               count(*) FILTER (WHERE o.status='PACKED')::int AS ready
        FROM "CheckoutReceipt" r JOIN "Order" o ON o.id=r."orderId" WHERE EXISTS (SELECT 1 FROM "OrderItem" i JOIN "Product" p ON p.id=i."productId" JOIN "BusinessAccount" b ON b.id=p."sellerId" WHERE i."orderId"=o.id AND b.gstin=${profile.gstin})`;
      return counts;
    }
    if (!["seller","pickup","pack","collect","deliver","schedule"].includes(String(body.action))) throw new BadRequestException();
    const id = cleanText(body.id,100);
    const transition = ({ pack: ["NEW_ORDER", "PACKED"], collect: ["PACKED", "SHIPPED"], deliver: ["SHIPPED", "DELIVERED"] } as const)[body.action as "pack" | "collect" | "deliver"];
    const date = body.deliveryDate;
    if (date !== undefined || body.action === "schedule") {
      const today = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
      if (!["collect","schedule"].includes(body.action) || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)
        || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date || date < today)
        throw new BadRequestException("Choose a valid delivery date from today onwards.");
    }
    if (body.action === "schedule" && agent) {
      await this.prisma.$transaction(async tx => {
        const [buyer] = await tx.$queryRaw<Array<{email:string}>>`
          SELECT u.email FROM "Order" o JOIN "User" u ON u.id=o."buyerId"
          WHERE o.id=${id} AND o.status='SHIPPED' FOR UPDATE OF o`;
        if (!buyer) throw new ConflictException("Only in-transit orders can be scheduled.");
        const changed = await tx.$executeRaw`
          UPDATE "CheckoutReceipt" SET receipt=jsonb_set(receipt,'{deliveryDate}',to_jsonb(${date}::text))
          WHERE "orderId"=${id} AND receipt->>'deliveryDate' IS DISTINCT FROM ${date}::text`;
        if (changed) {
          await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target)
            VALUES(${ipOf(staffReq)},${agent.email},${"Delivery estimate " + date},${id})`;
          await pushNotification(tx, {recipient: buyer.email, channel:"ORDER", title:"Delivery estimate updated",
            body: "Order " + id + " is expected on " + date, href:"/orders"});
        }
      });
    }
    if (transition) {
      const [from, to] = transition;
      if (!canTransitionOrder(from, to)) throw new BadRequestException("Invalid order transition.");
      await this.prisma.$transaction(async tx => {
        const count = await tx.$executeRaw`
          UPDATE "Order" o SET status=${to}::"OrderStatus"
          WHERE o.id=${id} AND o.status=${from}::"OrderStatus"
            AND (${body.action !== "pack"} OR NOT EXISTS (SELECT 1 FROM "OrderItem" i JOIN "Product" p ON p.id=i."productId" JOIN "BusinessAccount" b ON b.id=p."sellerId" WHERE i."orderId"=o.id AND b.gstin<>${profile.gstin}))
            AND EXISTS(SELECT 1 FROM "CheckoutReceipt" r WHERE r."orderId"=o.id)`;
        if (!count) throw new BadRequestException("Order status changed. Refresh the queue.");
        if (to === "SHIPPED" && date) {
          await tx.$executeRaw`UPDATE "CheckoutReceipt" SET receipt=jsonb_set(receipt,'{deliveryDate}',to_jsonb(${date}::text))
            WHERE "orderId"=${id}`;
        }
        if (to === "DELIVERED") {
          const [record] = await tx.$queryRaw<Array<{receipt: {paymentMode?:string; total:number; codCollection?:unknown}}>>`
            SELECT receipt FROM "CheckoutReceipt" WHERE "orderId"=${id} FOR UPDATE`;
          if (record.receipt.paymentMode === "DEMO_COD") {
            const { total, codCollection } = record.receipt;
            if (codCollection || !Number.isSafeInteger(total) || total <= 0 || body.collectedPaise !== total)
              throw new BadRequestException("Confirm the exact sandbox COD amount before delivery.");
            const collection = { at: new Date().toISOString(), amountPaise: total, by: agent!.email };
            await tx.$executeRaw`UPDATE "CheckoutReceipt" SET receipt=jsonb_set(receipt,'{codCollection}',${JSON.stringify(collection)}::jsonb)
              WHERE "orderId"=${id}`;
          } else if (body.collectedPaise !== undefined) {
            throw new BadRequestException("This order has no COD balance.");
          }
        }
        if (agent) await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${from+" to "+to},${id})`;
        const stage = to === "PACKED" ? "PICKUP_SCHEDULED" : to === "SHIPPED" ? "IN_TRANSIT" : "DELIVERED";
        const note = to === "PACKED" ? "Ready for pickup" : to === "SHIPPED" ? "Picked up by courier" : "Delivered to buyer";
        const shipment = await upsertShipmentForOrder(tx, id, stage, note);
        const [buyer] = await tx.$queryRaw<Array<{email:string}>>`
          SELECT u.email FROM "Order" o JOIN "User" u ON u.id=o."buyerId" WHERE o.id=${id}`;
        if (buyer) await pushNotification(tx, {
          recipient: buyer.email, channel: "ORDER", title: note,
          body: "Order " + id + " | " + shipment.carrier + " | AWB " + shipment.awb, href: "/orders",
        });
      });
    }
    return this.prisma.$queryRaw`
      SELECT o.id, o.status, o."createdAt", p.title, i.qty, p.id AS "productId", r.receipt->>'storefront' AS storefront,
        p."listingDetails"->>'sku' AS sku, s.awb, s.carrier, s.events AS "shipmentEvents", r.receipt->>'deliveryDate' AS "deliveryDate",
          r.receipt->'codCollection'->>'at' AS "collectedAt",
        r.receipt->>'paymentMode' AS "paymentMode",
        CASE WHEN ${!!agent} THEN r.receipt->'total' END AS total
      FROM "CheckoutReceipt" r JOIN "Order" o ON o.id=r."orderId"
      JOIN "OrderItem" i ON i."orderId"=o.id JOIN "Product" p ON p.id=i."productId"
      JOIN "BusinessAccount" b ON b.id=p."sellerId"
      LEFT JOIN shipment_tracking s ON s."orderId" = o.id
      WHERE (${!["seller","pack"].includes(String(body.action))} OR b.gstin=${profile.gstin}) AND o.status::text = ANY(${["pickup","collect","deliver","schedule"].includes(String(body.action)) ? ["PACKED","SHIPPED","DELIVERED"] : ["NEW_ORDER","PACKED","SHIPPED","DELIVERED"]}::text[])
      ORDER BY o."createdAt" DESC, o.id, i.id`;
  }

  @Post("b2c/local/manage")
  @UseGuards(LocalCatalogPublishGuard)
  async manage(@StaffRequest() staffReq:any, @Body() body: Record<string, unknown>) {
    const agent=await requireStaff(this.prisma,staffReq,"Catalog",false,["list","read"].includes(String(body.action))?"read":["create","disable"].includes(String(body.action))?"manage":"lead");
    const scope = { channel: { in: ["B2C", "B2B", "BOTH"] as ("B2C" | "B2B" | "BOTH")[] } };
    if (body.action === "list") {
      return this.prisma.$queryRaw`
        SELECT p.id, p.title, p."isApproved", p."isSuppressed",
          COALESCE(r.status, CASE WHEN p."isSuppressed" THEN 'SUPPRESSED' WHEN p."isApproved" THEN 'APPROVED' ELSE 'PENDING_REVIEW' END) AS status,
          COALESCE(r.revision, 1) AS revision,
          COALESCE(r.reasons, '[]'::jsonb) AS reasons
        FROM "Product" p
        JOIN "BusinessAccount" b ON b.id = p."sellerId"
        LEFT JOIN product_review r ON r."productId" = p.id
        ORDER BY p."createdAt" DESC
        LIMIT 100
      `;
    }
    const id = cleanText(body.id, 100);
    const product = await this.prisma.product.findFirst({ where: { ...scope, id }, select: { id: true } });
    if (!product || !id) throw new NotFoundException();
    const target = cleanText(body.target, 100);
    await this.prisma.$transaction(async tx=>{
    switch (body.action) {
      case "show":
      case "hide":
        await tx.$executeRaw`UPDATE "PurchaseReview" r SET hidden=${body.action === "hide"}
          FROM "OrderItem" i WHERE i.id=r."itemId" AND i."productId"=${id} AND i.id=${target}`;
        break;
      case "approve": {
        if (body.revision === undefined || !Number.isInteger(Number(body.revision))) {
          throw new BadRequestException("Revision number is required.");
        }
        const revRows = await tx.$queryRaw<Array<{ revision: number; snapshot: Record<string, unknown> }>>`
          SELECT revision, snapshot FROM product_review WHERE "productId" = ${id} FOR UPDATE`;
        const rev = revRows[0];
        if (rev && Number(body.revision) !== rev.revision) {
          throw new ConflictException("Stale revision: product was updated since you opened it.");
        }
        const snap = rev?.snapshot as Record<string, unknown> | undefined;
        await tx.product.update({
          where: { id },
          select: { id: true },
          data: {
            isApproved: true,
            isSuppressed: false,
            ...(snap?.title ? { title: String(snap.title) } : {}),
            ...(snap?.category ? { category: String(snap.category) } : {}),
            ...(snap?.channel ? { channel: String(snap.channel) as never } : {}),
            ...(typeof snap?.stock === "number" ? { stock: snap.stock } : {}),
            ...(typeof snap?.b2cPrice === "number" ? { b2cPrice: snap.b2cPrice } : {}),
            ...(snap?.listingDetails ? { listingDetails: snap.listingDetails as never } : {}),
          },
        });
        await tx.$executeRaw`
          UPDATE product_review
          SET status = 'APPROVED', reasons = '[]'::jsonb, "reviewedBy" = ${agent.email}, "reviewedAt" = now(), "updatedAt" = now()
          WHERE "productId" = ${id}`;
        break;
      }
      case "request_changes":
      case "reject": {
        if (body.revision === undefined || !Number.isInteger(Number(body.revision))) {
          throw new BadRequestException("Revision number is required.");
        }
        const revRows = await tx.$queryRaw<Array<{ revision: number }>>`
          SELECT revision FROM product_review WHERE "productId" = ${id} FOR UPDATE`;
        const rev = revRows[0];
        if (rev && Number(body.revision) !== rev.revision) {
          throw new ConflictException("Stale revision: product was updated since you opened it.");
        }
        const rawReasons = Array.isArray(body.reasons)
          ? body.reasons
          : cleanText(body.reason, 500)
            ? [{ field: "general", code: "REVIEWER_NOTE", message: cleanText(body.reason, 500) }]
            : [];
        if (!rawReasons.length) throw new BadRequestException("Provide at least one reason.");
        const nextStatus = body.action === "reject" ? "REJECTED" : "CHANGES_REQUESTED";
        await tx.$executeRaw`
          UPDATE product_review
          SET status = ${nextStatus}, reasons = ${JSON.stringify(rawReasons)}::jsonb, "reviewedBy" = ${agent.email}, "reviewedAt" = now(), "updatedAt" = now()
          WHERE "productId" = ${id}`;
        if (body.action === "reject") {
          await tx.product.update({ where: { id }, select: { id: true }, data: { isApproved: false } });
        }
        break;
      }
      case "suppress":
        await tx.product.update({ where: { id }, select: {id:true},
          data: { isApproved: false, isSuppressed: true } });
        await tx.$executeRaw`
          UPDATE product_review
          SET status = 'SUPPRESSED', "reviewedBy" = ${agent.email}, "reviewedAt" = now(), "updatedAt" = now()
          WHERE "productId" = ${id}`;
        break;
      case "disable":
        await tx.$executeRaw`UPDATE "StoreCampaign" SET approved=false WHERE id=${target} AND "productId"=${id}`;
        break;
      case "create": {
        const kind = cleanText(body.kind, 12);
        const label = cleanText(body.label, 100);
        const terms = cleanText(body.terms, 500);
        const expires = new Date(cleanText(body.end, 40));
        const range = terms.match(/^(\d{1,2})-(\d{1,2})$/);
        if (!["ad","bank","delivery"].includes(kind) || !label || !terms || !(expires.getTime()>Date.now()) ||
            (kind === "delivery" && (!/^[1-9]\d{5}$/.test(label) || !range || +range[1]>+range[2]))) {
          throw new BadRequestException("Check fields, delivery range and expiry.");
        }
        await tx.$executeRaw`INSERT INTO "StoreCampaign" (id,"productId",kind,label,terms,expires,approved)
          VALUES (${randomUUID()},${id},${kind},${label},${terms},${expires},true)`;
        break;
      }
      case "read": break;
      default: throw new BadRequestException();
    }
if(body.action!=="read")await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"Catalog "+body.action},${id+" "+target})`
});
    if (["approve", "request_changes", "reject", "suppress"].includes(String(body.action))) {
      const [owner] = await this.prisma.$queryRaw<Array<{ email: string; title: string }>>`
        SELECT u.email, p.title FROM "Product" p JOIN "BusinessAccount" b ON b.id = p."sellerId" JOIN "User" u ON u.id = b."userId" WHERE p.id = ${id}`;
      if (owner?.email) {
        await pushNotification(this.prisma, {
          recipient: owner.email,
          channel: "CATALOG",
          title: `Listing ${String(body.action).replace("_", " ")}`,
          body: `${owner.title} status updated by Catalog review.`,
          href: "/sell",
        }).catch(() => {});
      }
    }
    const campaigns = await this.prisma.$queryRaw`SELECT id,kind,label,terms,expires FROM "StoreCampaign"
      WHERE "productId"=${id} AND approved AND expires>now() ORDER BY expires`;
    const reviews = await this.prisma.$queryRaw`SELECT i.id,r.comment,r.stars,r.service,r.hidden FROM "PurchaseReview" r
      JOIN "OrderItem" i ON i.id=r."itemId" WHERE i."productId"=${id} AND submitted IS NOT NULL ORDER BY submitted DESC`;
    const [review] = await this.prisma.$queryRaw<Array<{ status: string; revision: number; reasons: unknown; snapshot: unknown; scanMeta: unknown; reviewedBy: string | null; reviewedAt: Date | null }>>`
      SELECT status, revision, reasons, snapshot, "scanMeta", "reviewedBy", "reviewedAt" FROM product_review WHERE "productId" = ${id}`;
    return { campaigns, reviews, review: review || null };
  }

  @Post("seller/campaign/request")
  @Header("Cache-Control", "no-store")
  async requestSellerCampaign(
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName || "catalog");
    const productId = cleanText(body.productId, 120);
    const label = cleanText(body.label, 80) || "Featured Promotion";
    const terms = cleanText(body.terms, 240) || "Subject to Admin approval";
    if (!productId) throw new BadRequestException("productId is required.");

    return this.prisma.$transaction(async (tx) => {
      const [prod] = await tx.$queryRaw<Array<{ id: string; sellerId: string; isApproved: boolean; isSuppressed: boolean }>>`
        SELECT p.id, p."sellerId", p."isApproved", p."isSuppressed"
        FROM "Product" p
        JOIN "BusinessAccount" b ON b.id = p."sellerId"
        JOIN "User" u ON u.id = b."userId"
        WHERE p.id = ${productId} AND u.email = ${profile.email}
        FOR UPDATE OF p
      `;
      if (!prod) throw new NotFoundException("Product not found for this seller.");
      if (!prod.isApproved || prod.isSuppressed) {
        throw new ForbiddenException("Only approved, unsuppressed products can request sponsored placement.");
      }

      const [term] = await tx.$queryRaw<
        Array<{ starts: Date; promoCredits: number | null; promoHours: number | null }>
      >`
        SELECT starts, "promoCredits", "promoHours" FROM subscription_term
        WHERE account = ${prod.sellerId} AND cancelled IS NULL AND starts <= now() AND ends > now()
        ORDER BY id DESC LIMIT 1
      `;
      if (!term || term.promoCredits === null || term.promoCredits === 0) {
        throw new ForbiddenException("Your current plan does not include promotion credits.");
      }
      if (term.promoCredits > 0) {
        const cycleMs = 30 * 24 * 3600 * 1000;
        const baseMs = new Date(term.starts).getTime();
        const cycleIdx = Math.max(0, Math.floor((Date.now() - baseMs) / cycleMs));
        const cycleStart = new Date(baseMs + cycleIdx * cycleMs);
        const [used] = await tx.$queryRaw<Array<{ c: number }>>`
          SELECT count(*)::int AS c FROM "StoreCampaign" c
          JOIN "Product" p ON p.id = c."productId"
          WHERE p."sellerId" = ${prod.sellerId} AND c.kind = 'ad' AND c.expires >= ${cycleStart}
        `;
        if ((used?.c ?? 0) >= term.promoCredits) {
          throw new ForbiddenException(`Monthly promotion credit limit (${term.promoCredits}) reached.`);
        }
      }
      const hours = Math.max(1, Math.min(720, term.promoHours ?? 24));
      const id = randomUUID();
      await tx.$executeRaw`
        INSERT INTO "StoreCampaign"(id, "productId", kind, label, terms, approved, expires)
        VALUES (${id}, ${prod.id}, 'ad', ${label}, ${terms}, false, now() + (${hours} * interval '1 hour'))
      `;
      return { id, productId: prod.id, approved: false, durationHours: hours };
    });
  }

  @Post("ads/event")
  @Header("Cache-Control", "no-store")
  async trackAdEvent(@Body() body: Record<string, unknown>) {
    const campaignId = cleanText(body.campaignId, 120);
    const event = body.event === "CLICK" ? "CLICK" : body.event === "IMPRESSION" ? "IMPRESSION" : "";
    const channel = ["B2C", "B2B", "BOTH"].includes(String(body.channel)) ? String(body.channel) : "B2C";
    const dedupKey = event === "IMPRESSION" ? cleanText(body.dedupKey, 160) || null : null;
    if (!campaignId || !event) throw new BadRequestException("Provide campaignId and event (IMPRESSION or CLICK).");
    if (campaignId.startsWith("preview-")) throw new BadRequestException("Preview campaigns cannot record analytics.");
    const [camp] = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "StoreCampaign" WHERE id = ${campaignId} AND kind = 'ad' AND approved AND expires > now() LIMIT 1
    `;
    if (!camp) throw new NotFoundException("Active sponsored campaign not found.");
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO ad_event (id, "campaignId", event, channel, "dedupKey")
      VALUES (${randomUUID()}, ${campaignId}, ${event}, ${channel}, ${dedupKey})
      ON CONFLICT DO NOTHING
    `;
    return { ok: true, campaignId, event, recorded: inserted > 0, deduplicated: event === "IMPRESSION" && inserted === 0 };
  }

  @Get("cms/section/:id/media")
  async getCmsSectionMedia(
    @Param("id") id: string,
    @Query("variant") variantRaw = "desktop",
    @StaffResponse({ passthrough: true }) res: any,
  ) {
    const sectionId = cleanText(id, 100);
    const variant = variantRaw === "mobile" ? "mobile" : "desktop";
    const [row] = await this.prisma.$queryRaw<Array<{ mimeType: string; data: Buffer }>>`
      SELECT m."mimeType", m.data
      FROM homepage_section_media m
      JOIN homepage_section s ON s.id = m."sectionId"
      WHERE m."sectionId" = ${sectionId} AND m.variant = ${variant}
      LIMIT 1
    `;
    if (!row) throw new NotFoundException("Hero media not found.");
    res.setHeader("Content-Type", row.mimeType);
    res.setHeader("Cache-Control", "public, max-age=300");
    return new StreamableFile(Buffer.from(row.data));
  }

  @Post("cms/section/media")
  async uploadCmsSectionMedia(@StaffRequest() staffReq: any, @Body() body: Record<string, unknown>) {
    const agent = await this.requireAnyDept(staffReq, ["Content", "Catalog", "Marketing"], "manage");
    const sectionId = cleanText(body.sectionId, 100);
    const variant = body.variant === "mobile" ? "mobile" : "desktop";
    const dataUrl = String(body.dataUrl || "");
    if (!sectionId) throw new BadRequestException("sectionId is required.");
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match) throw new BadRequestException("Upload a valid PNG, JPEG, or WebP image.");
    const mimeType = match[1];
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > 4 * 1024 * 1024) {
      throw new BadRequestException("Image must be between 1 byte and 4 MB.");
    }
    const [sec] = await this.prisma.$queryRaw<Array<{ id: string; config: Record<string, unknown> }>>`
      SELECT id, config FROM homepage_section WHERE id = ${sectionId} LIMIT 1
    `;
    if (!sec) throw new NotFoundException("Homepage section not found.");
    await this.prisma.$executeRaw`
      INSERT INTO homepage_section_media (id, "sectionId", variant, "mimeType", data, "updatedBy", "updatedAt")
      VALUES (${randomUUID()}, ${sectionId}, ${variant}, ${mimeType}, ${buffer}, ${agent.email}, now())
      ON CONFLICT ("sectionId", variant) DO UPDATE SET
        "mimeType" = EXCLUDED."mimeType",
        data = EXCLUDED.data,
        "updatedBy" = EXCLUDED."updatedBy",
        "updatedAt" = now()
    `;
    const version = Date.now();
    const mediaUrl = `/api/v1/catalog/cms/section/${encodeURIComponent(sectionId)}/media?variant=${variant}&v=${version}`;
    const nextConfig = {
      ...(typeof sec.config === "object" && sec.config !== null ? sec.config : {}),
      ...(variant === "mobile" ? { mobileImageUrl: mediaUrl } : { imageUrl: mediaUrl }),
    };
    await this.prisma.$executeRaw`
      UPDATE homepage_section SET config = ${JSON.stringify(nextConfig)}::jsonb, "updatedBy" = ${agent.email}, "updatedAt" = now()
      WHERE id = ${sectionId}
    `;
    await this.prisma.$executeRaw`
      INSERT INTO placee_staff_events(ip,actor,event,target)
      VALUES(${ipOf(staffReq)},${agent.email},${"CMS hero media upload"},${`${sectionId}:${variant}`})
    `;
    return { ok: true, sectionId, variant, url: mediaUrl };
  }

  @Get("cms")
  @Header("Cache-Control", "no-store")
  async getCms(@Query("channel") channel = "B2C") {
    const ch = ["ALL", "B2C", "B2B"].includes(channel) ? channel : "B2C";
    const allowedChannels = ch === "B2B" ? ["B2B", "BOTH"] : ch === "B2C" ? ["B2C", "BOTH"] : ["B2C", "B2B", "BOTH"];
    const categories = await this.prisma.$queryRaw`
      SELECT id, name, slug, "parentId", channel, "sortOrder", "attributeSchema"
      FROM catalog_category
      WHERE "isActive" = true AND (channel = ${ch} OR channel = 'BOTH' OR ${ch} = 'ALL')
      ORDER BY "sortOrder" ASC, name ASC
    `;
    const activeSections = await this.prisma.$queryRaw<Array<{
      id: string;
      slot: string;
      title: string;
      subtitle: string;
      channel: string;
      isSponsored: boolean;
      sortOrder: number;
      config: Record<string, unknown>;
      startsAt: Date | null;
      endsAt: Date | null;
    }>>`
      SELECT id, slot, title, subtitle, channel, "isSponsored", "sortOrder", config, "startsAt", "endsAt"
      FROM homepage_section
      WHERE "isActive" = true
        AND (channel = ${ch} OR channel = 'ALL')
        AND ("startsAt" IS NULL OR "startsAt" <= now())
        AND ("endsAt" IS NULL OR "endsAt" > now())
      ORDER BY "sortOrder" ASC, "updatedAt" DESC
    `;
    const sections = activeSections.filter(s => s.slot !== "retail-card-order");
    const configured = activeSections.find(s => s.slot === "retail-card-order")?.config?.productIds;
    const pinned: string[] = ch === "B2C" && Array.isArray(configured) ? configured.slice(0, 4) : [];
    const sponsoredAds = await this.prisma.$queryRaw<Array<{
      campaignId: string;
      label: string;
      terms: string;
      expires: Date;
      productId: string;
      title: string;
      category: string;
      channel: string;
      brand: string | null;
      family: string | null;
      stock: number;
      inclusivePaise: number | null;
      mrpPaise: number | null;
      rating: number | null;
      reviewCount: number;
      sponsored: boolean;
    }>>`
      SELECT c.id AS "campaignId", c.label, c.terms, c.expires,
        p.id AS "productId", p.title, p.category, p.channel::text AS channel,
        p."listingDetails"->>'brand' AS brand,
        p."listingDetails"->>'family' AS family,
        p.stock,
        (p."listingDetails"->>'inclusivePaise')::int AS "inclusivePaise",
        CASE WHEN (p."listingDetails"->>'mrp') ~ '^[0-9]+(\\.[0-9]+)?$'
          THEN ROUND((p."listingDetails"->>'mrp')::numeric * 100)::int ELSE NULL END AS "mrpPaise",
        (
          SELECT ROUND(AVG(r.stars)::numeric, 1)::float8
          FROM "PurchaseReview" r
          JOIN "OrderItem" i ON i.id = r."itemId"
          WHERE i."productId" = p.id AND NOT r.hidden AND r.stars IS NOT NULL
        ) AS rating,
        (
          SELECT COUNT(r.stars)::int
          FROM "PurchaseReview" r
          JOIN "OrderItem" i ON i.id = r."itemId"
          WHERE i."productId" = p.id AND NOT r.hidden AND r.stars IS NOT NULL
        ) AS "reviewCount",
        true AS sponsored
      FROM "StoreCampaign" c
      JOIN "Product" p ON p.id = c."productId"
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE c.kind = 'ad' AND c.approved AND c.expires > now()
        AND p.stock > 0
        AND p.channel::text = ANY(${allowedChannels}::text[])
        AND p."isApproved" AND NOT p."isSuppressed"
        AND ${eligibleSeller()}
      ORDER BY c.expires ASC
      LIMIT 12
    `;
    const offers = await this.prisma.$queryRaw`
      SELECT c.id AS "campaignId", c.label, c.terms, c.expires,
        p.id AS "productId", p.title, p.category, p.channel::text AS channel
      FROM "StoreCampaign" c
      JOIN "Product" p ON p.id = c."productId"
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE c.kind = 'bank' AND c.approved AND c.expires > now()
        AND p.channel::text = ANY(${allowedChannels}::text[])
        AND p."isApproved" AND NOT p."isSuppressed"
        AND ${eligibleSeller()}
      ORDER BY c.expires ASC
      LIMIT 8
    `;
    const rankedProducts = await this.prisma.$queryRaw<Array<{
      createdAt: Date;
      id: string;
      title: string;
      category: string;
      brand: string | null;
      family: string | null;
      stock: number;
      inclusivePaise: number | null;
      mrpPaise: number | null;
      rating: number | null;
      reviewCount: number;
      variantCount: number;
      channel: string;
    }>>`
      SELECT p.id, p.title, p.category, p."createdAt",
        p."listingDetails"->>'brand' AS brand,
        p."listingDetails"->>'family' AS family,
        p.stock,
        (p."listingDetails"->>'inclusivePaise')::int AS "inclusivePaise",
        CASE WHEN (p."listingDetails"->>'mrp') ~ '^[0-9]+(\\.[0-9]+)?$'
          THEN ROUND((p."listingDetails"->>'mrp')::numeric * 100)::int ELSE NULL END AS "mrpPaise",
        (
          SELECT ROUND(AVG(r.stars)::numeric, 1)::float8
          FROM "PurchaseReview" r
          JOIN "OrderItem" i ON i.id = r."itemId"
          WHERE i."productId" = p.id AND NOT r.hidden AND r.stars IS NOT NULL
        ) AS rating,
        (
          SELECT COUNT(r.stars)::int
          FROM "PurchaseReview" r
          JOIN "OrderItem" i ON i.id = r."itemId"
          WHERE i."productId" = p.id AND NOT r.hidden AND r.stars IS NOT NULL
        ) AS "reviewCount",
        CASE WHEN COALESCE(TRIM(p."listingDetails"->>'family'), '') <> '' THEN (
          SELECT COUNT(*)::int FROM "Product" pv
          WHERE pv."sellerId" = p."sellerId"
            AND lower(TRIM(pv."listingDetails"->>'family')) = lower(TRIM(p."listingDetails"->>'family'))
            AND pv."isApproved" AND NOT pv."isSuppressed" AND pv.stock > 0
        ) ELSE 1 END AS "variantCount",
        p.channel::text AS channel
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE p."isApproved" AND NOT p."isSuppressed" AND p.stock > 0
        AND p.channel::text = ANY(${allowedChannels}::text[])
        AND ${eligibleSeller()}
      ORDER BY array_position(${pinned}::text[], p.id) NULLS LAST, p."createdAt" DESC
      LIMIT 16
    `;
    const featuredProducts = [...rankedProducts].sort((a,b) =>
      b.createdAt.getTime() - a.createdAt.getTime()).slice(0,12);
    const brands = await this.prisma.$queryRaw`
      SELECT MIN(TRIM(p."listingDetails"->>'brand')) AS brand, count(*)::int AS count
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE p."isApproved" AND NOT p."isSuppressed"
        AND p.channel::text = ANY(${allowedChannels}::text[])
        AND ${eligibleSeller()}
        AND COALESCE(TRIM(p."listingDetails"->>'brand'), '') <> ''
      GROUP BY lower(TRIM(p."listingDetails"->>'brand'))
      ORDER BY count DESC, brand ASC
      LIMIT 12
    `;

    // Ads first, then explicit SKU choices, then automatic group matches.
    const promoSlots: Array<{
      productId: string;
      campaignId: string | null;
      sponsored: boolean;
      label: string;
      title: string;
      category: string;
      brand: string | null;
      stock: number;
      inclusivePaise: number | null;
      mrpPaise: number | null;
      rating: number | null;
      reviewCount: number;
      variantCount: number;
      expires: string | null;
    }> = [];
    const seenGroups = new Set<string>();
    const groupKey = (family: string | null | undefined, category: string, productId: string) =>
      (family && family.trim() ? `fam:${family.trim()}` : `cat:${category || productId}`).toLowerCase();

    for (const ad of sponsoredAds) {
      if (promoSlots.length >= 4) break;
      const key = groupKey(ad.family, ad.category, ad.productId);
      if (seenGroups.has(key)) continue;
      seenGroups.add(key);
      promoSlots.push({
        productId: ad.productId,
        campaignId: ad.campaignId,
        sponsored: true,
        label: ad.label || "Sponsored",
        title: ad.title,
        category: ad.category,
        brand: ad.brand,
        stock: ad.stock,
        inclusivePaise: ad.inclusivePaise,
        mrpPaise: ad.mrpPaise,
        rating: ad.rating,
        reviewCount: ad.reviewCount,
        variantCount: 1,
        expires: ad.expires ? new Date(ad.expires).toISOString() : null,
      });
    }
    for (const p of rankedProducts) {
      if (promoSlots.length >= 4) break;
      const key = groupKey(p.family, p.category, p.id);
      if (promoSlots.some(slot => slot.productId === p.id)) continue;
      if (!pinned.includes(p.id) && seenGroups.has(key)) continue;
      seenGroups.add(key);
      promoSlots.push({
        productId: p.id,
        campaignId: null,
        sponsored: false,
        label: p.brand || p.category,
        title: p.title,
        category: p.category,
        brand: p.brand,
        stock: p.stock,
        inclusivePaise: p.inclusivePaise,
        mrpPaise: p.mrpPaise,
        rating: p.rating,
        reviewCount: p.reviewCount,
        variantCount: p.variantCount || 1,
        expires: null,
      });
    }

    return {
      categories,
      sections,
      sponsoredAds,
      offers,
      featuredProducts,
      brands,
      promoSlots,
      serverTime: new Date().toISOString(),
    };
  }

  private async requireAnyDept(staffReq: any, depts: string[], level: "read" | "manage" | "lead") {
    let lastErr: unknown;
    for (const dept of depts) {
      try {
        return await requireStaff(this.prisma, staffReq, dept, false, level);
      } catch (e) {
        if (e instanceof ForbiddenException) {
          lastErr = e;
          continue;
        }
        throw e;
      }
    }
    throw lastErr ?? new ForbiddenException();
  }

  @Post("cms/manage")
  async manageCms(@StaffRequest() staffReq: any, @Body() body: Record<string, unknown>) {
    const action = String(body.action || "list");
    if (cleanText(body.id, 100) === "retail-card-order") throw new BadRequestException("Use the retail card editor.");
    const depts =
      action === "upsert_category" || action === "toggle_category"
        ? ["Catalog", "Content"]
        : ["Content", "Catalog", "Marketing"];
    const agent = await this.requireAnyDept(staffReq, depts, action === "list" ? "read" : "manage");
    if (action === "list") {
      const categories = await this.prisma.$queryRaw`
        SELECT id, name, slug, "parentId", channel, "isActive", "sortOrder", "attributeSchema" FROM catalog_category ORDER BY "sortOrder" ASC, name ASC
      `;
      const sections = await this.prisma.$queryRaw`
        SELECT id, slot, title, subtitle, channel, "isSponsored", "isActive", "sortOrder", config, "startsAt", "endsAt", "updatedBy", "updatedAt"
        FROM homepage_section ORDER BY "sortOrder" ASC, "updatedAt" DESC
      `;
      const auditHistory = await this.prisma.$queryRaw`
        SELECT created, actor, event, target
        FROM placee_staff_events
        WHERE event LIKE 'CMS%' OR event LIKE 'Category%'
        ORDER BY created DESC
        LIMIT 25
      `.catch(() => []);
      const rows = sections as Array<{slot:string; config?: {productIds?: string[]}}>;
      return { categories, sections: rows.filter(row => row.slot !== "retail-card-order"), auditHistory,
        retailCardIds: rows.find(row => row.slot === "retail-card-order")?.config?.productIds ?? [] };
    }
    if (action === "save_retail_cards") {
      const ids = body.productIds;
      if (!Array.isArray(ids) || ids.length > 4 || new Set(ids).size !== ids.length ||
          ids.some(id => typeof id !== "string" || !id.trim() || id.length > 100)) {
        throw new BadRequestException("Choose up to four different products.");
      }
      if (ids.length) {
        const eligible = await this.prisma.$queryRaw<Array<{id:string}>>`
          SELECT p.id FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId"
          JOIN "User" u ON u.id=b."userId" WHERE p.id=ANY(${ids}::text[])
          AND p.channel IN ('B2C','BOTH') AND p."isApproved" AND NOT p."isSuppressed"
          AND p.stock > 0 AND ${eligibleSeller()}`;
        if (eligible.length !== ids.length) throw new BadRequestException("Refresh and choose available retail listings.");
      }
      const config = JSON.stringify({productIds: ids});
      await this.prisma.$transaction([
        this.prisma.$executeRaw`INSERT INTO homepage_section(id,slot,title,channel,config,"updatedBy")
          VALUES('retail-card-order','retail-card-order','Retail product cards','B2C',${config}::jsonb,${agent.email})
          ON CONFLICT (id) DO UPDATE SET config=EXCLUDED.config,"updatedBy"=EXCLUDED."updatedBy","updatedAt"=now()`,
        this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target)
          VALUES(${ipOf(staffReq)},${agent.email},'CMS retail cards',${ids.join(",") || "automatic"})`
      ]);
      return {ok:true};
    }
    if (action === "upsert_category") {
      const name = cleanText(body.name, 100);
      const slug = cleanText(body.slug, 100).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
      if (!name || !slug) throw new BadRequestException("Provide category name and slug.");
      const id = cleanText(body.id, 100) || randomUUID();
      const parentId = cleanText(body.parentId, 100) || null;
      const channel = ["B2C", "B2B", "BOTH"].includes(String(body.channel)) ? String(body.channel) : "BOTH";
      const isActive = body.isActive !== false;
      const sortOrder = Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0;
      const attributeSchema = Array.isArray(body.attributeSchema) ? body.attributeSchema.slice(0, 20) : [];
      await this.prisma.$executeRaw`
        INSERT INTO catalog_category (id, name, slug, "parentId", channel, "isActive", "sortOrder", "attributeSchema")
        VALUES (${id}, ${name}, ${slug}, ${parentId}, ${channel}, ${isActive}, ${sortOrder}, ${JSON.stringify(attributeSchema)}::jsonb)
        ON CONFLICT (slug) DO UPDATE SET
          name = EXCLUDED.name, "parentId" = EXCLUDED."parentId", channel = EXCLUDED.channel,
          "isActive" = EXCLUDED."isActive", "sortOrder" = EXCLUDED."sortOrder",
          "attributeSchema" = EXCLUDED."attributeSchema", "updatedAt" = now()
      `;
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"Category upsert"},${slug})`;
      return { ok: true, id, slug };
    }
    if (action === "toggle_category") {
      const id = cleanText(body.id, 100);
      if (!id) throw new BadRequestException("Category ID is required.");
      const isActive = Boolean(body.isActive);
      const updated = await this.prisma.$executeRaw`
        UPDATE catalog_category SET "isActive" = ${isActive}, "updatedAt" = now() WHERE id = ${id}
      `;
      if (!updated) throw new NotFoundException("Category not found.");
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${isActive ? "Category activate" : "Category deactivate"},${id})`;
      return { ok: true, id, isActive };
    }
    if (action === "upsert_section") {
      const slot = cleanText(body.slot, 60);
      if (slot === "retail-card-order") throw new BadRequestException("Use the retail card editor.");
      const title = cleanText(body.title, 150);
      const subtitle = cleanText(body.subtitle, 300);
      const channel = ["ALL", "B2C", "B2B"].includes(String(body.channel)) ? String(body.channel) : "B2C";
      if (!slot || !title) throw new BadRequestException("Provide section slot and title.");
      const id = cleanText(body.id, 100) || randomUUID();
      const isSponsored = Boolean(body.isSponsored);
      const isActive = body.isActive !== false;
      const sortOrder = Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0;
      const rawCfg = typeof body.config === "object" && body.config !== null ? (body.config as Record<string, unknown>) : {};
      const safeConfig: Record<string, unknown> = {};
      for (const k of ["ctaHref", "ctaLabel", "secondaryHref", "secondaryLabel", "eyebrow", "deliveryBadge", "imageUrl", "mobileImageUrl", "targetType"]) {
        if (typeof rawCfg[k] === "string" && rawCfg[k].trim()) safeConfig[k] = cleanText(rawCfg[k], 500);
      }
      const startsAt = body.startsAt ? new Date(String(body.startsAt)) : null;
      const endsAt = body.endsAt ? new Date(String(body.endsAt)) : null;
      if ((startsAt && Number.isNaN(startsAt.getTime())) || (endsAt && Number.isNaN(endsAt.getTime()))) {
        throw new BadRequestException("Provide valid schedule start/end dates.");
      }
      if (startsAt && endsAt && endsAt <= startsAt) {
        throw new BadRequestException("Schedule end time must be after start time.");
      }
      await this.prisma.$executeRaw`
        INSERT INTO homepage_section (id, slot, title, subtitle, channel, "isSponsored", "isActive", "sortOrder", config, "startsAt", "endsAt", "updatedBy")
        VALUES (${id}, ${slot}, ${title}, ${subtitle}, ${channel}, ${isSponsored}, ${isActive}, ${sortOrder}, ${JSON.stringify(safeConfig)}::jsonb, ${startsAt}, ${endsAt}, ${agent.email})
        ON CONFLICT (id) DO UPDATE SET
          slot = EXCLUDED.slot, title = EXCLUDED.title, subtitle = EXCLUDED.subtitle,
          channel = EXCLUDED.channel, "isSponsored" = EXCLUDED."isSponsored",
          "isActive" = EXCLUDED."isActive", "sortOrder" = EXCLUDED."sortOrder",
          config = EXCLUDED.config, "startsAt" = EXCLUDED."startsAt", "endsAt" = EXCLUDED."endsAt",
          "updatedBy" = EXCLUDED."updatedBy", "updatedAt" = now()
      `;
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"CMS section upsert"},${id})`;
      return { ok: true, id };
    }
    if (action === "toggle_section") {
      const id = cleanText(body.id, 100);
      if (!id) throw new BadRequestException("Section ID is required.");
      const isActive = Boolean(body.isActive);
      const updated = await this.prisma.$executeRaw`
        UPDATE homepage_section SET "isActive" = ${isActive}, "updatedBy" = ${agent.email}, "updatedAt" = now() WHERE id = ${id}
      `;
      if (!updated) throw new NotFoundException("Section not found.");
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${isActive ? "CMS section activate" : "CMS section deactivate"},${id})`;
      return { ok: true, id, isActive };
    }
    if (action === "reorder_sections") {
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) throw new BadRequestException("Provide items array with id and sortOrder.");
      for (const item of items.slice(0, 100)) {
        const sid = cleanText((item as any)?.id, 100);
        const sortOrder = Number((item as any)?.sortOrder);
        if (!sid || !Number.isFinite(sortOrder)) continue;
        await this.prisma.$executeRaw`
          UPDATE homepage_section SET "sortOrder" = ${Math.round(sortOrder)}, "updatedBy" = ${agent.email}, "updatedAt" = now()
          WHERE id = ${sid}
        `;
      }
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"CMS section reorder"},${String(items.length)})`;
      return { ok: true };
    }
    if (action === "delete_section") {
      const id = cleanText(body.id, 100);
      if (!id) throw new BadRequestException("Section ID is required.");
      await this.prisma.$executeRaw`DELETE FROM homepage_section_media WHERE "sectionId" = ${id}`;
      const deleted = await this.prisma.$executeRaw`DELETE FROM homepage_section WHERE id = ${id}`;
      if (!deleted) throw new NotFoundException("Section not found.");
      await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(staffReq)},${agent.email},${"CMS section delete"},${id})`;
      return { ok: true, id };
    }
    throw new BadRequestException("Unsupported CMS action.");
  }

  @Get("b2b/discover")
  @Header("Cache-Control", "no-store")
  async b2bDiscover(
    @Query("q") q = "",
    @Query("category") category = "",
    @Query("limit") limitRaw = "24",
  ) {
    const query = cleanText(q, 120);
    const cat = cleanText(category, 100);
    const limit = Math.min(Math.max(Number(limitRaw) || 24, 1), 60);
    const pattern = `%${query}%`;
    return this.prisma.$queryRaw`
      SELECT p.id, p.title, p.category, p.stock, p.channel::text AS channel,
        p."listingDetails"->>'brand' AS brand,
        (p."listingDetails"->>'inclusivePaise')::int AS "inclusivePaise",
        (p."listingDetails"->>'gstBasisPoints')::int AS "gstBasisPoints",
        b.id AS "supplierId", b."companyName" AS "supplierName",
        COALESCE(b.city, '') AS "supplierCity", b."kycStatus"::text AS "kycStatus",
        b."pricingTier"::text AS "pricingTier"
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE p.channel IN ('B2B', 'BOTH')
        AND p."isApproved"
        AND NOT p."isSuppressed"
        AND ${eligibleSeller()}
        AND (${query === ""} OR p.title ILIKE ${pattern} OR p.category ILIKE ${pattern} OR b."companyName" ILIKE ${pattern} OR COALESCE(p."listingDetails"->>'brand','') ILIKE ${pattern})
        AND (${cat === ""} OR lower(p.category) = lower(${cat}))
      ORDER BY (p.stock > 0) DESC, p."createdAt" DESC
      LIMIT ${limit}
    `;
  }

  @Get("b2c/search")
  @Header("Cache-Control", "no-store")
  async search(
    @Query("q") q = "",
    @Query("category") category = "",
    @Query("limit") limitRaw = "24",
    @Query("sort") sort = "relevance",
    @Query("inStockOnly") inStockOnly = "false",
  ) {
    const query = cleanText(q, 120);
    const cat = cleanText(category, 150);
    const limit = Math.min(Math.max(Number(limitRaw) || 24, 1), 60);
    const pattern = `%${query}%`;
    const prefix = `${query}%`;
    const stockOnly = inStockOnly === "true";
    const sortMode = ["relevance", "price_asc", "price_desc", "newest"].includes(sort) ? sort : "relevance";
    return this.prisma.$queryRaw`
      SELECT p.id, p.title, p.category, p.stock,
        p."listingDetails"->>'brand' AS brand,
        (p."listingDetails"->>'inclusivePaise')::int AS "inclusivePaise"
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE p.channel IN ('B2C', 'BOTH')
        AND p."isApproved"
        AND NOT p."isSuppressed"
        AND ${eligibleSeller()}
        AND (${!stockOnly} OR p.stock > 0)
        AND (${query === ""} OR p.title ILIKE ${pattern} OR p.category ILIKE ${pattern} OR COALESCE(p."listingDetails"->>'brand','') ILIKE ${pattern} OR COALESCE(p."listingDetails"->>'description','') ILIKE ${pattern})
        AND ${this.categoryFilter(cat)}
      ORDER BY
        CASE WHEN ${sortMode === "price_asc"} THEN (p."listingDetails"->>'inclusivePaise')::int END ASC NULLS LAST,
        CASE WHEN ${sortMode === "price_desc"} THEN (p."listingDetails"->>'inclusivePaise')::int END DESC NULLS LAST,
        CASE WHEN ${sortMode === "relevance" && query !== ""} THEN (p.title ILIKE ${prefix}) END DESC NULLS LAST,
        (p.stock > 0) DESC,
        p."createdAt" DESC
      LIMIT ${limit}
    `;
  }

  @Get("b2c/recommendations")
  @Header("Cache-Control", "no-store")
  async recommendations(@Query("limit") limitRaw = "12") {
    const limit = Math.min(Math.max(Number(limitRaw) || 12, 1), 24);
    return this.prisma.$queryRaw`
      SELECT p.id, p.title, p.category, p.stock,
        p."listingDetails"->>'brand' AS brand,
        (p."listingDetails"->>'inclusivePaise')::int AS "inclusivePaise"
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE p.channel IN ('B2C', 'BOTH')
        AND p."isApproved"
        AND NOT p."isSuppressed"
        AND p.stock > 0
        AND ${eligibleSeller()}
      ORDER BY p."createdAt" DESC, p.id DESC
      LIMIT ${limit}
    `;
  }

  @Get("b2c")
  @Header("Cache-Control", "no-store")
  async list(@Query("category") category = "") {
    return this.findListings(null, undefined, cleanText(category, 150));
  }

  @Post("b2c/:id/reviews")
  async review(@Param("id") id: string, @Body() body: Record<string, unknown>) {
    const { stars, service, comment, code } = body;
    if (typeof code !== "string" || code.length !== 36 || typeof comment !== "string" ||
        !comment.trim() || comment.length > 800 ||
        ![stars, service].every(value => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5))
      throw new BadRequestException("Check the review code, both ratings and comment.");
    const digest = createHash("sha256").update(code).digest("hex");
    const count = await this.prisma.$executeRaw`
      UPDATE "PurchaseReview" r SET digest=NULL, submitted=now(), stars=${stars}::int,
        service=${service}::int, comment=${comment.trim()}
      FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId"
      WHERE r."itemId"=i.id AND i."productId"=${id} AND o.status='DELIVERED' AND o.channel='B2C'
        AND EXISTS(SELECT 1 FROM "User" u WHERE u.id=o."buyerId" AND u."isActive") AND r.digest=${digest} AND r.expires>now() AND r.submitted IS NULL`;
    if (!count) throw new ForbiddenException("Invalid, expired or used review code.");
    return { saved: true };
  }

  @Get("b2c/:id/delivery")
  @Header("Cache-Control", "no-store")
  async delivery(@Param("id") id: string, @Query("pin") pin: string) {
    if (typeof pin !== "string" || !/^[1-9]\d{5}$/.test(pin)) throw new BadRequestException("Invalid PIN");
    const [zone] = await this.prisma.$queryRaw<Array<{terms:string}>>`
      SELECT terms FROM "StoreCampaign" c JOIN "Product" p ON p.id=c."productId" JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId" WHERE c."productId"=${id} AND p.channel IN ('B2C', 'BOTH') AND p."isApproved" AND NOT p."isSuppressed" AND ${eligibleSeller()} AND kind='delivery'
        AND approved AND expires>now() AND label=${pin} ORDER BY expires DESC LIMIT 1`;
    return { days: zone?.terms.split("-").map(Number) ?? null };
  }

  @Get("b2c/:id")
  @Header("Cache-Control", "no-store")
  async detail(@Param("id") id: string) {
    const [product] = await this.findListings(id);
    if (!product) throw new NotFoundException("Listing unavailable.");
    const [details] = await this.prisma.$queryRaw<Array<{
      model: string | null;
      highlights: unknown;
      dimensions: unknown;
      presentation: unknown;
    }>>`
      SELECT "listingDetails"->>'model' AS model,
        "listingDetails" #> '{specifications,bulletPoints}' AS highlights,
        "listingDetails" #> '{specifications,dimensions}' AS dimensions,
        "listingDetails" #> '{specifications,presentation}' AS presentation
      FROM "Product" WHERE id = ${id}
    `;
    const highlights = Array.isArray(details?.highlights)
      ? details.highlights.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
      : [];
    const dimensions: Record<string, string> = {};
    if (details?.dimensions && typeof details.dimensions === "object") {
      for (const [key, value] of Object.entries(details.dimensions)) {
        if (["length", "width", "height", "unit", "itemWeight", "packageWeight", "weightUnit"].includes(key) &&
            typeof value === "string" && value.trim()) dimensions[key] = value.trim();
      }
    }
    const content = asObject(details?.presentation);
    const specifications = (Array.isArray(content.specifications) ? content.specifications : []).slice(0, 30).flatMap((item) => {
      const row = asObject(item);
      const label = cleanText(row.label, 60);
      const value = cleanText(row.value, 140);
      return label && value ? [{ group: cleanText(row.group, 40) || "General", label, value }] : [];
    });
    const features = (Array.isArray(content.features) ? content.features : []).slice(0, 3).flatMap((item) => {
      const row = asObject(item);
      const title = cleanText(row.title, 80);
      const description = cleanText(row.description, 350);
      if (!title || !description) return [];
      const index = row.imageIndex;
      const imageIndex = typeof index === "number" && Number.isInteger(index) && index >= 0 && index < product.imageCount ? index : null;
      return [{ title, description, imageIndex }];
    });
    const questions = (Array.isArray(content.questions) ? content.questions : []).slice(0, 4).flatMap((item) => {
      const row = asObject(item);
      const question = cleanText(row.question, 100);
      const answer = cleanText(row.answer, 280);
      return question && answer ? [{ question, answer }] : [];
    });
    const related = await this.findListings(null, { id, category: product.category, brand: product.brand, inclusivePaise: product.inclusivePaise });
    const [seller] = await this.prisma.$queryRaw<Array<{name:string; rating:number|null; total:number}>>`
      SELECT b."companyName" AS name, round(avg(r.service),1)::float AS rating, count(r.service)::int AS total
      FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId"
      LEFT JOIN "Product" other ON other."sellerId"=b.id
      LEFT JOIN "OrderItem" i ON i."productId"=other.id
      LEFT JOIN "PurchaseReview" r ON r."itemId"=i.id AND NOT r.hidden
      WHERE p.id=${id} GROUP BY b.id`;
    const reviews = await this.prisma.$queryRaw`
      SELECT r.stars,r.comment,r.submitted,round(avg(r.stars) OVER (),1)::float AS rating,
        (count(*) OVER ())::int AS total FROM "PurchaseReview" r JOIN "OrderItem" i ON i.id=r."itemId"
      WHERE i."productId"=${id} AND r.submitted IS NOT NULL AND NOT r.hidden ORDER BY r.submitted DESC LIMIT 30`;
    const offers = await this.prisma.$queryRaw`
      SELECT label,terms,expires FROM "StoreCampaign" WHERE "productId"=${id}
      AND approved AND kind='bank' AND expires>now() ORDER BY expires LIMIT 8`;
    const variants = await this.prisma.$queryRaw`
      SELECT v.id,v."listingDetails"#>>'{specifications,colour}' AS colour,v.stock,
        (v."listingDetails"->>'inclusivePaise')::int AS "inclusivePaise"
      FROM "Product" p JOIN "Product" v ON p."sellerId"=v."sellerId" AND p.category=v.category
        AND p."listingDetails"->>'brand'=v."listingDetails"->>'brand'
        AND p."listingDetails"#>>'{specifications,family}'=v."listingDetails"#>>'{specifications,family}'
      WHERE p.id=${id} AND v.channel IN ('B2C', 'BOTH') AND v."isApproved" AND NOT v."isSuppressed"
        AND btrim(v."listingDetails"#>>'{specifications,family}')<>''
        AND btrim(v."listingDetails"#>>'{specifications,colour}')<>''
      ORDER BY (v.id=p.id) DESC,v.id LIMIT 24`;
    const [ad] = await this.prisma.$queryRaw<Array<{id:string}>>`
      SELECT p.id FROM "StoreCampaign" c JOIN "Product" p ON p.id=c."productId"
      JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId"
      WHERE c.kind='ad' AND c.approved AND c.expires>now() AND p.id<>${id}
        AND p.category=${product.category} AND p.stock>0 AND p.channel IN ('B2C', 'BOTH') AND p."isApproved"
        AND NOT p."isSuppressed" AND ${eligibleSeller()} AND p."listingDetails" IS NOT NULL
      ORDER BY c.expires LIMIT 1`;
    const discovery = product.category.includes(">")
      ? await this.findListings(null, { id, category: product.category, brand: product.brand, inclusivePaise: product.inclusivePaise, siblingCategories: true })
      : [];
    const sponsored = ad ? (await this.findListings(ad.id))[0] : null;
    return { ...product, seller, reviews, offers, variants, sponsored,
      discovery: discovery.filter(item => item.id !== sponsored?.id), related: related.filter(item => item.id !== sponsored?.id), model: details?.model, highlights, dimensions, presentation: {
      specifications, features, questions, buyerSummary: cleanText(content.buyerSummary, 220), boxContents: cleanText(content.boxContents, 350), warranty: cleanText(content.warranty, 350),
      compatibility: cleanText(content.compatibility, 350), videoUrl: productVideo(content.videoUrl),
      manufacturer: cleanText(content.manufacturer, 120), origin: cleanText(content.origin, 80), care: cleanText(content.care, 350),
    } };
  }

  private categoryFilter(category: string) {
    if (!category) return Prisma.sql`TRUE`;
    return Prisma.sql`(lower(btrim(p.category)) = lower(${category})
      OR lower(${category}) = ANY(regexp_split_to_array(lower(btrim(p.category)), '[[:space:]]*>[[:space:]]*')))`;
  }

  private async findListings(id: string | null = null, reference?: { id: string; category: string; brand: string | null; inclusivePaise: number; siblingCategories?: boolean }, category = "") {
    const rows = await this.prisma.$queryRaw<Array<{
      id: string; title: string; category: string; stock: number; description: string;
      inclusivePaise: number; gstBasisPoints: number; imageCount: number; brand: string | null; mrp: string | null;
    }>>`
      SELECT p.id, p.title, p.category, p.stock,
        p."listingDetails"->>'description' AS description,
        p."listingDetails"->>'brand' AS brand,
        (p."listingDetails"->>'inclusivePaise')::integer AS "inclusivePaise",
        (p."listingDetails"->>'gstBasisPoints')::integer AS "gstBasisPoints",
        COALESCE(jsonb_array_length(p."listingDetails"->'images'), 0) AS "imageCount",
        p."listingDetails" #>> '{specifications,retailMrp}' AS mrp
      FROM "Product" p JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE p.channel IN ('B2C', 'BOTH') AND p."isApproved" AND NOT p."isSuppressed"
        AND ${eligibleSeller()} AND p."listingDetails" IS NOT NULL
        AND ${this.categoryFilter(category)} AND (${!category} OR p.stock > 0)
        AND (${id}::text IS NULL OR p.id = ${id})
        AND (${reference?.id ?? null}::text IS NULL OR (
          p.id <> ${reference?.id ?? null}
          AND p.stock > 0
          AND CASE WHEN ${reference?.siblingCategories ?? false} THEN
            regexp_replace(lower(btrim(p.category)), '[[:space:]]*>[[:space:]]*[^>]+$', '') =
              regexp_replace(lower(btrim(${reference?.category ?? null}::text)), '[[:space:]]*>[[:space:]]*[^>]+$', '')
            AND regexp_replace(lower(btrim(p.category)), '[[:space:]]*>[[:space:]]*', '>', 'g') <>
              regexp_replace(lower(btrim(${reference?.category ?? null}::text)), '[[:space:]]*>[[:space:]]*', '>', 'g')
          ELSE regexp_replace(lower(btrim(p.category)), '[[:space:]]*>[[:space:]]*', '>', 'g') =
            regexp_replace(lower(btrim(${reference?.category ?? null}::text)), '[[:space:]]*>[[:space:]]*', '>', 'g') END
        ))
      ORDER BY
        CASE WHEN ${reference?.id ?? null}::text IS NOT NULL THEN
          (lower(p."listingDetails"->>'brand') = lower(${reference?.brand?.trim() || null}::text))
        END DESC NULLS LAST,
        CASE WHEN ${reference?.id ?? null}::text IS NOT NULL THEN
          abs((p."listingDetails"->>'inclusivePaise')::integer - ${reference?.inclusivePaise ?? null}::integer)
        END ASC NULLS LAST,
        p."createdAt" DESC, p.id DESC LIMIT ${reference ? 6 : category ? 12 : 48}
    `;
    return rows.map(({ mrp, ...product }) => {
      const mrpPaise = mrp && /^\d+(\.\d{1,2})?$/.test(mrp) ? Math.round(Number(mrp) * 100) : 0;
      return {
        ...product,
        hasImage: product.imageCount > 0,
        originalPaise: Number.isSafeInteger(mrpPaise) && mrpPaise > product.inclusivePaise ? mrpPaise : null,
        exclusivePaise: Math.round(product.inclusivePaise * 10000 / (10000 + product.gstBasisPoints)),
      };
    });
  }

  @Get("b2c/:id/image")
  @Header("X-Content-Type-Options", "nosniff")
  async image(@Param("id") id: string, @Query("index") index = "0") {
    if (!/^[0-9]$/.test(index)) throw new NotFoundException();
    const [product] = await this.prisma.$queryRaw<{listingDetails:unknown}[]>`
      SELECT p."listingDetails" FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId"
      JOIN "User" u ON u.id=b."userId" WHERE p.id=${id} AND p.channel IN ('B2C', 'BOTH')
      AND p."isApproved" AND NOT p."isSuppressed" AND ${eligibleSeller()}`;
    const details = product?.listingDetails as { images?: Array<{ type: string; data: string }> } | null;
    const image = details?.images?.[Number(index)];
    if (!image) throw new NotFoundException();
    return new StreamableFile(Buffer.from(image.data, "base64"), { type: image.type });
  }

  @Get("b2c/local/pending-image")
  @UseGuards(LocalCatalogPublishGuard)
  @Header("X-Content-Type-Options", "nosniff")
  @Header("Cache-Control", "no-store")
  async pendingImage(
    @StaffRequest() staffReq: any,
    @Query("id") id: string,
    @Query("index") index = "0",
  ) {
    await requireStaff(this.prisma, staffReq, "Catalog", false, "read");
    if (!id || !/^[0-9]$/.test(index)) throw new NotFoundException();
    const [row] = await this.prisma.$queryRaw<Array<{ snap: unknown; live: unknown }>>`
      SELECT r.snapshot->'listingDetails' AS snap, p."listingDetails" AS live
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      LEFT JOIN product_review r ON r."productId" = p.id
      WHERE p.id = ${cleanText(id, 100)} AND b.gstin = 'LOCAL-CATALOG-DEMO'
    `;
    const details = (row?.snap || row?.live) as { images?: Array<{ type: string; data: string }> } | null;
    const image = details?.images?.[Number(index)];
    if (!image) throw new NotFoundException();
    return new StreamableFile(Buffer.from(image.data, "base64"), { type: image.type });
  }

  @Post("b2c/local/inventory")
  @UseGuards(LocalCatalogPublishGuard)
  @Header("Cache-Control", "no-store")
  async updateInventory(
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
    @StaffRequest() staffReq?: any,
  ) {
    const id = cleanText(body.id, 100);
    const stock = Number(body.stock);
    if (!id || !Number.isInteger(stock) || stock < 0 || stock > 1000000) {
      throw new BadRequestException("Provide valid product id and integer stock (0..1000000).");
    }
    const profile = await resolveShopperOrLocal(this.prisma, staffReq?.headers?.cookie, profileName || "catalog");
    if (!checkRateLimit(`publish:${profile.email}`, 30)) {
      throw new HttpException("Too many listing submissions. Please wait a minute.", 429);
    }
    const seller = await this.resolveSellerForPublish(profile, false);
    const existing = await this.prisma.product.findUnique({
      where: { id },
      select: { id: true, title: true, category: true, channel: true, sellerId: true, listingDetails: true },
    });
    if (!existing) throw new NotFoundException("Product not found.");
    if (existing.sellerId !== seller.id) {
      throw new ForbiddenException("Cannot modify another seller's inventory.");
    }
    const details = asObject(existing.listingDetails);
    const currentPaise = Number(details.inclusivePaise || 0);
    const nextPaise = body.inclusivePaise !== undefined ? Number(body.inclusivePaise) : currentPaise;
    if (body.inclusivePaise !== undefined && (!Number.isInteger(nextPaise) || nextPaise < 100 || nextPaise > 1000000000)) {
      throw new BadRequestException("Provide valid price in paise.");
    }
    const priceChanged = body.inclusivePaise !== undefined && nextPaise !== currentPaise;

    return this.prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id },
        select: { id: true },
        data: { stock },
      });
      if (priceChanged) {
        const nextDetails = { ...details, inclusivePaise: nextPaise };
        const snapshot = {
          title: existing.title,
          category: existing.category,
          channel: existing.channel,
          stock,
          b2cPrice: Math.round(nextPaise / 100),
          listingDetails: nextDetails,
        };
        await tx.$executeRaw`
          INSERT INTO product_review (id, "productId", revision, status, snapshot, reasons, "submittedBy")
          VALUES (${randomUUID()}, ${id}, 1, 'PENDING_REVIEW', ${JSON.stringify(snapshot)}::jsonb, '[]'::jsonb, ${seller.id})
          ON CONFLICT ("productId") DO UPDATE SET
            revision = product_review.revision + 1,
            status = 'PENDING_REVIEW',
            snapshot = EXCLUDED.snapshot,
            reasons = '[]'::jsonb,
            "reviewedBy" = NULL,
            "reviewedAt" = NULL,
            "updatedAt" = now()
        `;
      } else {
        await tx.$executeRaw`
          UPDATE product_review
          SET snapshot = jsonb_set(snapshot, '{stock}', ${String(stock)}::jsonb, true), "updatedAt" = now()
          WHERE "productId" = ${id}
        `;
      }
      return { ok: true, id, stock, pricePendingReview: priceChanged };
    });
  }

  @Get("b2c/local/status")
  @UseGuards(LocalCatalogPublishGuard)
  @Header("Cache-Control", "no-store")
  async sellerStatus(@Headers("x-local-profile") profileName: string, @StaffRequest() staffReq?: any) {
    const profile = await resolveShopperOrLocal(this.prisma, staffReq?.headers?.cookie, profileName || "catalog");
    if (!checkRateLimit(`publish:${profile.email}`, 30)) {
      throw new HttpException("Too many listing submissions. Please wait a minute.", 429);
    }
    return this.prisma.$queryRaw`
      SELECT p.id, p.title, p.category, p.channel, p.stock, p."isApproved", p."isSuppressed",
        COALESCE(r.status, CASE WHEN p."isSuppressed" THEN 'SUPPRESSED' WHEN p."isApproved" THEN 'APPROVED' ELSE 'PENDING_REVIEW' END) AS status,
        COALESCE(r.revision, 1) AS revision,
        COALESCE(r.reasons, '[]'::jsonb) AS reasons,
        COALESCE(r.snapshot->'listingDetails'->>'description', p."listingDetails"->>'description') AS description,
        COALESCE(r.snapshot->'listingDetails'->>'sku', p."listingDetails"->>'sku') AS sku,
        COALESCE(r.snapshot->'listingDetails'->>'hsn', p."listingDetails"->>'hsn') AS hsn,
        COALESCE(r.snapshot->'listingDetails'->>'brand', p."listingDetails"->>'brand') AS brand,
        COALESCE((r.snapshot->'listingDetails'->>'inclusivePaise')::int, (p."listingDetails"->>'inclusivePaise')::int) AS "inclusivePaise",
        COALESCE((r.snapshot->'listingDetails'->>'gstBasisPoints')::int, (p."listingDetails"->>'gstBasisPoints')::int) AS "gstBasisPoints",
        COALESCE(r.snapshot->'listingDetails'->>'mrp', p."listingDetails"->>'mrp') AS mrp,
        COALESCE(r.snapshot->'listingDetails'#>>'{specifications,model}', p."listingDetails"#>>'{specifications,model}') AS model,
        COALESCE(r.snapshot->'listingDetails'#>>'{specifications,colour}', p."listingDetails"#>>'{specifications,colour}') AS colour,
        COALESCE(r.snapshot->'listingDetails'#>>'{specifications,family}', p."listingDetails"#>>'{specifications,family}') AS family,
        COALESCE(jsonb_array_length(COALESCE(r.snapshot->'listingDetails'->'images', p."listingDetails"->'images', '[]'::jsonb)), 0)::int AS "imageCount",
        r."updatedAt"
      FROM "Product" p
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      LEFT JOIN product_review r ON r."productId" = p.id
      WHERE u.email = ${profile.email} OR b.gstin = ${profile.gstin}
      ORDER BY p."createdAt" DESC
      LIMIT 50
    `;
  }

  private async resolveSellerForPublish(
    profile: { email: string; name: string; gstin: string },
    allowLocalUpsert: boolean,
  ) {
    const devLocal =
      process.env.NODE_ENV !== "production" &&
      process.env.LOCAL_CATALOG_PUBLISH === "true";
    let seller = await this.prisma.businessAccount.findFirst({
      where: { user: { email: profile.email } },
      select: {
        id: true,
        pan: true,
        kycStatus: true,
        user: { select: { isActive: true, email: true } },
      },
    });
    if (!seller && profile.gstin) {
      seller = await this.prisma.businessAccount.findUnique({
        where: { gstin: profile.gstin },
        select: {
          id: true,
          pan: true,
          kycStatus: true,
          user: { select: { isActive: true, email: true } },
        },
      });
    }
    if (!seller && allowLocalUpsert && devLocal && profile.gstin.startsWith("LOCAL-")) {
      seller = await this.prisma.businessAccount.upsert({
        where: { gstin: profile.gstin },
        update: {},
        create: {
          gstin: profile.gstin,
          companyName: profile.name,
          pan: "LOCAL-DEMO",
          city: "Local development",
          user: {
            connectOrCreate: {
              where: { email: profile.email },
              create: {
                name: profile.name,
                email: profile.email,
                password: randomUUID(),
                role: "SELLER",
              },
            },
          },
        },
        select: {
          id: true,
          pan: true,
          kycStatus: true,
          user: { select: { isActive: true, email: true } },
        },
      });
    }
    if (!seller || !seller.user.isActive || seller.user.email !== profile.email) {
      throw new ForbiddenException("Seller account is inactive or missing.");
    }
    const isDemo = devLocal && seller.pan === "LOCAL-DEMO";
    if (!isDemo) {
      if (seller.kycStatus !== "APPROVED") {
        throw new ForbiddenException("Business KYC must be approved before publishing.");
      }
      const [rev] = await this.prisma.$queryRaw<Array<{ state: string }>>`
        SELECT state FROM seller_review WHERE account = ${seller.id} LIMIT 1
      `.catch(() => []);
      if (rev?.state !== "Approved") {
        throw new ForbiddenException("Seller verification must be approved before publishing.");
      }
    }
    return seller;
  }

  @Post("b2c")
  @UseGuards(LocalCatalogPublishGuard)
  @UseInterceptors(FilesInterceptor("images", 6, { limits: { fileSize: 2 * 1024 * 1024, fields: 14, fieldSize: 12000 } }))
  async publish(
    @Body() body: PublishProduct,
    @Headers("x-local-profile") profileName: string,
    @UploadedFiles() files: Upload[],
    @StaffRequest() staffReq?: any,
  ) {
    if (!files?.length) throw new BadRequestException("Upload at least one product image.");
    const attributes = asObject(JSON.parse(body.specifications || "{}"));
    if (attributes.family || attributes.colour) {
      if (!body.brand?.trim() || typeof attributes.family !== "string" || !attributes.family.trim() ||
          typeof attributes.colour !== "string" || !attributes.colour.trim() ||
          attributes.family.length > 60 || attributes.colour.length > 40) {
        throw new BadRequestException("Provide brand, product group and colour for this variant.");
      }
    }
    const rawImages = files.map(({ buffer }) => {
      const jpeg = buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
      const png = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      const webp = buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP";
      if (!jpeg && !png && !webp) throw new BadRequestException("Use JPEG, PNG, or WebP images.");
      return { type: jpeg ? "image/jpeg" : png ? "image/png" : "image/webp", buffer };
    });
    const images = rawImages.map(({ type, buffer }) => ({ type, data: buffer.toString("base64") }));
    const imageReasons = inspectImageBuffers(rawImages);
    const profile = await resolveShopperOrLocal(this.prisma, staffReq?.headers?.cookie, profileName || "catalog");
    if (!checkRateLimit(`publish:${profile.email}`, 30)) {
      throw new HttpException("Too many listing submissions. Please wait a minute.", 429);
    }
    const seller = await this.resolveSellerForPublish(profile, true);
    const { specifications, productId, channel: rawChannel, ...details } = body;
    const channel = (rawChannel || "B2C").trim().toUpperCase();
    const listingDetails = {
      ...details, description: body.description.trim(), images,
      ...(specifications ? { specifications: JSON.parse(specifications) } : {}),
    };
    const b2cPrice = Math.round(body.inclusivePaise / 100);
    const activeCatRows = await this.prisma.$queryRaw<Array<{ name: string; channel: string; attributeSchema: unknown; parentActive: boolean }>>`
      SELECT c.name, c.channel, c."attributeSchema", COALESCE(p."isActive", true) AS "parentActive"
      FROM catalog_category c
      LEFT JOIN catalog_category p ON p.id = c."parentId"
      WHERE c."isActive" = true`;
    const activeValidCats = activeCatRows.filter((c) => c.parentActive);
    const matchedCat = activeValidCats.find(
      (c) => c.name.trim().toLowerCase() === body.category.trim().toLowerCase(),
    );
    const requiredAttributes = Array.isArray(matchedCat?.attributeSchema)
      ? matchedCat.attributeSchema
          .filter((a): a is { key: string; required?: boolean } => Boolean(a && typeof a === "object" && "key" in a && (a as { required?: boolean }).required))
          .map((a) => String(a.key))
      : [];
    const baseCheck = checkListingContent({
      title: body.title.trim(),
      description: body.description.trim(),
      category: body.category.trim(),
      channel,
      matchedCategoryChannel: matchedCat?.channel,
      gstBasisPoints: body.gstBasisPoints,
      activeCategories: activeValidCats.map((c) => c.name),
      requiredAttributes,
      specifications: attributes,
      inclusivePaise: body.inclusivePaise,
      stock: body.stock,
      imageCount: images.length,
    });
    const allReasons = [...baseCheck.reasons, ...imageReasons];
    const check = {
      status: allReasons.length > 0 ? ("CHANGES_REQUESTED" as const) : ("PENDING_REVIEW" as const),
      reasons: allReasons,
    };
    const dbChannel = (["B2C", "B2B", "BOTH"].includes(channel) ? channel : "B2C") as "B2C" | "B2B" | "BOTH";
    const slug = "seller-" + createHash("sha256").update(seller.id + body.requestId).digest("hex");
    const result = await this.prisma.$transaction(async (tx) => {
      let product: { id: string; title: string };
      if (productId?.trim()) {
        const existing = await tx.product.findUnique({
          where: { id: productId.trim() },
          select: { id: true, title: true, sellerId: true },
        });
        if (!existing) throw new NotFoundException("Listing not found.");
        if (existing.sellerId !== seller.id) throw new ForbiddenException("Cannot edit another seller's listing.");
        product = { id: existing.id, title: body.title.trim() };
      } else {
        await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${"listing-limit:" + seller.id}))) AS acquire`;
        const [activePlan] = await tx.$queryRaw<Array<{ listings: number }>>`
          SELECT listings FROM subscription_term
          WHERE account = ${seller.id} AND cancelled IS NULL AND starts <= now() AND ends > now()
          ORDER BY id DESC LIMIT 1
        `.catch(() => []);
        if (activePlan && activePlan.listings > 0) {
          const [cntRow] = await tx.$queryRaw<Array<{ cnt: number }>>`
            SELECT count(*)::int AS cnt FROM "Product"
            WHERE "sellerId" = ${seller.id} AND NOT "isSuppressed" AND slug <> ${slug}
          `;
          if ((cntRow?.cnt ?? 0) >= activePlan.listings) {
            throw new ForbiddenException("Active subscription listing limit reached.");
          }
        }
        product = await tx.product.upsert({
          where: { slug },
          update: {},
          create: {
            slug, sellerId: seller.id, channel: dbChannel, isApproved: false, title: body.title.trim(),
            category: body.category.trim(), stock: body.stock, b2cPrice,
            listingDetails,
          },
          select: { id: true, title: true },
        });
      }
      const snapshot = {
        title: body.title.trim(),
        category: body.category.trim(),
        channel: dbChannel,
        stock: body.stock,
        b2cPrice,
        listingDetails,
      };
      const [rev] = await tx.$queryRaw<Array<{ revision: number }>>`
        INSERT INTO product_review (id, "productId", revision, status, snapshot, reasons, "submittedBy")
        VALUES (${randomUUID()}, ${product.id}, 1, ${check.status}, ${JSON.stringify(snapshot)}::jsonb, ${JSON.stringify(check.reasons)}::jsonb, ${seller.id})
        ON CONFLICT ("productId") DO UPDATE SET
          revision = product_review.revision + 1,
          status = EXCLUDED.status,
          snapshot = EXCLUDED.snapshot,
          reasons = EXCLUDED.reasons,
          "reviewedBy" = NULL,
          "reviewedAt" = NULL,
          "updatedAt" = now()
        RETURNING revision
      `;
      return {
        id: product.id,
        title: product.title,
        status: check.status,
        revision: rev?.revision ?? 1,
        reasons: check.reasons,
      };
    });
    const inspection = await enqueueListingVerification(this.prisma, result.id, result.revision);
    return { ...result, inspectionMode: inspection.mode };
  }

  @Post("seller/onboarding")
  @Header("Cache-Control", "no-store")
  async sellerOnboarding(
    @Headers("x-local-profile") profileName: string,
    @Body() body: Record<string, unknown>,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName || "");
    const action = cleanText(body.action, 20) || "status";

    const readStatus = async () => {
      const [user] = await this.prisma.$queryRaw<
        Array<{ id: string; email: string; name: string; role: string; isActive: boolean }>
      >`SELECT id, email, name, role::text AS role, "isActive" FROM "User" WHERE email = ${profile.email} LIMIT 1`;
      if (!user) return { registered: false, email: profile.email, business: null, sellerReview: null, kycEvent: null, subscription: null };
      const [biz] = await this.prisma.$queryRaw<
        Array<{ id: string; companyName: string; gstin: string; pan: string; city: string; kycStatus: string; pricingTier: string }>
      >`SELECT id, "companyName", gstin, pan, city, "kycStatus"::text AS "kycStatus", "pricingTier" FROM "BusinessAccount" WHERE "userId" = ${user.id} LIMIT 1`;
      if (!biz) return { registered: true, user, business: null, sellerReview: null, kycEvent: null, subscription: null };
      const [sellerRev] = await this.prisma.$queryRaw<
        Array<{ state: string; reason: string; updated: Date }>
      >`SELECT state, reason, updated FROM seller_review WHERE account = ${biz.id} LIMIT 1`.catch(() => []);
      const [kycEvent] = await this.prisma.$queryRaw<
        Array<{ decision: string; reason: string; reference: string | null; created: Date }>
      >`SELECT decision, reason, reference, created FROM business_kyc_events WHERE account = ${biz.id} ORDER BY id DESC LIMIT 1`.catch(() => []);
      const [sub] = await this.prisma.$queryRaw<
        Array<{ tier: string; leads: number; listings: number; priority: boolean; ends: Date }>
      >`SELECT tier, leads, listings, priority, ends FROM subscription_term WHERE account = ${biz.id} AND cancelled IS NULL AND starts <= now() AND ends > now() ORDER BY id DESC LIMIT 1`.catch(() => []);
      const maskedGstin = biz.gstin.length > 4 ? `****${biz.gstin.slice(-4)}` : "****";
      const maskedPan = biz.pan.length > 3 ? `****${biz.pan.slice(-3)}` : "****";
      return {
        registered: true,
        user,
        business: { ...biz, maskedGstin, maskedPan },
        sellerReview: sellerRev || { state: "Pending", reason: "" },
        kycEvent: kycEvent || null,
        subscription: sub || null,
      };
    };

    if (action === "status") return readStatus();
    if (action !== "submit") throw new BadRequestException("Unsupported onboarding action.");

    const companyName = cleanText(body.companyName, 120);
    const gstin = cleanText(body.gstin, 20).toUpperCase();
    const pan = cleanText(body.pan, 12).toUpperCase();
    const city = cleanText(body.city, 80);
    const docRef = cleanText(body.docRef, 120) || "Seller onboarding submission";

    if (companyName.length < 2) throw new BadRequestException("Enter a valid company name.");
    if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
      throw new BadRequestException("Enter a valid 15-character Indian GSTIN.");
    }
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      throw new BadRequestException("Enter a valid 10-character PAN.");
    }
    if (city.length < 2) throw new BadRequestException("Enter a valid city.");

    await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<Array<{ id: string; role: string; isActive: boolean }>>`
        SELECT id, role::text AS role, "isActive" FROM "User" WHERE email = ${profile.email} FOR UPDATE
      `;
      if (!user || !user.isActive) throw new ForbiddenException("Active account required.");

      const [existing] = await tx.$queryRaw<Array<{ id: string; kycStatus: string }>>`
        SELECT id, "kycStatus"::text AS "kycStatus" FROM "BusinessAccount" WHERE "userId" = ${user.id} FOR UPDATE
      `;

      if (existing) {
        if (existing.kycStatus === "APPROVED") {
          throw new BadRequestException("Approved KYC details can only be reopened by Admin.");
        }
        await tx.$executeRaw`
          UPDATE "BusinessAccount"
          SET "companyName" = ${companyName}, gstin = ${gstin}, pan = ${pan}, city = ${city}, "kycStatus" = 'PENDING'::"KycStatus"
          WHERE id = ${existing.id}
        `;
        await tx.$executeRaw`
          INSERT INTO business_kyc_events(account, actor, previous, decision, reason, reference)
          VALUES(${existing.id}, ${profile.email}, ${existing.kycStatus}, 'PENDING', 'Resubmitted by seller', ${docRef})
        `;
      } else {
        const bizId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO "BusinessAccount"(id, "userId", "companyName", gstin, pan, city, "kycStatus", "pricingTier")
          VALUES(${bizId}, ${user.id}, ${companyName}, ${gstin}, ${pan}, ${city}, 'PENDING'::"KycStatus", 'STANDARD')
        `;
        if (user.role === "B2C_BUYER") {
          await tx.$executeRaw`UPDATE "User" SET role = 'SELLER'::"UserRole", "updatedAt" = now() WHERE id = ${user.id}`;
        }
        await tx.$executeRaw`
          INSERT INTO seller_review(account, state, revision, reason, reviewer, updated)
          VALUES(${bizId}, 'Pending', 1, '', ${profile.email}, now())
          ON CONFLICT (account) DO NOTHING
        `;
        await tx.$executeRaw`
          INSERT INTO business_kyc_events(account, actor, previous, decision, reason, reference)
          VALUES(${bizId}, ${profile.email}, 'NEW', 'PENDING', 'Initial KYC submission', ${docRef})
        `;
      }
    });

    return readStatus();
  }

  @Get("subscription/me")
  @Header("Cache-Control", "no-store")
  async mySubscription(
    @Headers("x-local-profile") profileName: string,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName || "catalog");
    const plans = await this.prisma.$queryRaw<
      Array<{
        tier: string; enabled: boolean; price: string | null; days: number | null;
        leads: number | null; listings: number | null; priority: boolean;
        rfqLimit: number | null; promoCredits: number | null; promoHours: number | null;
        secondarySeats: number | null; billingCycle: string;
      }>
    >`
      SELECT tier, enabled, price::text AS price, days, leads, listings, priority,
        "rfqLimit", "promoCredits", "promoHours", "secondarySeats", "billingCycle"
      FROM subscription_plan
      ORDER BY array_position(ARRAY['Free','Silver','Gold','Platinum']::text[], tier)
    `.catch(() => []);

    const biz = await this.prisma.businessAccount.findFirst({
      where: { user: { email: profile.email } },
      select: { id: true, companyName: true, kycStatus: true },
    });

    if (!biz) {
      return {
        b2cShoppingAccess: "FREE_UNLIMITED",
        business: null,
        activeTerm: null,
        usage: { usedListings: 0, usedRfqMonth: 0, usedLeadsMonth: 0, usedSeats: 0 },
        cycle: null,
        plans,
      };
    }

    const [term] = await this.prisma.$queryRaw<
      Array<{
        id: number; tier: string; starts: Date; ends: Date; leads: number; listings: number;
        priority: boolean; rfqLimit: number | null; promoCredits: number | null;
        promoHours: number | null; secondarySeats: number | null; billingCycle: string;
      }>
    >`
      SELECT id, tier, starts, ends, leads, listings, priority,
        "rfqLimit", "promoCredits", "promoHours", "secondarySeats", "billingCycle"
      FROM subscription_term
      WHERE account = ${biz.id} AND cancelled IS NULL AND starts <= now() AND ends > now()
      ORDER BY id DESC LIMIT 1
    `.catch(() => []);

    // Monthly cycle reset window (resets every 30 days from term.starts, even on ANNUAL plans!)
    const nowMs = Date.now();
    const cycleMs = 30 * 24 * 3600 * 1000;
    const baseMs = term ? new Date(term.starts).getTime() : nowMs - cycleMs;
    const cycleIdx = Math.max(0, Math.floor((nowMs - baseMs) / cycleMs));
    const cycleStart = term ? new Date(baseMs + cycleIdx * cycleMs) : new Date(nowMs - cycleMs);
    const nextReset = term ? new Date(baseMs + (cycleIdx + 1) * cycleMs) : new Date(nowMs + cycleMs);

    const [listRow] = await this.prisma.$queryRaw<Array<{ c: number }>>`
      SELECT count(*)::int AS c FROM "Product" WHERE "sellerId" = ${biz.id} AND NOT "isSuppressed"
    `;
    const [rfqRow] = await this.prisma.$queryRaw<Array<{ c: number }>>`
      SELECT count(*)::int AS c FROM "RfqRequest" WHERE "buyerId" = ${biz.id} AND "createdAt" >= ${cycleStart}
    `;
    const [leadRow] = await this.prisma.$queryRaw<Array<{ c: number }>>`
      SELECT count(*)::int AS c FROM rfq_lead l JOIN "RfqRequest" r ON r.id = l.request
      WHERE l.seller = ${biz.id} AND r."createdAt" >= ${cycleStart}
    `;
    const [seatRow] = await this.prisma.$queryRaw<Array<{ c: number }>>`
      SELECT count(*)::int AS c FROM business_seat WHERE account = ${biz.id} AND role <> 'PRIMARY' AND "isActive" = true
    `;

    return {
      b2cShoppingAccess: "FREE_UNLIMITED",
      business: biz,
      activeTerm: term || null,
      cycle: { cycleStart, nextReset, monthlyResetIndex: cycleIdx + 1 },
      usage: {
        usedListings: listRow?.c ?? 0,
        usedRfqMonth: rfqRow?.c ?? 0,
        usedLeadsMonth: leadRow?.c ?? 0,
        usedSeats: seatRow?.c ?? 0,
      },
      plans,
    };
  }

  @Post("seller/summary")
  @Header("Cache-Control", "no-store")
  async sellerSummary(
    @Headers("x-local-profile") profileName: string,
    @StaffRequest() req?: any,
  ) {
    const profile = await resolveShopperOrLocal(this.prisma, req?.headers?.cookie, profileName || "catalog");
    const seller = await this.prisma.businessAccount.findFirst({
      where: { user: { email: profile.email } },
      select: { id: true, companyName: true, gstin: true, kycStatus: true },
    });
    const empty = {
      business: seller,
      listings: { total: 0, approved: 0, pending: 0, changesRequested: 0, rejected: 0, suppressed: 0, lowStock: 0 },
      orders: { total: 0, newOrders: 0, packed: 0, shipped: 0, delivered: 0, cancelled: 0, salesPaise: 0 },
      settlements: { draftCount: 0, queuedCount: 0, paidCount: 0, failedCount: 0, queuedOrPaidCount: 0, draftPaise: 0, queuedPaise: 0, paidPaise: 0, netPaise: 0 },
      subscription: null as null | { tier: string; leads: number; listings: number; priority: boolean; ends: Date },
      rfqLeads: 0,
    };
    if (!seller) return empty;

    const [listingsRow] = await this.prisma.$queryRaw<
      Array<typeof empty.listings>
    >`
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE p."isApproved" AND NOT p."isSuppressed")::int AS approved,
        count(*) FILTER (WHERE COALESCE(r.status, 'PENDING_REVIEW') = 'PENDING_REVIEW' AND NOT p."isApproved" AND NOT p."isSuppressed")::int AS pending,
        count(*) FILTER (WHERE r.status = 'CHANGES_REQUESTED')::int AS "changesRequested",
        count(*) FILTER (WHERE r.status = 'REJECTED')::int AS rejected,
        count(*) FILTER (WHERE p."isSuppressed" OR r.status = 'SUPPRESSED')::int AS suppressed,
        count(*) FILTER (WHERE p.stock <= 5)::int AS "lowStock"
      FROM "Product" p
      LEFT JOIN product_review r ON r."productId" = p.id
      WHERE p."sellerId" = ${seller.id}
    `.catch(() => [empty.listings]);

    const [ordersRow] = await this.prisma.$queryRaw<
      Array<typeof empty.orders>
    >`
      SELECT
        count(DISTINCT o.id)::int AS total,
        count(DISTINCT o.id) FILTER (WHERE o.status::text = 'NEW_ORDER')::int AS "newOrders",
        count(DISTINCT o.id) FILTER (WHERE o.status::text = 'PACKED')::int AS packed,
        count(DISTINCT o.id) FILTER (WHERE o.status::text = 'SHIPPED')::int AS shipped,
        count(DISTINCT o.id) FILTER (WHERE o.status::text = 'DELIVERED')::int AS delivered,
        count(DISTINCT o.id) FILTER (WHERE o.status::text = 'CANCELLED')::int AS cancelled,
        COALESCE(sum(i.qty * i."unitPrice" * 100) FILTER (WHERE o.status::text <> 'CANCELLED'), 0)::int AS "salesPaise"
      FROM "Order" o
      JOIN "OrderItem" i ON i."orderId" = o.id
      JOIN "Product" p ON p.id = i."productId"
      WHERE p."sellerId" = ${seller.id}
    `.catch(() => [empty.orders]);

    const [settlementRow] = await this.prisma.$queryRaw<
      Array<typeof empty.settlements>
    >`
      SELECT
        count(*) FILTER (WHERE status = 'DRAFT')::int AS "draftCount",
        count(*) FILTER (WHERE status = 'QUEUED')::int AS "queuedCount",
        count(*) FILTER (WHERE status = 'PAID')::int AS "paidCount",
        count(*) FILTER (WHERE status = 'FAILED')::int AS "failedCount",
        count(*) FILTER (WHERE status IN ('QUEUED', 'PAID'))::int AS "queuedOrPaidCount",
        COALESCE(sum("netPaise") FILTER (WHERE status = 'DRAFT'), 0)::int AS "draftPaise",
        COALESCE(sum("netPaise") FILTER (WHERE status = 'QUEUED'), 0)::int AS "queuedPaise",
        COALESCE(sum("netPaise") FILTER (WHERE status = 'PAID'), 0)::int AS "paidPaise",
        COALESCE(sum("netPaise") FILTER (WHERE status = 'PAID'), 0)::int AS "netPaise"
      FROM settlement_payout
      WHERE "sellerId" = ${seller.id}
    `.catch(() => [empty.settlements]);

    const [sub] = await this.prisma.$queryRaw<
      Array<{ tier: string; leads: number; listings: number; priority: boolean; ends: Date }>
    >`
      SELECT tier, leads, listings, priority, ends
      FROM subscription_term
      WHERE account = ${seller.id} AND cancelled IS NULL AND starts <= now() AND ends > now()
      ORDER BY id DESC LIMIT 1
    `.catch(() => []);

    const [rfqRow] = await this.prisma.$queryRaw<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM rfq_lead WHERE seller = ${seller.id}
    `.catch(() => [{ cnt: 0 }]);

    return {
      business: seller,
      listings: listingsRow || empty.listings,
      orders: ordersRow || empty.orders,
      settlements: settlementRow || empty.settlements,
      subscription: sub || null,
      rfqLeads: rfqRow?.cnt ?? 0,
    };
  }
}
