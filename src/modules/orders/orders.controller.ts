import { Controller, Get, Post, Body, Param, Patch } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";
import { PrismaService } from "../../prisma/prisma.service";

@Controller("orders")
export class OrdersController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue("order-dispatch") private readonly dispatchQueue: Queue
  ) {}

  @Get()
  async listOrders() {
    return this.prisma.order.findMany({
      include: { buyer: true, items: { include: { product: true } } },
      orderBy: { createdAt: "desc" },
    });
  }

  @Post()
  async createOrder(
    @Body() body: { buyerId: string; totalAmount: number; paymentMode: string }
  ) {
    const order = await this.prisma.order.create({
      data: {
        buyerId: body.buyerId,
        channel: "B2C",
        totalAmount: body.totalAmount,
        paymentMode: body.paymentMode,
        status: "NEW_ORDER",
      },
    });
    await this.dispatchQueue.add("dispatch-notification", {
      orderId: order.id,
      channel: "B2C",
    });
    return order;
  }

  @Patch(":id/send-to-seller")
  async sendToSeller(@Param("id") id: string) {
    return this.prisma.order.update({
      where: { id },
      data: { status: "SENT_TO_SELLER" },
    });
  }
}

