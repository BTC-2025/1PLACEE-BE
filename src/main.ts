import { NestFactory } from "@nestjs/core";
import { ValidationPipe } from "@nestjs/common";
import { scopeShopperCookies } from "./modules/shopper-auth";
import { AppModule } from "./app.module";
import { configureCmsUpload } from "./modules/catalog-cms";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureCmsUpload(app);

  app.use((req: { headers: { cookie?: string; origin?: string } }, res: { setHeader: (k: string, v: string) => void }, next: () => void) => {
    if (req.headers.cookie) req.headers.cookie = scopeShopperCookies(req.headers.cookie, req.headers.origin);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=()");
    next();
  });

  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    })
  );

  const origins = (process.env.CORS_ORIGINS || "http://localhost:3000,http://localhost:3003")
    .split(",")
    .map((o) => o.trim());

  app.enableCors({
    origin: origins,
    credentials: true,
  });

  const port = Number(process.env.PORT || 4000);
  if (process.env.NODE_ENV !== "production" && process.env.LOCAL_CATALOG_PUBLISH === "true") {
    await app.listen(port, "127.0.0.1");
  } else {
    await app.listen(port);
  }
  console.log(`1PLACEE-BE running on http://localhost:${port}/api/v1`);
}

bootstrap();

