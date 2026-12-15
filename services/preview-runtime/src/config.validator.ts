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
  groqApiKey: string;
  repairEnabled: boolean;
}

const MIN_SECRET_LENGTH = 16;

const NUMERIC_ENV_KEYS = [
  'PORT',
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
];

const VALID_GATE_MODES = ['hybrid', 'strict', 'permissive'] as const;

/**
 * Pure validation of config. Returns errors (fatal in prod) and warnings (always logged).
 * No side effects — safe to call from config.ts and test in isolation.
 */
export function validateConfig(inputs: ValidationInputs): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { isProd, env } = inputs;

  const fail = (msg: string) => (isProd ? errors.push(msg) : warnings.push(msg));

  // --- Secrets ---
  if (inputs.apiToken.length < MIN_SECRET_LENGTH) {
    fail(
      `API_TOKEN must be at least ${MIN_SECRET_LENGTH} characters (currently ${inputs.apiToken.length})`,
    );
  }
  if (inputs.previewTokenSecret.length < MIN_SECRET_LENGTH) {
    fail(
      `PREVIEW_TOKEN_SECRET must be at least ${MIN_SECRET_LENGTH} characters (currently ${inputs.previewTokenSecret.length})`,
    );
  }

  // --- Redis ---
  if (isProd && !inputs.redisUrl) {
    errors.push('REDIS_URL is required in production');
  } else if (inputs.redisUrl && !/^rediss?:\/\//.test(inputs.redisUrl)) {
    fail(
      `REDIS_URL has an unusual scheme (expected redis:// or rediss://): ${inputs.redisUrl.slice(0, 30)}…`,
    );
  }

  // --- Groq (repair loop) ---
  if (isProd && inputs.repairEnabled && !inputs.groqApiKey) {
    errors.push(
      'GROQ_API_KEY is required in production when REPAIR_ENABLED is true (set REPAIR_ENABLED=false to disable repair)',
    );
  }

  // --- PREVIEW_GATE_MODE — only fail if explicitly set to an invalid value ---
  const rawGateMode = (env.PREVIEW_GATE_MODE || '').trim().toLowerCase();
  if (rawGateMode && !(VALID_GATE_MODES as readonly string[]).includes(rawGateMode)) {
    fail(
      `PREVIEW_GATE_MODE="${env.PREVIEW_GATE_MODE}" is invalid (allowed: ${VALID_GATE_MODES.join(', ')})`,
    );
  }

  // --- Numeric env vars — only fail if explicitly set to an invalid value ---
  for (const key of NUMERIC_ENV_KEYS) {
    const raw = env[key];
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      fail(`${key}="${raw}" is not a valid number`);
    }
  }

  return { errors, warnings };
}