export interface ConfigValidationResult {
  errors: string[];
  warnings: string[];
}

export interface ValidationInputs {
  isProd: boolean;
  env: Record<string, string | undefined>;
  previewTokenSecret: string;
  redisUrl: string;
  databaseUrl: string;
  groqApiKey: string;
  repairEnabled: boolean;
  /**
   * Optional — pass config.repairLockTtlMs so validator can check the
   * TTL invariant. Absent → no lock-TTL-specific warnings emitted.
   */
  repairLockTtlMs?: number;
  /** Optional — pass config.validateLockTtlMs. */
  validateLockTtlMs?: number;
}

const MIN_SECRET_LENGTH = 16;

/**
 * Advisory floors for lock TTLs. Below these, a slow operation can expire
 * the lock mid-work and let a second replica acquire it — the exact race
 * the lock exists to prevent. Treated as warnings, not errors, because the
 * true floor depends on runtime behavior (model latency, repo size) that
 * config validation cannot fully know.
 */
const MIN_REPAIR_LOCK_TTL_MS = 120_000;
const MIN_VALIDATE_LOCK_TTL_MS = 30_000;

const NUMERIC_ENV_KEYS = [
  'PORT',
  'DB_POOL_MAX',
  'SESSION_TTL_SECONDS',
  'MAX_SESSIONS_PER_TENANT',
  'MAX_FILES',
  'MAX_FILE_BYTES',
  'MAX_TOTAL_BYTES',
  'PREVIEW_TOKEN_TTL_SECONDS',
  'SHUTDOWN_GRACE_MS',
  'LLM_TIMEOUT_MS',
  'LLM_MAX_RETRIES',
  'LLM_MAX_OUTPUT_TOKENS',
  'LLM_MAX_CONCURRENT_CALLS',
  'REPAIR_MAX_ATTEMPTS',
  'REPAIR_HARD_MAX_ATTEMPTS',
  'REPAIR_MAX_FILES_IN_PROMPT',
  'REPAIR_MAX_FILE_CHARS',
  'REPAIR_MAX_TOTAL_INPUT_CHARS',
  // 5e lock TTLs
  'REPAIR_LOCK_TTL_MS',
  'VALIDATE_LOCK_TTL_MS',
  'CLEANUP_INTERVAL_SECONDS',
  'CLEANUP_WORKER_CONCURRENCY',
  'CLEANUP_JOB_ATTEMPTS',
  'CLEANUP_RETENTION_SUCCESS',
  'CLEANUP_RETENTION_FAILED',
  'MAX_SESSIONS_PER_HOUR_PER_TENANT',
  'MAX_REPAIRS_PER_HOUR_PER_TENANT',
  'MAX_REQUESTS_PER_MINUTE_PER_TENANT',
  'MAX_TOKENS_PER_DAY_PER_TENANT',
];

const VALID_GATE_MODES = ['hybrid', 'strict', 'permissive'] as const;
const VALID_CLEANUP_MODES = ['bullmq', 'reconciler', 'disabled'] as const;

