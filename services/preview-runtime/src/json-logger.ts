import { LoggerService } from '@nestjs/common';
import { trace } from '@opentelemetry/api';

/**
 * Structured JSON logger — one JSON object per line on stdout.
 * Correlates with traces via traceId/spanId from the active OTel span.
 * Used in production; dev keeps Nest's pretty logger.
 */
export class JsonLogger implements LoggerService {
  log(message: any, context?: string): void {
    this.write('info', message, context);
  }

  error(message: any, traceOrContext?: string, context?: string): void {
    // Nest calls error(message, stack, context) from framework, or
    // error(message, context) from user code.
    const stack = context !== undefined ? traceOrContext : undefined;
    const ctx = context !== undefined ? context : traceOrContext;
    this.write('error', message, ctx, stack ? { stack } : undefined);
  }

  warn(message: any, context?: string): void {
    this.write('warn', message, context);
  }

  debug(message: any, context?: string): void {
    this.write('debug', message, context);
  }

  verbose(message: any, context?: string): void {
    this.write('trace', message, context);
  }

  private write(
    level: string,
    message: any,
    context?: string,
    extra?: Record<string, unknown>,
  ): void {
    const span = trace.getActiveSpan();
    const sc = span?.spanContext();
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: typeof message === 'string' ? message : this.safeStringify(message),
    };
    if (context) entry.context = context;
    if (sc) {
      entry.traceId = sc.traceId;
      entry.spanId = sc.spanId;
    }
    if (extra) Object.assign(entry, extra);
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  }

  private safeStringify(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
}