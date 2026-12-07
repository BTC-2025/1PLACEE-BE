import { Module } from "@nestjs/common";
import { B2BController } from "./b2b.controller";

@Module({
  controllers: [B2BController],
})
export class B2BModule {}

