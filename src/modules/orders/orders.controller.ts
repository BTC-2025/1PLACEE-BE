import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Req,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";
import { PrismaService } from "../../prisma/prisma.service";
import { ipOf, requireStaff } from "../admin/access";

type StaffReq = Parameters<typeof requireStaff>[1];

@Controller("orders")
export class OrdersController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue("order-dispatch") private readonly dispatchQueue: Queue,
  ) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async listOrders(@Req() req: StaffReq) {
    await requireStaff(this.prisma, req, "Orders", false, "read");
    return this.prisma.order.findMany({
      include: {
        buyer: { select: { id: true, name: true, email: true, role: true } },
        items: { include: { product: { select: { id: true, title: true, slug: true } } } },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }

  @Post()
  async createOrder(
    @Req() req: StaffReq,
    @Body() body: { buyerId: string; totalAmount: number; paymentMode: string },
  ) {
    const staff = await requireStaff(this.prisma, req, "Orders", false, "manage");
    const buyerId = typeof body?.buyerId === "string" ? body.buyerId.trim() : "";
    const paymentMode = typeof body?.paymentMode === "string" ? body.paymentMode.trim().slice(0, 40) : "";
    const totalAmount = Number(body?.totalAmount);
    if (!buyerId || !paymentMode || !Number.isFinite(totalAmount) || totalAmount <= 0 || totalAmount > 100_000_000) {
      throw new BadRequestException("Provide valid buyerId, paymentMode and positive totalAmount.");
    }
    const order = await this.prisma.order.create({
      data: {
        buyerId,
        channel: "B2C",
        totalAmount,
        paymentMode,
        status: "NEW_ORDER",
      },
    });
    await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${staff.email},'Order manual create',${order.id})`;
    await this.dispatchQueue.add("dispatch-notification", {
      orderId: order.id,
      channel: "B2C",
    });
    return order;
  }

  @Patch(":id/send-to-seller")
  async sendToSeller(@Req() req: StaffReq, @Param("id") id: string) {
    const staff = await requireStaff(this.prisma, req, "Orders", false, "lead");
    const updated = await this.prisma.order.update({
      where: { id },
      data: { status: "SENT_TO_SELLER" },
    });
    await this.prisma.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${staff.email},'Order SENT_TO_SELLER',${id})`;
    return updated;
  }
}
