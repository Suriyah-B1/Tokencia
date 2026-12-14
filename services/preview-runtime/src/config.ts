export const isProd = process.env.NODE_ENV === 'production';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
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
  appDir: '/home/user/app',
};
