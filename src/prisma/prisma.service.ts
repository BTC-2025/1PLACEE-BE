import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit() {
    try {
      await this.$connect();
      this.logger.log("Connected to PostgreSQL database.");
    } catch (error) {
      this.logger.warn(
        "PostgreSQL is not running on localhost:5432 yet. Server started without DB connection."
      );
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
