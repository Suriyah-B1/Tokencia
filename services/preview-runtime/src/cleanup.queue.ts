import { Queue } from 'bullmq';
import { config } from './config';
import { CLEANUP_QUEUE, CLEANUP_JOB, CLEANUP_SCHEDULER_KEY } from './cleanup.types';

export function createCleanupQueue(): Queue {
  return new Queue(CLEANUP_QUEUE, {
    connection: { url: config.redisUrl, maxRetriesPerRequest: null },
    defaultJobOptions: {
      attempts: config.cleanupJobAttempts,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { count: config.cleanupRetentionSuccess },
      removeOnFail: { count: config.cleanupRetentionFailed },
    },
  });
}

/**
 * Registers the repeating job via BullMQ's Job Scheduler API.
 * Idempotent — safe to call on every worker start; the scheduler is keyed by
 * CLEANUP_SCHEDULER_KEY so re-registering updates the existing schedule
 * instead of creating duplicates.
 */
export async function registerRepeatableCleanupJob(queue: Queue): Promise<void> {
  const everyMs = config.cleanupIntervalSeconds * 1000;
  await queue.upsertJobScheduler(
    CLEANUP_SCHEDULER_KEY,
    { every: everyMs },
    { name: CLEANUP_JOB, data: {} },
  );
}