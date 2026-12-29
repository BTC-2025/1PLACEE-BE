import {
  BadRequestException,
  Body,
  CanActivate,
  ConflictException,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Header,
  Injectable,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { requireStaff, ipOf } from "./access";

const kinds = [
  "Signed offer",
  "Joining form",
  "Qualification certificate",
  "Experience letter",
  "Policy acknowledgement",
];
type Actor = Awaited<ReturnType<typeof requireStaff>>;
type StaffRequest = Parameters<typeof requireStaff>[1] & {
  actor: Actor;
  employee: number;
  own: boolean;
};
type Upload = { originalname: string; mimetype: string; buffer: Buffer };
function key() {
  const value = process.env.HR_DOCUMENT_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(value))
    throw new ServiceUnavailableException("Document storage key unavailable");
  return Buffer.from(value, "hex");
}
function seal(raw: Buffer, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(raw), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}
function unseal(data: Buffer, context: string) {
  const cipher = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
}
function extension(file?: Upload) {
  if (file?.buffer?.length && file.buffer.length <= 2 * 1024 * 1024) {
    const buf = file.buffer;
    const ext = file.originalname.split(".").pop()?.toLowerCase();
    if (
      ext === "pdf" &&
      file.mimetype === "application/pdf" &&
      buf.subarray(0, 5).toString() === "%PDF-" &&
      buf.subarray(-100).toString().trimEnd().endsWith("%%EOF")
    )
      return "pdf";
    if (
      ext === "png" &&
      file.mimetype === "image/png" &&
      buf.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      buf.subarray(-8).toString("hex") === "49454e44ae426082"
    )
      return "png";
    if (
      (ext === "jpg" || ext === "jpeg") &&
      file.mimetype === "image/jpeg" &&
      buf.subarray(0, 3).toString("hex") === "ffd8ff" &&
      buf.subarray(-2).toString("hex") === "ffd9"
    )
      return "jpg";
  }
  throw new BadRequestException("Choose a PDF, JPEG or PNG up to 2 MB.");
}
@Injectable()
export class DocumentGuard implements CanActivate {
  constructor(private db: PrismaService) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx
      .switchToHttp()
      .getRequest<
        StaffRequest & { params: { employee: string }; method: string }
      >();
    if (req.method !== "GET" && !req.headers.origin) return false;
    const actor = await requireStaff(this.db, req, "");
    const id = Number(req.params.employee);
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return false;
    const own = id === actor.employeeId;
    const root = actor.role === "Super Admin";
    if (
      !own &&
      !root &&
      !(
        actor.department === "HR" &&
        !actor.tasksOnly &&
        actor.role === "Manager" &&
        !actor.limited &&
        actor.duties?.includes("Onboarding")
      )
    )
      return false;
    const [target] = await this.db.$queryRaw<
      { role: string }[]
    >`SELECT role FROM placee_staff WHERE staff_no=${id} AND status<>'Deleted'`;
    if (!target || (!own && !root && target.role === "Super Admin"))
      return false;
    Object.assign(req, { actor, employee: id, own });
    return true;
  }
}
@Controller("admin/documents/:employee")
@UseGuards(DocumentGuard)
export class DocumentsController {
  constructor(private db: PrismaService) {}
  @Get()
  @Header("Cache-Control", "no-store")
  async list(@Req() req: StaffRequest) {
    const rows = await this.db
      .$queryRaw`SELECT kind,stage,note,version,updated,extension FROM staff_documents WHERE employee=${req.employee} ORDER BY kind`;
    return { rows, kinds, own: req.own };
  }
  @Post(":kind/upload")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 2097152, files: 1, fields: 1, parts: 3 },
    }),
  )
  async upload(
    @Req() req: StaffRequest,
    @Param("kind") kind: string,
    @UploadedFile() file: Upload,
    @Body("version") version: string,
  ) {
    if (!req.own) throw new ForbiddenException();
    const ext = extension(file);
    return this.change(
      req,
      kind,
      Number(version),
      "Submitted",
      "",
      seal(file.buffer, req.employee + "/" + kind),
      ext,
    );
  }
  @Post(":kind")
  async review(
    @Req() req: StaffRequest,
    @Param("kind") kind: string,
    @Body() body: { version: number; stage: string; note?: string },
  ) {
    if (req.own) throw new ForbiddenException();
    if (!["Requested", "Approved", "Resubmit"].includes(body.stage))
      throw new BadRequestException();
    const note =
      body.stage === "Resubmit" ? String(body.note || "").trim() : "";
    if (body.stage === "Resubmit" && (!note || note.length > 240))
      throw new BadRequestException("Enter a reason up to 240 characters.");
    return this.change(req, kind, body.version, body.stage, note);
  }
  private async change(
    req: StaffRequest,
    kind: string,
    version: number,
    stage: string,
    note: string,
    data?: Buffer,
    ext?: string,
  ) {
    if (
      !kinds.includes(kind) ||
      !Number.isSafeInteger(version) ||
      version < 0 ||
      version > 2147483646
    )
      throw new BadRequestException();
    const id = req.employee;
    await this.db.$transaction(async (tx) => {
      const n =
        stage === "Requested"
          ? await tx.$executeRaw`INSERT INTO staff_documents(employee,kind) VALUES(${id},${kind}) ON CONFLICT DO NOTHING`
          : data
            ? await tx.$executeRaw`UPDATE staff_documents SET content=${data},extension=${ext},stage='Submitted',note='',updated=now(),version=version+1 WHERE employee=${id} AND kind=${kind} AND version=${version} AND stage IN ('Requested','Resubmit')`
            : await tx.$executeRaw`UPDATE staff_documents SET stage=${stage},note=${note},updated=now(),version=version+1 WHERE employee=${id} AND kind=${kind} AND version=${version} AND stage='Submitted'`;
      if (!n)
        throw new ConflictException("Document changed. Refresh and try again.");
      await tx.$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${req.actor.email},${"HR / " + kind + " / " + stage},${"PL-" + id})`;
    });
    return { ok: true };
  }
  @Get(":kind/download")
  @Header("Cache-Control", "no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async download(@Req() req: StaffRequest, @Param("kind") kind: string) {
    const [row] = await this.db.$queryRaw<
      { content: Buffer; extension: string; version: number }[]
    >`SELECT content,extension,version FROM staff_documents WHERE employee=${req.employee} AND kind=${kind} AND content IS NOT NULL`;
    if (!row) throw new BadRequestException("No upload available.");
    const raw = unseal(Buffer.from(row.content), req.employee + "/" + kind);
    await this.db
      .$executeRaw`INSERT INTO placee_staff_events(ip,actor,event,target) VALUES(${ipOf(req)},${req.actor.email},${"HR download / " + kind + " v" + row.version},${"PL-" + req.employee})`;
    return new StreamableFile(raw, {
      type: "application/octet-stream",
      disposition:
        'attachment; filename="PL-' +
        req.employee +
        "-document." +
        row.extension +
        '"',
    });
  }
}
