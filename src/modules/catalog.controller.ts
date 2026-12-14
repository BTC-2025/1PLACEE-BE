import {
  BadRequestException, Body, CanActivate, Controller, ExecutionContext, ForbiddenException, Get, Header,
  Injectable, NotFoundException, Param, Post, Query, StreamableFile, UploadedFiles,
  UseGuards, UseInterceptors,
} from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import { createHash, randomUUID } from "node:crypto";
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
  @IsOptional() @IsJSON() @MaxLength(10000) specifications?: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(1000000000) inclusivePaise!: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(10000) gstBasisPoints!: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(1000000) stock!: number;
}

type Upload = { buffer: Buffer };

const published = { channel: "B2C", isApproved: true, isSuppressed: false, seller: { user: { isActive: true } } } as const;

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

@Controller("catalog")
export class CatalogController {
  constructor(private readonly prisma: PrismaService) {}

  @Post("b2c/checkout/local")
  @UseGuards(LocalCheckoutGuard)
  async checkout(@Body() body: Record<string, unknown>) {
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
    if (placing && (!/^[a-f0-9-]{36}$/.test(key) || !address.name || !address.street || !address.city ||
        !/^[1-9]\d{5}$/.test(address.pin) || !/^\d{10}$/.test(address.phone)))
      throw new BadRequestException("Enter a complete address, six-digit PIN and ten-digit phone.");

    return this.prisma.$transaction(async tx => {
      if (placing) {
        await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${key}))) AS acquire`;
      }
      if (/^[a-f0-9-]{36}$/.test(key)) {
        const [previous] = await tx.$queryRaw<Array<{receipt:unknown}>>`SELECT receipt FROM "CheckoutReceipt" WHERE id=${key}`;
        if (previous) return previous.receipt;
      }
      const priced = [];
      for (const item of items) {
        const [row] = await tx.$queryRaw<Array<{title:string;stock:number;price:number;gst:number}>>`
          SELECT p.title,p.stock,(p."listingDetails"->>'inclusivePaise')::int AS price,
            (p."listingDetails"->>'gstBasisPoints')::int AS gst
          FROM "Product" p JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId"
          WHERE p.id=${item.id} AND p.channel='B2C' AND p."isApproved" AND NOT p."isSuppressed"
            AND p."listingDetails" IS NOT NULL AND u."isActive" FOR UPDATE OF p`;
        if (!row || row.stock < item.quantity) throw new BadRequestException("A selected item has insufficient stock or is unavailable.");
        priced.push({ ...item, title: row.title, price: row.price, net: Math.round(row.price * 10000 / (10000 + row.gst)) });
      }
      const total = priced.reduce((sum, line) => sum + line.price * line.quantity, 0);
      if (Math.round(total / 100) > 2_147_483_647) throw new BadRequestException("Order total exceeds the limit.");
      const net = priced.reduce((sum, line) => sum + line.net * line.quantity, 0);
      const quote = { items: priced, total, net, gst: total - net, delivery: 0 };
      if (!placing) return quote;
      if (body.expected !== total) throw new BadRequestException("Price changed. Refresh your quote and review the total.");
      const buyer = await tx.user.upsert({ where: {email:"checkout-demo@1placee.invalid"}, update:{},
        create:{ email:"checkout-demo@1placee.invalid",name:"Local checkout buyer",password:randomUUID() } });
      const order = await tx.order.create({ data:{
        buyerId:buyer.id, totalAmount:Math.round(total/100), paymentMode:"DEMO_COD",
        items:{create:priced.map(line=>({productId:line.id,qty:line.quantity,unitPrice:Math.round(line.price/100)}))}
      }, select:{id:true} });
      for (const line of priced) await tx.product.update({where:{id:line.id},data:{stock:{decrement:line.quantity}}});
      const receipt = {...quote,orderId:order.id};
      await tx.$executeRaw`INSERT INTO "CheckoutReceipt" (id,"orderId",address,receipt)
        VALUES (${key},${order.id},${JSON.stringify(address)}::jsonb,${JSON.stringify(receipt)}::jsonb)`;
      return receipt;
    });
  }

  @Post("b2c/local/manage")
  @UseGuards(LocalCatalogPublishGuard)
  async manage(@Body() body: Record<string, unknown>) {
    const scope = { channel: "B2C", seller: { gstin: "LOCAL-CATALOG-DEMO" } } as const;
    if (body.action === "list") {
      return this.prisma.product.findMany({
        where: scope, orderBy: { createdAt: "desc" },
        select: { id: true, title: true, isApproved: true, isSuppressed: true },
      });
    }
    const id = cleanText(body.id, 100);
    const product = await this.prisma.product.findFirst({ where: { ...scope, id }, select: { id: true } });
    if (!product || !id) throw new NotFoundException();
    const target = cleanText(body.target, 100);
    switch (body.action) {
      case "show":
      case "hide":
        await this.prisma.$executeRaw`UPDATE "PurchaseReview" r SET hidden=${body.action === "hide"}
          FROM "OrderItem" i WHERE i.id=r."itemId" AND i."productId"=${id} AND i.id=${target}`;
        break;
      case "approve":
      case "suppress":
        await this.prisma.product.update({ where: { id }, select: {id:true},
          data: { isApproved: body.action === "approve", isSuppressed: body.action === "suppress" } });
        break;
      case "disable":
        await this.prisma.$executeRaw`UPDATE "StoreCampaign" SET approved=false WHERE id=${target} AND "productId"=${id}`;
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
        await this.prisma.$executeRaw`INSERT INTO "StoreCampaign" (id,"productId",kind,label,terms,expires,approved)
          VALUES (${randomUUID()},${id},${kind},${label},${terms},${expires},true)`;
        break;
      }
      case "read": break;
      default: throw new BadRequestException();
    }
    const campaigns = await this.prisma.$queryRaw`SELECT id,kind,label,terms,expires FROM "StoreCampaign"
      WHERE "productId"=${id} AND approved AND expires>now() ORDER BY expires`;
    const reviews = await this.prisma.$queryRaw`SELECT i.id,r.comment,r.stars,r.service,r.hidden FROM "PurchaseReview" r
      JOIN "OrderItem" i ON i.id=r."itemId" WHERE i."productId"=${id} AND submitted IS NOT NULL ORDER BY submitted DESC`;
    return { campaigns, reviews };
  }

  @Get("b2c")
  @Header("Cache-Control", "no-store")
  async list() {
    return this.findListings();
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
        AND r.digest=${digest} AND r.expires>now() AND r.submitted IS NULL`;
    if (!count) throw new ForbiddenException("Invalid, expired or used review code.");
    return { saved: true };
  }

