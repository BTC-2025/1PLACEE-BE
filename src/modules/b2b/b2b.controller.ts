import { Controller, Get, Patch, Param, Body } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";

@Controller("b2b")
export class B2BController {
  constructor(private readonly prisma: PrismaService) {}

  @Get("clients")
  async listCorporateClients() {
    return this.prisma.businessAccount.findMany({
      include: { user: true },
      orderBy: { createdAt: "desc" },
    });
  }

  @Get("rfqs")
  async listRfqs() {
    return this.prisma.rfqRequest.findMany({
      include: { buyer: true },
      orderBy: { createdAt: "desc" },
    });
  }

  @Patch("clients/:id/credit")
  async updateCreditLimit(
    @Param("id") id: string,
    @Body() body: { creditLimit: number }
  ) {
    return this.prisma.businessAccount.update({
      where: { id },
      data: { creditLimit: body.creditLimit },
    });
  }
}

