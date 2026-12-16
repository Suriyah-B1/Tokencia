import { validateConfig, ValidationInputs } from './config.validator';

const base: ValidationInputs = {
  isProd: false,
  env: {},
  previewTokenSecret: 'abcdefghijklmnop', // 16 chars — valid
  redisUrl: '',
  databaseUrl: '',
  groqApiKey: '',
  repairEnabled: true,
};

describe('validateConfig', () => {
  it('dev with valid secret and no redis → no errors, no warnings', () => {
    const r = validateConfig(base);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('prod with all valid settings → no errors', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
      env: { REDIS_URL: 'redis://localhost:6379', GROQ_API_KEY: 'gsk_test' },
    });
    expect(r.errors).toEqual([]);
  });

  it('dev short PREVIEW_TOKEN_SECRET → warning only', () => {
    const r = validateConfig({ ...base, previewTokenSecret: 'short' });
    expect(r.errors).toEqual([]);
    expect(r.warnings.some((w) => w.includes('PREVIEW_TOKEN_SECRET'))).toBe(true);
  });

  it('prod short PREVIEW_TOKEN_SECRET → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      previewTokenSecret: 'short',
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
    });
    expect(r.errors.some((e) => e.includes('PREVIEW_TOKEN_SECRET'))).toBe(true);
  });

  it('prod missing REDIS_URL → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: '',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
    });
    expect(r.errors.some((e) => e.includes('REDIS_URL'))).toBe(true);
  });

  it('prod malformed REDIS_URL → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'http://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
    });
    expect(r.errors.some((e) => e.includes('REDIS_URL') && e.includes('scheme'))).toBe(true);
  });

  it('prod missing GROQ_API_KEY with repair enabled → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: '',
      repairEnabled: true,
    });
    expect(r.errors.some((e) => e.includes('GROQ_API_KEY'))).toBe(true);
  });

  it('prod missing GROQ_API_KEY with repair disabled → no error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: '',
      repairEnabled: false,
    });
    expect(r.errors).toEqual([]);
  });

  it('prod invalid PREVIEW_GATE_MODE → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
      env: { PREVIEW_GATE_MODE: 'bogus' },
    });
    expect(r.errors.some((e) => e.includes('PREVIEW_GATE_MODE'))).toBe(true);
  });

  it('dev invalid PREVIEW_GATE_MODE → warning only', () => {
    const r = validateConfig({ ...base, env: { PREVIEW_GATE_MODE: 'bogus' } });
    expect(r.errors).toEqual([]);
    expect(r.warnings.some((w) => w.includes('PREVIEW_GATE_MODE'))).toBe(true);
  });

  it('prod numeric typo in env → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
      env: { PORT: 'abc' },
    });
    expect(r.errors.some((e) => e.includes('PORT'))).toBe(true);
  });

  it('dev numeric typo in env → warning only', () => {
    const r = validateConfig({ ...base, env: { PORT: 'abc' } });
    expect(r.errors).toEqual([]);
    expect(r.warnings.some((w) => w.includes('PORT'))).toBe(true);
  });

  it('prod invalid CLEANUP_MODE → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
      env: { CLEANUP_MODE: 'bogus' },
    });
    expect(r.errors.some((e) => e.includes('CLEANUP_MODE'))).toBe(true);
  });

  it('dev invalid CLEANUP_MODE → warning only', () => {
    const r = validateConfig({ ...base, env: { CLEANUP_MODE: 'bogus' } });
    expect(r.errors).toEqual([]);
    expect(r.warnings.some((w) => w.includes('CLEANUP_MODE'))).toBe(true);
  });

  it('prod missing DATABASE_URL → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: '',
      groqApiKey: 'gsk_test',
    });
    expect(r.errors.some((e) => e.includes('DATABASE_URL'))).toBe(true);
  });

  it('prod malformed DATABASE_URL → error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'mysql://nope',
      groqApiKey: 'gsk_test',
    });
    expect(r.errors.some((e) => e.includes('DATABASE_URL') && e.includes('scheme'))).toBe(true);
  });

  it('prod valid postgres URL → no error', () => {
    const r = validateConfig({
      ...base,
      isProd: true,
      redisUrl: 'redis://localhost:6379',
      databaseUrl: 'postgres://user:pass@localhost:5432/tokencia',
      groqApiKey: 'gsk_test',
    });
    expect(r.errors).toEqual([]);
  });
});