  @Get("b2c/:id/delivery")
  @Header("Cache-Control", "no-store")
  async delivery(@Param("id") id: string, @Query("pin") pin: string) {
    if (typeof pin !== "string" || !/^[1-9]\d{5}$/.test(pin)) throw new BadRequestException("Invalid PIN");
    const [zone] = await this.prisma.$queryRaw<Array<{terms:string}>>`
      SELECT terms FROM "StoreCampaign" WHERE "productId"=${id} AND kind='delivery'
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
      SELECT v.id,v."listingDetails"#>>'{specifications,colour}' AS colour,v.stock
      FROM "Product" p JOIN "Product" v ON p."sellerId"=v."sellerId" AND p.category=v.category
        AND p."listingDetails"->>'brand'=v."listingDetails"->>'brand'
        AND p."listingDetails"#>>'{specifications,family}'=v."listingDetails"#>>'{specifications,family}'
      WHERE p.id=${id} AND v.channel='B2C' AND v."isApproved" AND NOT v."isSuppressed"
        AND btrim(v."listingDetails"#>>'{specifications,family}')<>''
        AND btrim(v."listingDetails"#>>'{specifications,colour}')<>''
      ORDER BY (v.id=p.id) DESC,v.id LIMIT 24`;
    const [ad] = await this.prisma.$queryRaw<Array<{id:string}>>`
      SELECT p.id FROM "StoreCampaign" c JOIN "Product" p ON p.id=c."productId"
      JOIN "BusinessAccount" b ON b.id=p."sellerId" JOIN "User" u ON u.id=b."userId"
      WHERE c.kind='ad' AND c.approved AND c.expires>now() AND p.id<>${id}
        AND p.category=${product.category} AND p.stock>0 AND p.channel='B2C' AND p."isApproved"
        AND NOT p."isSuppressed" AND u."isActive" AND p."listingDetails" IS NOT NULL
      ORDER BY c.expires LIMIT 1`;
    const sponsored = ad ? (await this.findListings(ad.id))[0] : null;
    return { ...product, seller, reviews, offers, variants, sponsored,
      related: related.filter(item => item.id !== sponsored?.id), model: details?.model, highlights, dimensions, presentation: {
      specifications, features, questions, buyerSummary: cleanText(content.buyerSummary, 220), boxContents: cleanText(content.boxContents, 350), warranty: cleanText(content.warranty, 350),
      compatibility: cleanText(content.compatibility, 350), videoUrl: productVideo(content.videoUrl),
      manufacturer: cleanText(content.manufacturer, 120), origin: cleanText(content.origin, 80), care: cleanText(content.care, 350),
    } };
  }

