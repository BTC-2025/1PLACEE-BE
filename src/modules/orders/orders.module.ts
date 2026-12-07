import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { OrdersController } from "./orders.controller";
import { OrderDispatchProcessor } from "../../queues/order-dispatch.processor";

@Module({
  imports: [BullModule.registerQueue({ name: "order-dispatch" })],
  controllers: [OrdersController],
  providers: [OrderDispatchProcessor],
})
export class OrdersModule {}

