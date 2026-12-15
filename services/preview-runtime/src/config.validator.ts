export interface ConfigValidationResult {
  errors: string[];
  warnings: string[];
}

export interface ValidationInputs {
  isProd: boolean;
  env: Record<string, string | undefined>;
  apiToken: string;
  previewTokenSecret: string;
  redisUrl: string;
  databaseUrl: string;
  groqApiKey: string;
  repairEnabled: boolean;
}

const MIN_SECRET_LENGTH = 16;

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
  'CLEANUP_INTERVAL_SECONDS',
  'CLEANUP_WORKER_CONCURRENCY',
  'CLEANUP_JOB_ATTEMPTS',
  'CLEANUP_RETENTION_SUCCESS',
  'CLEANUP_RETENTION_FAILED',
];

const VALID_GATE_MODES = ['hybrid', 'strict', 'permissive'] as const;
const VALID_CLEANUP_MODES = ['bullmq', 'reconciler', 'disabled'] as const;

export function validateConfig(inputs: ValidationInputs): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { isProd, env } = inputs;
  const fail = (msg: string) => (isProd ? errors.push(msg) : warnings.push(msg));

  if (inputs.apiToken.length < MIN_SECRET_LENGTH) {
    fail(`API_TOKEN must be at least ${MIN_SECRET_LENGTH} characters (currently ${inputs.apiToken.length})`);
  }
  if (inputs.previewTokenSecret.length < MIN_SECRET_LENGTH) {
    fail(`PREVIEW_TOKEN_SECRET must be at least ${MIN_SECRET_LENGTH} characters (currently ${inputs.previewTokenSecret.length})`);
  }

  if (isProd && !inputs.redisUrl) {
    errors.push('REDIS_URL is required in production');
  } else if (inputs.redisUrl && !/^rediss?:\/\//.test(inputs.redisUrl)) {
    fail(`REDIS_URL has an unusual scheme (expected redis:// or rediss://): ${inputs.redisUrl.slice(0, 30)}…`);
  }

  if (isProd && !inputs.databaseUrl) {
    errors.push('DATABASE_URL is required in production');
  } else if (inputs.databaseUrl && !/^postgres(ql)?:\/\//.test(inputs.databaseUrl)) {
    fail(`DATABASE_URL has an unusual scheme (expected postgres:// or postgresql://): ${inputs.databaseUrl.slice(0, 30)}…`);
  }

  if (isProd && inputs.repairEnabled && !inputs.groqApiKey) {
    errors.push('GROQ_API_KEY is required in production when REPAIR_ENABLED is true (set REPAIR_ENABLED=false to disable repair)');
  }

  const rawGateMode = (env.PREVIEW_GATE_MODE || '').trim().toLowerCase();
  if (rawGateMode && !(VALID_GATE_MODES as readonly string[]).includes(rawGateMode)) {
    fail(`PREVIEW_GATE_MODE="${env.PREVIEW_GATE_MODE}" is invalid (allowed: ${VALID_GATE_MODES.join(', ')})`);
  }

  const rawCleanupMode = (env.CLEANUP_MODE || '').trim().toLowerCase();
  if (rawCleanupMode && !(VALID_CLEANUP_MODES as readonly string[]).includes(rawCleanupMode)) {
    fail(`CLEANUP_MODE="${env.CLEANUP_MODE}" is invalid (allowed: ${VALID_CLEANUP_MODES.join(', ')})`);
  }

  for (const key of NUMERIC_ENV_KEYS) {
    const raw = env[key];
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) fail(`${key}="${raw}" is not a valid number`);
  }

  return { errors, warnings };
}