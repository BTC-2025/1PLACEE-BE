import { Controller, Get, Post, Patch, Param, Body } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { ChannelType, KycStatus, TicketStatus } from "@prisma/client";

@Controller("admin")
export class AdminController {
  constructor(private readonly prisma: PrismaService) {}

  @Get("overview")
  async getOverview() {
    const [pendingKyc, openTickets, pendingProducts, totalOrders] = await Promise.all([
      this.prisma.businessAccount.count({ where: { kycStatus: "PENDING" } }),
      this.prisma.supportTicket.count({ where: { status: { not: "RESOLVED" } } }),
      this.prisma.product.count({ where: { isApproved: false, isSuppressed: false } }),
      this.prisma.order.count(),
    ]);
    return { pendingKyc, openTickets, pendingProducts, totalOrders };
  }

  @Get("audit-logs")
  async getAuditLogs() {
    return this.prisma.auditLog.findMany({
      include: { staff: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }

  @Patch("kyc/:id")
  async updateKyc(
    @Param("id") id: string,
    @Body() body: { status: KycStatus }
  ) {
    return this.prisma.businessAccount.update({
      where: { id },
      data: { kycStatus: body.status },
    });
  }

  @Get("tickets")
  async getTickets() {
    return this.prisma.supportTicket.findMany({
      include: { user: true },
      orderBy: { createdAt: "desc" },
    });
  }

  @Post("tickets")
  async createTicket(
    @Body()
    body: {
      name: string;
      email: string;
      platform?: ChannelType;
      subject: string;
      category?: string;
      referenceId?: string;
      priority?: string;
    }
  ) {
    const email = body.email?.trim() || "guest@1placee.com";
    let user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      user = await this.prisma.user.create({
        data: {
          name: body.name?.trim() || "Marketplace User",
          email,
          password: "guest-user",
          role: body.platform === "B2B" ? "B2B_BUYER" : "B2C_BUYER",
        },
      });
    }
    return this.prisma.supportTicket.create({
      data: {
        userId: user.id,
        platform: body.platform || "B2C",
        referenceId: body.referenceId || `SUP-${Date.now().toString().slice(-5)}`,
        subject: body.subject,
        category: body.category || "Help & Support",
        priority: body.priority || "Medium",
        status: "OPEN",
      },
      include: { user: true },
    });
  }

  @Patch("tickets/:id")
  async updateTicket(
    @Param("id") id: string,
    @Body() body: { status: TicketStatus }
  ) {
    return this.prisma.supportTicket.update({
      where: { id },
      data: { status: body.status },
    });
  }
}

