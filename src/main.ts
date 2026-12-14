import { NestFactory } from "@nestjs/core";
import { ValidationPipe } from "@nestjs/common";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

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

