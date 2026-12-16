import { generateApiKey, parseApiKey, hashApiKey, safeEqualHex } from './api-key.util';

describe('api-key.util', () => {
  it('generateApiKey returns well-formed key', () => {
    const { fullKey, prefix, hash } = generateApiKey();
    expect(prefix).toMatch(/^tks_[0-9a-f]{16}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(fullKey.startsWith(prefix + '_')).toBe(true);
    const parsed = parseApiKey(fullKey);
    expect(parsed).toEqual({ prefix, secret: fullKey.slice(prefix.length + 1) });
  });

  it('generateApiKey produces unique keys', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.fullKey).not.toBe(b.fullKey);
    expect(a.prefix).not.toBe(b.prefix);
  });

  it('parseApiKey rejects malformed inputs', () => {
    expect(parseApiKey('')).toBeNull();
    expect(parseApiKey('not-a-key')).toBeNull();
    expect(parseApiKey(null)).toBeNull();
    expect(parseApiKey(undefined)).toBeNull();
    expect(parseApiKey(123)).toBeNull();
    expect(parseApiKey('tks_short_secret')).toBeNull();
    expect(parseApiKey('tks_' + 'a'.repeat(16) + '_short')).toBeNull();
    expect(parseApiKey('xyz_' + 'a'.repeat(16) + '_' + 'b'.repeat(64))).toBeNull();
    expect(parseApiKey('tks_' + 'A'.repeat(16) + '_' + 'b'.repeat(64))).toBeNull();
  });

  it('hashApiKey is deterministic sha-256 hex', () => {
    const h1 = hashApiKey('hello');
    const h2 = hashApiKey('hello');
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('safeEqualHex returns true for equal strings', () => {
    expect(safeEqualHex('abc', 'abc')).toBe(true);
    expect(safeEqualHex('', '')).toBe(true);
  });

  it('safeEqualHex returns false for different strings or lengths', () => {
    expect(safeEqualHex('abc', 'abd')).toBe(false);
    expect(safeEqualHex('abc', 'abcd')).toBe(false);
    expect(safeEqualHex(123 as any, 'abc')).toBe(false);
  });
});