export type CleanupMode = 'bullmq' | 'reconciler' | 'disabled';

export interface CleanupJobData {
  triggeredAt?: string;
}

export interface CleanupResult {
  checked: number;
  killed: number;
  untracked: number;
  skipped: number;
  expiredPurged: number;
  errors: string[];
  durationMs: number;
}

export const CLEANUP_QUEUE = 'preview-runtime-cleanup';
export const CLEANUP_JOB = 'reconcile-orphans';
export const CLEANUP_SCHEDULER_KEY = 'reconcile-orphans-recurring';