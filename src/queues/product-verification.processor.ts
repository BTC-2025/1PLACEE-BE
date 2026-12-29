import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Job } from "bullmq";
import { PrismaService } from "../prisma/prisma.service";
import { runAsyncVerificationInspection } from "../modules/catalog-verification";

@Processor("product-verification")
export class ProductVerificationProcessor extends WorkerHost {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async process(job: Job<{ productId: string; revision: number }>) {
    return runAsyncVerificationInspection(
      this.prisma,
      job.data.productId,
      job.data.revision,
    );
  }
}