  private async findListings(id: string | null = null, reference?: { id: string; category: string; brand: string | null; inclusivePaise: number }) {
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
      WHERE p.channel = 'B2C' AND p."isApproved" AND NOT p."isSuppressed"
        AND u."isActive" AND p."listingDetails" IS NOT NULL
        AND (${id}::text IS NULL OR p.id = ${id})
        AND (${reference?.id ?? null}::text IS NULL OR (
          p.id <> ${reference?.id ?? null}
          AND p.stock > 0
          AND regexp_replace(lower(btrim(p.category)), '[[:space:]]*>[[:space:]]*', '>', 'g') =
            regexp_replace(lower(btrim(${reference?.category ?? null}::text)), '[[:space:]]*>[[:space:]]*', '>', 'g')
        ))
      ORDER BY
        CASE WHEN ${reference?.id ?? null}::text IS NOT NULL THEN
          (lower(p."listingDetails"->>'brand') = lower(${reference?.brand?.trim() || null}::text))
        END DESC NULLS LAST,
        CASE WHEN ${reference?.id ?? null}::text IS NOT NULL THEN
          abs((p."listingDetails"->>'inclusivePaise')::integer - ${reference?.inclusivePaise ?? null}::integer)
        END ASC NULLS LAST,
        p."createdAt" DESC, p.id DESC LIMIT ${reference ? 6 : 48}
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
    const product = await this.prisma.product.findFirst({
      where: { id, ...published },
      select: { listingDetails: true },
    });
    const details = product?.listingDetails as { images?: Array<{ type: string; data: string }> } | null;
    const image = details?.images?.[Number(index)];
    if (!image) throw new NotFoundException();
    return new StreamableFile(Buffer.from(image.data, "base64"), { type: image.type });
  }

  @Post("b2c")
  @UseGuards(LocalCatalogPublishGuard)
  @UseInterceptors(FilesInterceptor("images", 6, { limits: { fileSize: 2 * 1024 * 1024, fields: 12, fieldSize: 12000 } }))
  async publish(
    @Body() body: PublishProduct,
    @UploadedFiles() files: Upload[],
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
    const images = files.map(({ buffer }) => {
      const jpeg = buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
      const png = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      const webp = buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP";
      if (!jpeg && !png && !webp) throw new BadRequestException("Use JPEG, PNG, or WebP images.");
      return { type: jpeg ? "image/jpeg" : png ? "image/png" : "image/webp", data: buffer.toString("base64") };
    });
    const seller = await this.prisma.businessAccount.upsert({
      where: { gstin: "LOCAL-CATALOG-DEMO" },
      update: {},
      create: {
        gstin: "LOCAL-CATALOG-DEMO", companyName: "Local catalog demo", pan: "LOCAL-DEMO", city: "Local development",
        user: { create: { name: "Local catalog demo", email: "catalog-demo@1placee.invalid", password: randomUUID(), role: "SELLER" } },
      },
      select: { id: true, user: { select: { isActive: true } } },
    });
    if (!seller.user.isActive) throw new ForbiddenException("Local seller account is inactive.");
    const { specifications, ...details } = body;
    const slug = "seller-" + createHash("sha256").update(seller.id + body.requestId).digest("hex");
    return this.prisma.product.upsert({
      where: { slug },
      update: {},
      create: {
        slug, sellerId: seller.id, channel: "B2C", isApproved: true, title: body.title.trim(),
        category: body.category.trim(), stock: body.stock, b2cPrice: Math.round(body.inclusivePaise / 100),
        listingDetails: {
          ...details, description: body.description.trim(), images,
          ...(specifications ? { specifications: JSON.parse(specifications) } : {}),
        },
      },
      select: { id: true, title: true },
    });
  }
}
