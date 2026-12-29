import { TimeController } from "./time";
import { DocumentsController } from "./documents";
import { AccessController } from "./access";
import { Module } from "@nestjs/common";
import { AdminController } from "./admin.controller";

@Module({
  controllers: [
    TimeController,
    AdminController,
    AccessController,
    DocumentsController,
  ],
})
export class AdminModule {}
