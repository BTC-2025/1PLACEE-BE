import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { BullModule } from "@nestjs/bullmq";
import { PrismaModule } from "./prisma/prisma.module";
import { RedisModule } from "./redis/redis.module";
import { OrdersModule } from "./modules/orders/orders.module";
import { B2BModule } from "./modules/b2b/b2b.module";
import { AdminModule } from "./modules/admin/admin.module";
import { CatalogController } from "./modules/catalog.controller";
import { ProductVerificationProcessor } from "./queues/product-verification.processor";

@Module({
  controllers: [CatalogController],
  providers: [ProductVerificationProcessor],
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    BullModule.forRoot({
      connection: {
        host: process.env.REDIS_HOST || "127.0.0.1",
        port: Number(process.env.REDIS_PORT || 6379),
      },
    }),
    BullModule.registerQueue({ name: "product-verification" }),
    PrismaModule,
    RedisModule,
    OrdersModule,
    B2BModule,
    AdminModule,
  ],
})
export class AppModule {}

