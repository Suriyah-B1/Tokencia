import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { AppError } from './errors';
import { config } from './config';
import { ApiKeyService } from './api-key.service';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();

    let key = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    if (!key) {
      const auth = typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : '';
      key = auth.replace(/^Bearer\s+/i, '').trim();
    }
    if (!key) {
      throw new AppError('UNAUTHORIZED', 401, 'Missing API key');
    }

    const authenticated = await this.apiKeys.authenticate(key);
    if (!authenticated) {
      throw new AppError('UNAUTHORIZED', 401, 'Invalid API key');
    }

    // Tenant comes from the DB — never from client headers.
    req.tenantId = authenticated.tenantId;
    req.apiKeyId = authenticated.id;
    req.apiKeyPrefix = authenticated.keyPrefix;
    return true;
  }
}

export function signPreviewToken(sessionId: string): string {
  const exp = Math.floor(Date.now() / 1000) + config.previewTokenTtlSeconds;
  const payload = `${sessionId}.${exp}`;
  const sig = createHmac('sha256', config.previewTokenSecret).update(payload).digest('base64url');
  return `${exp}.${sig}`;
}

export function verifyPreviewToken(sessionId: string, token: string): void {
  const [expRaw, sig] = (token || '').split('.');
  const exp = Number(expRaw);
  if (!exp || !sig || exp < Math.floor(Date.now() / 1000)) throw new AppError('TOKEN_EXPIRED', 401, 'Preview token expired');
  const expected = createHmac('sha256', config.previewTokenSecret).update(`${sessionId}.${exp}`).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new AppError('INVALID_TOKEN', 401, 'Invalid preview token');
}

export function validateFiles(files: Record<string, string>): void {
  const entries = Object.entries(files);
  if (entries.length > config.maxFiles) throw new AppError('TOO_MANY_FILES', 400, `Max ${config.maxFiles} files`);
  let total = 0;
  for (const [p, content] of entries) {
    if (!p || p.includes('\0') || p.includes('\\') || p.startsWith('/') || p.split('/').includes('..')) {
      throw new AppError('INVALID_PATH', 400, `Invalid path: ${p}`);
    }
    if (typeof content !== 'string') throw new AppError('INVALID_FILE', 400, `File content must be string: ${p}`);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > config.maxFileBytes) throw new AppError('FILE_TOO_LARGE', 400, `File too large: ${p}`);
    total += bytes;
  }
  if (total > config.maxTotalBytes) throw new AppError('PAYLOAD_TOO_LARGE', 413, 'Total payload too large');
}