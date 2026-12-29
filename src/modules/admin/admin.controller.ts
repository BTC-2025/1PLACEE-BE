import { randomUUID } from "node:crypto";
import { eligibleSeller } from "./sellers";
import { checkRateLimit } from "../notifications-analytics";
import { Req as StaffRequest } from "@nestjs/common";
import { kycList, kycDecision } from "./kyc";
import { ipOf, requireStaff, token } from "./access";
import {
  Query,
  Header,
  BadRequestException,
  HttpException,
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { ChannelType, TicketStatus } from "@prisma/client";

@Controller("admin")
export class AdminController {
  constructor(private readonly prisma: PrismaService) {}

  @Get("overview")
  @Header("Cache-Control", "no-store")
  async getOverview(
    @StaffRequest() staffReq: any,
    @Query("days") range?: string,
  ) {
    const user = await requireStaff(this.prisma, staffReq, "Master");
    return {
      ...(await this.report(range === "7" ? 7 : range === "90" ? 90 : 30)),
      labels: user.labels,
    };
  }
  async report(days: number) {
    const [pendingKyc, openTickets, pendingProducts, totalOrders] =
      await Promise.all([
        this.prisma.businessAccount.count({ where: { kycStatus: "PENDING" } }),
        this.prisma.supportTicket.count({
          where: { status: { not: "RESOLVED" } },
        }),
        this.prisma.product.count({
          where: { isApproved: false, isSuppressed: false },
        }),
        this.prisma.order.count(),
      ]);
    const [sales, staff, events, alerts, ads, sellers, returns] =
      await Promise.all([
        this.prisma.$queryRaw`WITH orders AS (
 SELECT CASE WHEN o.channel='B2B' THEN 'B2B' WHEN r.receipt->>'storefront' IN ('Retail','Business B2C') THEN r.receipt->>'storefront' ELSE 'Other' END AS channel,
 o."buyerId",o.status,coalesce((r.receipt->>'total')::numeric/100,o."totalAmount") AS amount,
 o."createdAt" >= (now() AT TIME ZONE 'UTC') - ${days}::int * interval '1 day' AS current_period
 FROM "Order" o LEFT JOIN "CheckoutReceipt" r ON r."orderId"=o.id
 WHERE o."createdAt" >= (now() AT TIME ZONE 'UTC') - ${2 * days}::int * interval '1 day')
 SELECT channel,current_period AS current,count(*)::int AS orders,count(distinct "buyerId")::int AS buyers,
 count(*) FILTER(WHERE status='DELIVERED')::int AS delivered,
 count(*) FILTER(WHERE status='CANCELLED')::int AS cancelled,
 COALESCE(sum(amount) FILTER(WHERE status!='CANCELLED'),0)::float8 AS value
 FROM orders GROUP BY GROUPING SETS ((channel,current_period),(current_period))`,
        this.prisma
          .$queryRaw`SELECT department,count(*)::int AS total,count(*) FILTER(WHERE status='Active')::int AS active,count(*) FILTER(WHERE status='Active' AND session_hash IS NOT NULL AND expires>now() AND last_activity>now()-interval '15 minutes')::int AS sessions FROM placee_staff WHERE status!='Deleted' GROUP BY department`,
        this.prisma
          .$queryRaw`SELECT actor,event,target,created FROM placee_staff_events ORDER BY id DESC LIMIT 8`,
        this.prisma
          .$queryRaw`SELECT count(*)::int AS failures FROM placee_staff_events WHERE event='failed login' AND created>now()-interval '24 hours'`,
        this.campaigns(),
        this.prisma
          .$queryRaw`SELECT count(distinct p."sellerId")::int AS count FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId" WHERE p."isApproved" AND NOT p."isSuppressed" AND ${eligibleSeller()}`,
        this.prisma
          .$queryRaw`SELECT count(*)::int AS count FROM "CheckoutReceipt" WHERE receipt->'afterSales'->>'status'='Requested'`,
      ]);
    return {
      pendingKyc,
      openTickets,
      pendingProducts,
      totalOrders,
      sales,
      staff,
      events,
      alerts,
      ads,
      sellers,
      returns,
      days,
      updated: new Date(),
    };
  }
  campaigns() {
    return this.prisma.$queryRaw`
      SELECT c.id, c.label, c.expires, c.approved, p.title,
        p."isApproved" AND NOT p."isSuppressed" AND ${eligibleSeller()} AS eligible,
        (SELECT count(*)::int FROM ad_event e WHERE e."campaignId" = c.id AND e.event = 'IMPRESSION') AS impressions,
        (SELECT count(*)::int FROM ad_event e WHERE e."campaignId" = c.id AND e.event = 'CLICK') AS clicks
      FROM "StoreCampaign" c
      JOIN "Product" p ON p.id = c."productId"
      JOIN "BusinessAccount" b ON b.id = p."sellerId"
      JOIN "User" u ON u.id = b."userId"
      WHERE c.kind = 'ad' AND c.expires > now()
      ORDER BY c.expires
    `;
  }
  @Get("ads")
  @Header("Cache-Control", "no-store")
  async getAds(@StaffRequest() req: any) {
    await requireStaff(this.prisma, req, "Ads");
    return this.campaigns();
  }
  @Patch("ads/:id")
  async changeAd(
    @StaffRequest() req: any,
    @Param("id") id: string,
    @Body() body: { approved: boolean },
  ) {
    const user = await requireStaff(this.prisma, req, "Ads", false, "lead");
    if (typeof body?.approved !== "boolean") throw new BadRequestException();
    const changed = await this.prisma
      .$executeRaw`WITH updated AS (UPDATE "StoreCampaign" c SET approved=${body.approved} FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId" WHERE c.id=${id} AND c.kind='ad' AND c.expires>now() AND c."productId"=p.id AND c.approved<>${body.approved} AND (NOT ${body.approved} OR (p."isApproved" AND NOT p."isSuppressed" AND ${eligibleSeller()})) RETURNING c.id) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},${user.email},${body.approved ? "Ad approved" : "Ad paused"},id FROM updated`;
    if (!changed)
      throw new BadRequestException("Campaign unavailable or already changed");
    return { ok: true };
  }

  @Get("audit-logs")
  @Header("Cache-Control", "no-store")
  async getAuditLogs(
    @StaffRequest() req: any,
    @Query("before") before?: string,
    @Query("q") q = "",
    @Query("date") date = "",
    @Query("dept") dept = "",
  ) {
    await requireStaff(this.prisma, req, "Master");
    const cursor =
      before && /^\d{1,18}$/.test(before) ? before : "9223372036854775807";
    return this.prisma
      .$queryRaw`SELECT e.id::text AS id,actor,event,target,created,ip,s.department FROM placee_staff_events e LEFT JOIN placee_staff s ON s.email=e.actor WHERE e.id<${cursor}::bigint AND (${dept}='' OR s.department=${dept}) AND (${date}='' OR to_char(created AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD')=${date}) AND strpos(lower(concat_ws(' ',actor,event,target,ip)),lower(${q}))>0 ORDER BY e.id DESC LIMIT 50`;
  }
  log(req: any, email: string, event: string, target: string) {
    return this.prisma
      .$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${email},${event},${target})`;
  }
  @Get("kyc")
  @Header("Cache-Control", "no-store")
  async getKyc(
    @StaffRequest() req: any,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = await requireStaff(this.prisma, req, "KYC", false, "manage");
    return kycList(this.prisma, actor, query);
  }
  @Header("Cache-Control", "no-store")
  @Patch("kyc/:id")
  async updateKyc(
    @StaffRequest() staffReq: any,
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const actor = await requireStaff(
      this.prisma,
      staffReq,
      "KYC",
      false,
      "manage",
    );
    return kycDecision(
      this.prisma,
      actor,
      token(staffReq),
      ipOf(staffReq),
      id,
      body,
    );
  }

  @Get("tickets")
  @Header("Cache-Control", "no-store")
  async getTickets(@StaffRequest() req: any) {
    const u = await requireStaff(this.prisma, req, "Disputes");
    const owners = await this.owners(u);
    const rows = await this.prisma.supportTicket.findMany({
      where: owners ? { id: { in: owners } } : {},
      include: { user: { select: { name: true, email: true, phone: true } } },
      orderBy: { createdAt: "desc" },
    });
    const redact = (v: string) =>
      v
        .replace(/[^\s@]+@[^\s@]+/g, "[email]")
        .replace(/\+?\d[\d(). -]{6,}\d/g, "[phone]");
    return rows.map((r) => ({
      ...r,
      canAssign: ["Manager", "Super Admin"].includes(u.role),
      canCall: !!r.user.phone,
      user: {
        name: redact(r.user.name),
        email: "***@***",
        phone: r.user.phone ? "******" + r.user.phone.slice(-2) : null,
      },
      subject: redact(r.subject),
      referenceId: redact(r.referenceId),
      category: redact(r.category),
      priority: redact(r.priority),
    }));
  }
  async owners(u: { role: string; email: string; team: string }) {
    if (["Manager", "Super Admin"].includes(u.role)) return null;
    const rows = await this.prisma.$queryRaw<
      { ticket: string }[]
    >`SELECT ticket FROM placee_ticket_owner JOIN placee_staff ON owner=email WHERE department='Support' AND (email=${u.email} OR (${u.role}='Team Leader' AND supervisor=${u.email} AND role='Executive' AND status='Active'))`;
    return rows.map((r) => r.ticket);
  }
  @Post("tickets/:id/assign")
  async assign(
    @StaffRequest() req: any,
    @Param("id") id: string,
    @Body() body: { email: string },
  ) {
    const u = await requireStaff(this.prisma, req, "Disputes", false, "manage");
    const email = String(body.email || "")
      .toLowerCase()
      .trim();
    const changed = await this.prisma
      .$executeRaw`WITH assigned AS (INSERT INTO placee_ticket_owner(ticket,owner) SELECT ${id},email FROM placee_staff WHERE email=${email} AND department='Support' AND status='Active' AND EXISTS(SELECT 1 FROM "SupportTicket" WHERE id=${id}) ON CONFLICT(ticket) DO UPDATE SET owner=EXCLUDED.owner RETURNING owner) INSERT INTO placee_staff_events(ip,actor,event,target) SELECT ${ipOf(req)},${u.email},'Assigned to '||owner,${id} FROM assigned`;
    if (!changed)
      throw new BadRequestException("Choose an active Support employee.");
    return { ok: true };
  }
  @Post("tickets/:id/call")
  async call(@StaffRequest() req: any, @Param("id") id: string) {
    const u = await requireStaff(this.prisma, req, "Disputes");
    const owners = await this.owners(u);
    if (owners && !owners.includes(id)) throw new BadRequestException();
    const t = await this.prisma.supportTicket.findUnique({
      where: { id },
      select: { user: { select: { phone: true } } },
    });
    if (!t?.user.phone) throw new BadRequestException("No phone available");
    const url = process.env.STAFF_CALL_URL,
      key = process.env.STAFF_CALL_TOKEN;
    if (!url?.startsWith("https://") || !key)
      throw new BadRequestException("Call provider is not configured.");
    await this.log(req, u.email, "Call requested", id);
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ agent: u.email, phone: t.user.phone, ticket: id }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
      throw new BadRequestException("Provider declined the call.");
    return { ok: true };
  }
  @Post("tickets")
  async createTicket(
    @StaffRequest() staffReq: any,
    @Body()
    body: {
      name: string;
      email: string;
      platform?: ChannelType;
      subject: string;
      category?: string;
      referenceId?: string;
      priority?: string;
    },
  ) {
    if (!checkRateLimit("ticket:" + ipOf(staffReq), 10)) {
      throw new HttpException("Too many support requests. Retry shortly.", 429);
    }
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 180) : "";
    const subject = typeof body?.subject === "string" ? body.subject.trim().slice(0, 200) : "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new BadRequestException("Enter a valid email address.");
    }
    if (subject.length < 3) {
      throw new BadRequestException("Enter a short ticket subject.");
    }
    const platform: ChannelType = body.platform === "B2B" ? "B2B" : "B2C";
    let user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      user = await this.prisma.user.create({
        data: {
          name: (typeof body.name === "string" ? body.name.trim().slice(0, 80) : "") || "Marketplace User",
          email,
          password: randomUUID(),
          role: platform === "B2B" ? "B2B_BUYER" : "B2C_BUYER",
        },
      });
    }
    return this.prisma.supportTicket.create({
      data: {
        userId: user.id,
        platform,
        referenceId:
          (typeof body.referenceId === "string" ? body.referenceId.trim().slice(0, 80) : "") ||
          `SUP-${Date.now().toString().slice(-5)}`,
        subject,
        category: (typeof body.category === "string" ? body.category.trim().slice(0, 80) : "") || "Help & Support",
        priority: ["Low", "Medium", "High"].includes(String(body.priority)) ? String(body.priority) : "Medium",
        status: "OPEN",
      },
      select: { id: true, referenceId: true, status: true },
    });
  }

  @Patch("tickets/:id")
  async updateTicket(
    @StaffRequest() staffReq: any,
    @Param("id") id: string,
    @Body() body: { status: TicketStatus },
  ) {
    const u = await requireStaff(
      this.prisma,
      staffReq,
      "Disputes",
      false,
      body.status === "RESOLVED" ? "lead" : "read",
    );
    const owners = await this.owners(u);
    if (owners && !owners.includes(id)) throw new BadRequestException();
    const [result] = await this.prisma.$transaction([
      this.prisma.supportTicket.update({
        where: { id },
        data: { status: body.status },
        select: { id: true, status: true },
      }),
      this.log(staffReq, u.email, "Ticket " + body.status, id),
    ]);
    return result;
  }
}
