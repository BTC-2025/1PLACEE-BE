import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Job } from "bullmq";

@Processor("order-dispatch")
export class OrderDispatchProcessor extends WorkerHost {
  async process(job: Job<{ orderId: string; channel: string }>): Promise<void> {
    // Async order-to-seller notification & invoice generation pipeline
    console.log(
      `[BullMQ] Processing order dispatch: ${job.data.orderId} (${job.data.channel})`
    );
  }
}

