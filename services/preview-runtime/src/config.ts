import type { PreviewGateMode } from './validation.types';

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

function int(raw: string | undefined, fallback: number, min = 0): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

export const config = {
  port: Number(process.env.PORT || 3001),
  e2bApiKey: req('E2B_API_KEY'),
  expoToken: req('EXPO_TOKEN'),
  template: process.env.E2B_TEMPLATE || 'expo-preview-v1',
  redisUrl: process.env.REDIS_URL || '',
  apiToken: req('API_TOKEN'),
  previewTokenSecret: req('PREVIEW_TOKEN_SECRET'),
  sessionTtlSeconds: Number(process.env.SESSION_TTL_SECONDS || 1800),
  maxSessionsPerTenant: Number(process.env.MAX_SESSIONS_PER_TENANT || 3),
  maxFiles: Number(process.env.MAX_FILES || 200),
  maxFileBytes: Number(process.env.MAX_FILE_BYTES || 2 * 1024 * 1024),
  maxTotalBytes: Number(process.env.MAX_TOTAL_BYTES || 10 * 1024 * 1024),
  previewTokenTtlSeconds: Number(process.env.PREVIEW_TOKEN_TTL_SECONDS || 600),
  previewGateMode: normalizeGateMode(process.env.PREVIEW_GATE_MODE),
  appDir: '/home/user/app',

  // Graceful shutdown
  shutdownGraceMs: int(process.env.SHUTDOWN_GRACE_MS, 10_000, 1_000),

  // Groq LLM
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqModel: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  groqBaseUrl: process.env.GROQ_BASE_URL || '',
  llmTimeoutMs: int(process.env.LLM_TIMEOUT_MS, 60_000, 1_000),
  llmMaxRetries: int(process.env.LLM_MAX_RETRIES, 3, 0),
  llmMaxOutputTokens: int(process.env.LLM_MAX_OUTPUT_TOKENS, 8192, 256),
  llmMaxConcurrentCalls: int(process.env.LLM_MAX_CONCURRENT_CALLS, 2, 1),

  // Repair loop
  repairMaxAttempts: int(process.env.REPAIR_MAX_ATTEMPTS, 3, 1),
  repairHardMaxAttempts: int(process.env.REPAIR_HARD_MAX_ATTEMPTS, 5, 1),
  repairRollbackDefault: process.env.REPAIR_ROLLBACK_DEFAULT !== 'false',
  repairIncludeLogsDefault: process.env.REPAIR_INCLUDE_LOGS_DEFAULT !== 'false',
  repairMaxFilesInPrompt: int(process.env.REPAIR_MAX_FILES_IN_PROMPT, 10, 1),
  repairMaxFileChars: int(process.env.REPAIR_MAX_FILE_CHARS, 60_000, 1_000),
  repairMaxTotalInputChars: int(process.env.REPAIR_MAX_TOTAL_INPUT_CHARS, 300_000, 10_000),
};

if (!config.groqApiKey && isProd) {
  console.warn('[config] GROQ_API_KEY is not set — POST /sessions/:id/repair will return 503');
}