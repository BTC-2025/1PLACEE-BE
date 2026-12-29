import { staffIdleInterval } from "../admin/session-policy";
import {
  Post,
  BadRequestException,
  Controller,
  Get,
  Patch,
  Param,
  Body,
  Req,
  Res,
  Header,
  ForbiddenException,
  OnModuleInit,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { requireStaff, ipOf, token } from "../admin/access";
import { rfqAdmin, rfqBusiness } from "./rfq";
import { handleBusinessAccounts, initBusinessAccountTables } from "./business-accounts";
import {
  handleB2BMessages,
  handleB2BPreferences,
  initB2BMessagesAndAlertsTables,
} from "./messages-alerts";
type Request = Parameters<typeof requireStaff>[1];
@Controller("b2b")
export class B2BController implements OnModuleInit {
  constructor(private readonly prisma: PrismaService) {}
  async onModuleInit() {
    await initBusinessAccountTables(this.prisma);
    await initB2BMessagesAndAlertsTables(this.prisma);
  }
  @Post("messages")
  @Header("Cache-Control", "no-store")
  async messages(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ) {
    return handleB2BMessages(
      this.prisma,
      req.headers.cookie,
      String((req.headers as Record<string, string | undefined>)["x-local-profile"] || ""),
      body,
    );
  }
  @Post("preferences")
  @Header("Cache-Control", "no-store")
  async preferences(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ) {
    return handleB2BPreferences(
      this.prisma,
      req.headers.cookie,
      String((req.headers as Record<string, string | undefined>)["x-local-profile"] || ""),
      body,
    );
  }
  @Post("accounts")
  @Header("Cache-Control", "no-store")
  async accounts(
    @Req() req: Request,
    @Res({ passthrough: true }) res: { setHeader: (k: string, v: string) => void },
    @Body() body: Record<string, unknown>,
  ) {
    return handleBusinessAccounts(this.prisma, req, res, body);
  }
  @Post("rfq")
  @Header("Cache-Control", "no-store")
  async rfq(
    @Req() req: Request & { socket: { remoteAddress?: string } },
    @Body() body: Record<string, unknown>,
  ) {
    if (
      process.env.NODE_ENV === "production" ||
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress ?? "",
      ) ||
      req.headers.origin !== "http://localhost:3000"
    )
      throw new ForbiddenException("RFQ test access is local only.");
    if (["queue", "issue", "release", "reject"].includes(String(body.action))) {
      const user = await requireStaff(this.prisma, req, "B2B", false, "manage");
      if (
        user.role !== "Super Admin" &&
        (body.action === "issue" || !user.duties?.includes("RFQ review"))
      )
        throw new ForbiddenException();
      return rfqAdmin(
        this.prisma,
        body,
        user.email,
        user.role === "Super Admin",
        ipOf(req),
        token(req),
      );
    }
    return rfqBusiness(this.prisma, body);
  }
  @Get("clients")
  @Header("Cache-Control", "no-store")
  async listCorporateClients(@Req() req: Request) {
    await requireStaff(this.prisma, req, "B2B", false, "manage");
    return this.prisma.businessAccount.findMany({
      select: {
        id: true,
        companyName: true,
        city: true,
        kycStatus: true,
        pricingTier: true,
        creditLimit: true,
        creditUsed: true,
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }
  @Get("rfqs")
  @Header("Cache-Control", "no-store")
  async listRfqs(@Req() req: Request) {
    const user = await requireStaff(this.prisma, req, "B2B", false, "manage");
    if (user.role !== "Super Admin" && !user.duties?.includes("RFQ review"))
      throw new ForbiddenException();
    return this.prisma.rfqRequest.findMany({
      include: { buyer: { select: { id: true, companyName: true } } },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }
  @Patch("clients/:id/credit")
  async updateCreditLimit(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { creditLimit: number },
  ) {
    const user = await requireStaff(this.prisma, req, "Master");
    const limit = body?.creditLimit;
    if (!Number.isInteger(limit) || limit < 0 || limit > 2147483647)
      throw new BadRequestException();
    return this.prisma.$transaction(async (tx) => {
      const [actor] = await tx.$queryRaw<
        { email: string }[]
      >`SELECT email FROM placee_staff WHERE session_hash=${token(req)} AND role='Super Admin' AND status='Active' AND NOT temporary AND expires>now() AND last_activity>now()-${staffIdleInterval()}::interval FOR SHARE`;
      if (!actor) throw new ForbiddenException();
      const [row] = await tx.$queryRaw<
        { id: string; creditLimit: number }[]
      >`UPDATE "BusinessAccount" SET "creditLimit"=${limit} WHERE id=${id} AND "creditUsed"<=${limit} RETURNING id,"creditLimit"`;
      if (!row)
        throw new BadRequestException("Check account and credit already used.");
      await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${user.email},${"Credit limit " + limit},${id})`;
      return row;
    });
  }
}
