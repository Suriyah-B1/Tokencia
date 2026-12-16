import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export const API_KEY_MARKER = 'tks';
export const API_KEY_PREFIX_HEX_LENGTH = 16;
export const API_KEY_SECRET_HEX_LENGTH = 64;

export interface GeneratedApiKey {
  fullKey: string;
  prefix: string;
  hash: string;
}

export interface ParsedApiKey {
  prefix: string;
  secret: string;
}

export function generateApiKey(): GeneratedApiKey {
  const hex16 = randomBytes(API_KEY_PREFIX_HEX_LENGTH / 2).toString('hex');
  const secret = randomBytes(API_KEY_SECRET_HEX_LENGTH / 2).toString('hex');
  const prefix = `${API_KEY_MARKER}_${hex16}`;
  const fullKey = `${prefix}_${secret}`;
  return { fullKey, prefix, hash: hashApiKey(fullKey) };
}

export function parseApiKey(raw: unknown): ParsedApiKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const parts = trimmed.split('_');
  if (parts.length !== 3) return null;
  const [marker, hex16, secret] = parts;
  if (marker !== API_KEY_MARKER) return null;
  if (hex16.length !== API_KEY_PREFIX_HEX_LENGTH || !/^[0-9a-f]+$/.test(hex16)) return null;
  if (secret.length !== API_KEY_SECRET_HEX_LENGTH || !/^[0-9a-f]+$/.test(secret)) return null;

  return { prefix: `${marker}_${hex16}`, secret };
}

export function hashApiKey(fullKey: string): string {
  return createHash('sha256').update(fullKey, 'utf8').digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}