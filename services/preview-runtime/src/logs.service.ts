import { Injectable, Logger } from '@nestjs/common';
import { Sandbox } from 'e2b';
import { SessionStore } from './session.store';
import { config } from './config';
import { AppError } from './errors';
import { parseLogErrors, redactSecrets, stripAnsi } from './log-parser';

const MAX_RESPONSE_BYTES = 512 * 1024; // 512 KB hard cap

@Injectable()
export class LogsService {
  private readonly logger = new Logger(LogsService.name);

  constructor(private readonly store: SessionStore) {}

  async getLogs(tenantId: string, sessionId: string, tailRaw?: string, sinceLineRaw?: string) {
    const session = await this.store.get(sessionId);
    if (!session || session.tenantId !== tenantId) {
      throw new AppError('NOT_FOUND', 404, 'session not found');
    }
    if (!session.sandboxId) {
      throw new AppError('SANDBOX_NOT_READY', 409, 'sandbox has not been created yet', true);
    }

    const tail = this.clampInt(tailRaw, 10, 500, 200);
    const sinceLine = this.clampInt(sinceLineRaw, 0, 100_000, 0);

    let raw = '';
    try {
      const sbx = await Sandbox.connect(session.sandboxId, { apiKey: config.e2bApiKey });
      // tail is a validated integer ? safe to interpolate
      const cmd = `tail -n ${tail} /tmp/expo.log 2>/dev/null || true`;
      const res = await sbx.commands.run(cmd, { timeoutMs: 10_000 });
      raw = res.stdout || '';
    } catch (e: any) {
      const msg = String(e?.message || e);
      this.logger.warn(`[${sessionId}] log fetch failed: ${msg}`);
      if (/not found|paused|expired|404/i.test(msg)) {
        throw new AppError('SANDBOX_UNAVAILABLE', 410, 'sandbox is no longer available; create a new session', true);
      }
      throw new AppError('LOG_FETCH_FAILED', 502, 'could not read sandbox logs', true);
    }

    const clean = redactSecrets(stripAnsi(raw));
    let lines = clean.split(/\r?\n/).filter((l) => l.length > 0);

    let truncated = false;
    let totalBytes = 0;
    const bounded: string[] = [];
    for (const line of lines) {
      const size = Buffer.byteLength(line, 'utf8');
      if (totalBytes + size > MAX_RESPONSE_BYTES) {
        truncated = true;
        break;
      }
      totalBytes += size;
      bounded.push(line);
    }
    lines = bounded;

    const sliced = sinceLine > 0 ? lines.slice(Math.max(0, sinceLine - 1)) : lines;
    const errors = parseLogErrors(sliced.join('\n'));

    return {
      sessionId,
      status: session.status,
      fetchedAt: new Date().toISOString(),
      lineCount: sliced.length,
      nextSinceLine: sinceLine + sliced.length,
      truncated,
      errors,
      lines: sliced,
    };
  }

  private clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new AppError('INVALID_QUERY', 400, 'invalid numeric query parameter');
    }
    return Math.min(Math.max(n, min), max);
  }
}