export function validateConfig(inputs: ValidationInputs): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { isProd, env } = inputs;
  const fail = (msg: string) => (isProd ? errors.push(msg) : warnings.push(msg));

  if (inputs.previewTokenSecret.length < MIN_SECRET_LENGTH) {
    fail(
      `PREVIEW_TOKEN_SECRET must be at least ${MIN_SECRET_LENGTH} characters ` +
        `(currently ${inputs.previewTokenSecret.length})`,
    );
  }

  if (isProd && !inputs.redisUrl) {
    errors.push('REDIS_URL is required in production');
  } else if (inputs.redisUrl && !/^rediss?:\/\//.test(inputs.redisUrl)) {
    fail(
      `REDIS_URL has an unusual scheme (expected redis:// or rediss://): ` +
        `${inputs.redisUrl.slice(0, 30)}…`,
    );
  }

  if (isProd && !inputs.databaseUrl) {
    errors.push('DATABASE_URL is required in production');
  } else if (inputs.databaseUrl && !/^postgres(ql)?:\/\//.test(inputs.databaseUrl)) {
    fail(
      `DATABASE_URL has an unusual scheme (expected postgres:// or postgresql://): ` +
        `${inputs.databaseUrl.slice(0, 30)}…`,
    );
  }

  if (isProd && inputs.repairEnabled && !inputs.groqApiKey) {
    errors.push(
      'GROQ_API_KEY is required in production when REPAIR_ENABLED is true ' +
        '(set REPAIR_ENABLED=false to disable repair)',
    );
  }

  const rawGateMode = (env.PREVIEW_GATE_MODE || '').trim().toLowerCase();
  if (rawGateMode && !(VALID_GATE_MODES as readonly string[]).includes(rawGateMode)) {
    fail(
      `PREVIEW_GATE_MODE="${env.PREVIEW_GATE_MODE}" is invalid ` +
        `(allowed: ${VALID_GATE_MODES.join(', ')})`,
    );
  }

  const rawCleanupMode = (env.CLEANUP_MODE || '').trim().toLowerCase();
  if (rawCleanupMode && !(VALID_CLEANUP_MODES as readonly string[]).includes(rawCleanupMode)) {
    fail(
      `CLEANUP_MODE="${env.CLEANUP_MODE}" is invalid ` +
        `(allowed: ${VALID_CLEANUP_MODES.join(', ')})`,
    );
  }

  for (const key of NUMERIC_ENV_KEYS) {
    const raw = env[key];
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) fail(`${key}="${raw}" is not a valid number`);
  }

  // ─── 5e lock TTL invariant ──────────────────────────────────────────────
  // Advisory: warn (not error) when a lock TTL is below the safe floor.
  // An expiry mid-work lets a second replica acquire the lock while the
  // first is still working, defeating the mutex. The true floor depends
  // on model latency + repo size, so operators get a warning rather than
  // a startup block.
  if (
    inputs.repairLockTtlMs !== undefined &&
    Number.isFinite(inputs.repairLockTtlMs) &&
    inputs.repairLockTtlMs < MIN_REPAIR_LOCK_TTL_MS
  ) {
    warnings.push(
      `REPAIR_LOCK_TTL_MS=${inputs.repairLockTtlMs}ms is below the safe floor ` +
        `(${MIN_REPAIR_LOCK_TTL_MS}ms) — a slow repair may expire the lock mid-work ` +
        `and let a second replica acquire it concurrently`,
    );
  }

  if (
    inputs.validateLockTtlMs !== undefined &&
    Number.isFinite(inputs.validateLockTtlMs) &&
    inputs.validateLockTtlMs < MIN_VALIDATE_LOCK_TTL_MS
  ) {
    warnings.push(
      `VALIDATE_LOCK_TTL_MS=${inputs.validateLockTtlMs}ms is below the safe floor ` +
        `(${MIN_VALIDATE_LOCK_TTL_MS}ms) — a slow tsc run may expire the lock mid-work`,
    );
  }

  // Cross-check: repairHardMaxAttempts must be >= repairMaxAttempts so
  // the clamp in RepairService does not silently reduce the configured default.
  const rawHardMax = env.REPAIR_HARD_MAX_ATTEMPTS;
  const rawMax = env.REPAIR_MAX_ATTEMPTS;
  if (rawHardMax !== undefined && rawMax !== undefined) {
    const hardMax = Number(rawHardMax);
    const max = Number(rawMax);
    if (Number.isFinite(hardMax) && Number.isFinite(max) && hardMax < max) {
      warnings.push(
        `REPAIR_HARD_MAX_ATTEMPTS=${hardMax} is less than REPAIR_MAX_ATTEMPTS=${max} — ` +
          `the hard cap will clamp the default at runtime`,
      );
    }
  }

  return { errors, warnings };
}