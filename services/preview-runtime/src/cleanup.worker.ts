import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { Worker, Queue } from 'bullmq';
import { config } from './config';
import { CleanupProcessor } from './cleanup.processor';
import { createCleanupQueue, registerRepeatableCleanupJob } from './cleanup.queue';
import { CLEANUP_QUEUE } from './cleanup.types';

@Injectable()
export class CleanupWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(CleanupWorker.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;

  constructor(private readonly processor: CleanupProcessor) {}

  async onApplicationBootstrap(): Promise<void> {
    if (config.cleanupMode !== 'bullmq') {
      this.logger.log(
        `cleanup mode is '${config.cleanupMode}' — BullMQ worker will not start ` +
        `(set CLEANUP_MODE=bullmq to enable)`,
      );
      return;
    }
    if (!config.redisUrl) {
      this.logger.error('CLEANUP_MODE=bullmq requires REDIS_URL — worker not started');
      return;
    }

    this.queue = createCleanupQueue();
    await registerRepeatableCleanupJob(this.queue);

    this.worker = new Worker(
      CLEANUP_QUEUE,
      async (job) => {
        this.logger.log(`processing ${job.name} (job ${job.id})`);
        return this.processor.reconcile();
      },
      {
        connection: { url: config.redisUrl, maxRetriesPerRequest: null },
        concurrency: config.cleanupWorkerConcurrency,
      },
    );

    this.worker.on('failed', (job, err) => {
      this.logger.error(`job ${job?.id} failed (${job?.attemptsMade} attempts): ${err?.message || err}`);
    });
    this.worker.on('error', (err) => {
      this.logger.error(`worker error: ${err?.message || err}`);
    });

    this.logger.log(
      `cleanup worker started (interval=${config.cleanupIntervalSeconds}s, ` +
      `concurrency=${config.cleanupWorkerConcurrency}, attempts=${config.cleanupJobAttempts})`,
    );
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`cleanup worker shutting down${signal ? ` (${signal})` : ''}`);
    try {
      if (this.worker) await this.worker.close();
    } catch (e: any) {
      this.logger.warn(`worker close error: ${e?.message || e}`);
    }
    try {
      if (this.queue) await this.queue.close();
    } catch (e: any) {
      this.logger.warn(`queue close error: ${e?.message || e}`);
    }
  }
}
