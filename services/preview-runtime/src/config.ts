import type { PreviewGateMode } from './validation.types';
import type { CleanupMode } from './cleanup.types';
import { validateConfig } from './config.validator';

export const isProd = process.env.NODE_ENV === 'production';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function normalizeGateMode(raw: string | undefined): PreviewGateMode {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'hybrid' || v === 'strict' || v === 'permissive') return v;
  if (v) console.warn(`[config] unknown PREVIEW_GATE_MODE="${raw}" — defaulting to "hybrid"`);
  return 'hybrid';
}

function resolveCleanupMode(raw: string | undefined, hasRedis: boolean): CleanupMode {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'bullmq' || v === 'reconciler' || v === 'disabled') return v;
  if (isProd && hasRedis) return 'bullmq';
  return 'reconciler';
}

function int(raw: string | undefined, fallback: number, min = 0): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

function bool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return fallback;
}

const previewTokenSecret = req('PREVIEW_TOKEN_SECRET');
const groqApiKey = process.env.GROQ_API_KEY || '';
const redisUrl = process.env.REDIS_URL || '';
const databaseUrl = process.env.DATABASE_URL || '';

export const config = {
  port: Number(process.env.PORT || 3001),
  e2bApiKey: req('E2B_API_KEY'),
  expoToken: req('EXPO_TOKEN'),
  template: process.env.E2B_TEMPLATE || 'expo-preview-v1',
  redisUrl,
  databaseUrl,
  dbPoolMax: int(process.env.DB_POOL_MAX, 10, 1),
  previewTokenSecret,
  sessionTtlSeconds: Number(process.env.SESSION_TTL_SECONDS || 1800),
  maxSessionsPerTenant: Number(process.env.MAX_SESSIONS_PER_TENANT || 3),
  maxFiles: Number(process.env.MAX_FILES || 200),
  maxFileBytes: Number(process.env.MAX_FILE_BYTES || 2 * 1024 * 1024),
  maxTotalBytes: Number(process.env.MAX_TOTAL_BYTES || 10 * 1024 * 1024),
  previewTokenTtlSeconds: Number(process.env.PREVIEW_TOKEN_TTL_SECONDS || 600),
  previewGateMode: normalizeGateMode(process.env.PREVIEW_GATE_MODE),
  appDir: '/home/user/app',

  shutdownGraceMs: int(process.env.SHUTDOWN_GRACE_MS, 10_000, 1_000),

  groqApiKey,
  groqModel: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  groqBaseUrl: process.env.GROQ_BASE_URL || '',
  llmTimeoutMs: int(process.env.LLM_TIMEOUT_MS, 60_000, 1_000),
  llmMaxRetries: int(process.env.LLM_MAX_RETRIES, 3, 0),
  llmMaxOutputTokens: int(process.env.LLM_MAX_OUTPUT_TOKENS, 8192, 256),
  llmMaxConcurrentCalls: int(process.env.LLM_MAX_CONCURRENT_CALLS, 2, 1),

  repairEnabled: bool(process.env.REPAIR_ENABLED, true),
  repairMaxAttempts: int(process.env.REPAIR_MAX_ATTEMPTS, 3, 1),
  repairHardMaxAttempts: int(process.env.REPAIR_HARD_MAX_ATTEMPTS, 5, 1),
  repairRollbackDefault: process.env.REPAIR_ROLLBACK_DEFAULT !== 'false',
  repairIncludeLogsDefault: process.env.REPAIR_INCLUDE_LOGS_DEFAULT !== 'false',
  repairMaxFilesInPrompt: int(process.env.REPAIR_MAX_FILES_IN_PROMPT, 10, 1),
  repairMaxFileChars: int(process.env.REPAIR_MAX_FILE_CHARS, 60_000, 1_000),
  repairMaxTotalInputChars: int(process.env.REPAIR_MAX_TOTAL_INPUT_CHARS, 300_000, 10_000),

  // ─── Session mutation locks (5e) ───────────────────────────────────────
  // TTL INVARIANT — see LockService docblock:
  //   repairLockTtlMs > (CONNECT_RETRIES * CONNECT_BACKOFF_MS)
  //                   + initialValidateMs
  //                   + repairHardMaxAttempts * (budgetCheck + collectFiles
  //                                              + llmCall + apply + validate)
  //                   + postRollbackValidateMs
  //
  // With defaults (5 attempts, llmTimeoutMs=60s, tsc ~10s/run) worst-case
  // wall-clock is ~5 min. 600s covers it with margin. If you raise
  // repairHardMaxAttempts, use a slower model, or grow repo size, re-verify
  // this invariant before shipping — an early expiry lets a second replica
  // acquire the lock while the first is still working, defeating the mutex.
  //
  // validateLockTtlMs is shorter: single tsc run + sandbox connect overhead
  // (~60s worst case). 90s covers it.
  repairLockTtlMs: int(process.env.REPAIR_LOCK_TTL_MS, 600_000, 1_000),
  validateLockTtlMs: int(process.env.VALIDATE_LOCK_TTL_MS, 90_000, 1_000),

  cleanupMode: resolveCleanupMode(process.env.CLEANUP_MODE, Boolean(redisUrl)),
  cleanupIntervalSeconds: int(process.env.CLEANUP_INTERVAL_SECONDS, 60, 5),
  cleanupWorkerConcurrency: int(process.env.CLEANUP_WORKER_CONCURRENCY, 1, 1),
  cleanupJobAttempts: int(process.env.CLEANUP_JOB_ATTEMPTS, 3, 1),
  cleanupRetentionSuccess: int(process.env.CLEANUP_RETENTION_SUCCESS, 50, 1),
  cleanupRetentionFailed: int(process.env.CLEANUP_RETENTION_FAILED, 100, 1),

  // Rate limits + token budgets (5d)
  maxSessionsPerHourPerTenant: int(process.env.MAX_SESSIONS_PER_HOUR_PER_TENANT, 30, 1),
  maxRepairsPerHourPerTenant: int(process.env.MAX_REPAIRS_PER_HOUR_PER_TENANT, 10, 1),
  maxRequestsPerMinutePerTenant: int(process.env.MAX_REQUESTS_PER_MINUTE_PER_TENANT, 120, 1),
  maxTokensPerDayPerTenant: int(process.env.MAX_TOKENS_PER_DAY_PER_TENANT, 500_000, 1000),
};

const validation = validateConfig({
  isProd,
  env: process.env as Record<string, string | undefined>,
  previewTokenSecret: config.previewTokenSecret,
  redisUrl: config.redisUrl,
  databaseUrl: config.databaseUrl,
  groqApiKey: config.groqApiKey,
  repairEnabled: config.repairEnabled,
});

for (const w of validation.warnings) console.warn(`[config] ${w}`);
if (validation.errors.length > 0) {
  for (const e of validation.errors) console.error(`[config] FATAL: ${e}`);
  if (isProd) {
    throw new Error(
      `Invalid configuration in production (${validation.errors.length} error(s)) — see logs above`,
    );
  }
}