import {
  withSpan,
  validationRuns,
  validationDurationMs,
  validationDiagnostics,
} from './observability';
import { Injectable, Logger } from '@nestjs/common';
import { Sandbox } from 'e2b';
import { SessionStore } from './session.store';
import { config } from './config';
import { AppError } from './errors';
import { redactSecrets, stripAnsi } from './log-parser';
import { parseTscDiagnostics, TscDiagnostic } from './tsc-parser';
import type { ValidationSummary } from './validation.types';

const TSC_TIMEOUT_MS = 60_000;
const CONNECT_RETRIES = 2;
const CONNECT_BACKOFF_MS = 250;
const MAX_LINE_LENGTH = 4000;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const MAX_COMBINED_BYTES = 480 * 1024;
const MAX_PERSISTED_DIAGNOSTICS = 50;

export interface ValidationResult {
  sessionId: string;
  valid: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  diagnostics: TscDiagnostic[];
  errorCount: number;
  warningCount: number;
  /** true when the runner itself failed (non-zero exit, no parseable tsc diagnostics).
   *  Callers (preview gating) must NOT treat this as "user code is broken". */
  runnerError: boolean;
}

interface ExecOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

@Injectable()
export class ValidationService {
  private readonly logger = new Logger(ValidationService.name);
  private readonly inFlight = new Map<string, Promise<ValidationResult>>();

  constructor(private readonly store: SessionStore) {}

  async validate(tenantId: string, sessionId: string): Promise<ValidationResult> {
    const key = `${tenantId}:${sessionId}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const p = withSpan(
      'validation.validate',
      { 'session.id': sessionId },
      async (span) => {
        const result = await this.runValidation(tenantId, sessionId);
        span.setAttribute('validation.valid', result.valid);
        span.setAttribute('validation.error_count', result.errorCount);
        span.setAttribute('validation.warning_count', result.warningCount);
        span.setAttribute('validation.runner_error', result.runnerError);
        return result;
      },
    ).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  private async runValidation(tenantId: string, sessionId: string): Promise<ValidationResult> {
    const session = await this.store.get(sessionId);
    if (!session || session.tenantId !== tenantId) {
      throw new AppError('NOT_FOUND', 404, 'session not found');
    }
    if (session.status === 'stopped') {
      throw new AppError('SESSION_STOPPED', 410, 'session has been stopped');
    }
    if (session.status !== 'ready') {
      throw new AppError(
        'SESSION_NOT_READY',
        409,
        `session is not ready (status: ${session.status})`,
        session.status === 'starting'
      );
    }
    if (!session.sandboxId) {
      throw new AppError('SANDBOX_NOT_READY', 409, 'sandbox has not been created yet', true);
    }

    const started = Date.now();

    let sbx: Sandbox;
    try {
      sbx = await this.connectSandbox(sessionId, session.sandboxId);
    } catch (e: any) {
      const msg = String(e?.message || e);
      this.logger.warn(`[${sessionId}] sandbox connect failed after retries: ${msg}`);
      if (/not found|paused|expired|404|killed/i.test(msg)) {
        throw new AppError('SANDBOX_UNAVAILABLE', 410, 'sandbox is no longer available; create a new session', true);
      }
      throw new AppError('SANDBOX_UNREACHABLE', 502, 'could not reach sandbox', true);
    }

    const appDir = this.shellQuote(config.appDir);
    const primaryCmd =
      `cd ${appDir} && ` +
      `pnpm exec tsc --noEmit --pretty false -p tsconfig.json`;
    const fallbackCmd =
      `cd ${appDir} && ` +
      `npx --yes -p typescript@5.9.3 tsc --noEmit --pretty false -p tsconfig.json`;

    let outcome: ExecOutcome;
    try {
      outcome = await this.exec(sbx, primaryCmd, sessionId);
    } catch (e: any) {
      throw this.mapExecError(e, sessionId);
    }

    if (this.isTscMissing(outcome)) {
      this.logger.warn(`[${sessionId}] local tsc missing (exit=${outcome.exitCode}); falling back to npx typescript`);
      try {
        outcome = await this.exec(sbx, fallbackCmd, sessionId);
      } catch (e: any) {
        throw this.mapExecError(e, sessionId);
      }
    }

    const { exitCode } = outcome;
    const stdout = redactSecrets(stripAnsi(outcome.stdout));
    const stderr = redactSecrets(stripAnsi(outcome.stderr));

    const bounded = this.boundOutput(stdout, stderr);
    const durationMs = Date.now() - started;

    const diagnostics = parseTscDiagnostics(bounded.stdout);
    const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
    const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
    const runnerError = exitCode !== 0 && diagnostics.length === 0;

    if (exitCode === -1) {
      this.logger.warn(`[${sessionId}] tsc returned no exit code; treating as failure`);
    }
    this.logger.debug(
      `[${sessionId}] validate exit=${exitCode} errors=${errorCount} warnings=${warningCount} ` +
      `runnerError=${runnerError} durationMs=${durationMs}`
    );

    // Persist a compact snapshot for preview gating (Step 3).
    const summary: ValidationSummary = {
      valid: exitCode === 0,
      exitCode,
      errorCount,
      warningCount,
      runnerError,
      truncated: bounded.anyTruncated,
      diagnostics: diagnostics.slice(0, MAX_PERSISTED_DIAGNOSTICS),
      diagnosticsTruncated: diagnostics.length > MAX_PERSISTED_DIAGNOSTICS,
      validatedAt: new Date().toISOString(),
      durationMs,
    };
    await this.persistSummary(sessionId, summary);

    validationRuns.add(1, {
      outcome: exitCode === 0 ? 'valid' : runnerError ? 'runner_error' : 'invalid',
    });
    validationDurationMs.record(durationMs);
    if (diagnostics.length > 0) validationDiagnostics.add(diagnostics.length);


    return {
      sessionId,
      valid: exitCode === 0,
      exitCode,
      stdout: bounded.stdout,
      stderr: bounded.stderr,
      durationMs,
      truncated: bounded.anyTruncated,
      stdoutTruncated: bounded.stdoutTruncated,
      stderrTruncated: bounded.stderrTruncated,
      diagnostics,
      errorCount,
      warningCount,
      runnerError,
    };
  }

  private async persistSummary(sessionId: string, summary: ValidationSummary): Promise<void> {
    try {
      await this.store.update(sessionId, { lastValidation: summary });
    } catch (e: any) {
      // Persistence failure must not fail the validation call itself — the preview
      // gate will simply treat the session as unvalidated.
      this.logger.warn(`[${sessionId}] failed to persist validation summary: ${e?.message}`);
    }
  }

  private async exec(sbx: Sandbox, cmd: string, sessionId: string): Promise<ExecOutcome> {
    try {
      const res: any = await sbx.commands.run(cmd, { timeoutMs: TSC_TIMEOUT_MS });
      return {
        exitCode: typeof res?.exitCode === 'number' ? res.exitCode : -1,
        stdout: typeof res?.stdout === 'string' ? res.stdout : '',
        stderr: typeof res?.stderr === 'string' ? res.stderr : '',
      };
    } catch (e: any) {
      if (typeof e?.exitCode === 'number') {
        this.logger.debug(`[${sessionId}] command exited ${e.exitCode}`);
        return {
          exitCode: e.exitCode,
          stdout: typeof e?.stdout === 'string' ? e.stdout : '',
          stderr: typeof e?.stderr === 'string' ? e.stderr : '',
        };
      }
      throw e;
    }
  }

  private isTscMissing(outcome: ExecOutcome): boolean {
    if (outcome.exitCode === 127 || outcome.exitCode === 254) return true;
    const combined = `${outcome.stdout}\n${outcome.stderr}`;
    return /tsc: (command )?not found|typescript: not found|ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL/i.test(combined);
  }

  private mapExecError(e: any, sessionId: string): AppError {
    const msg = String(e?.message || e);
    this.logger.warn(`[${sessionId}] tsc exec failed: ${msg}`);
    if (/timeout|timed out/i.test(msg)) {
      return new AppError('VALIDATION_TIMEOUT', 504, 'tsc validation timed out', true);
    }
    if (/not found|paused|expired|404|killed/i.test(msg)) {
      return new AppError('SANDBOX_UNAVAILABLE', 410, 'sandbox is no longer available; create a new session', true);
    }
    return new AppError('VALIDATION_FAILED', 502, 'could not run tsc in sandbox', true);
  }

  private async connectSandbox(sessionId: string, sandboxId: string): Promise<Sandbox> {
    let lastErr: any;
    for (let attempt = 0; attempt <= CONNECT_RETRIES; attempt++) {
      try {
        return await Sandbox.connect(sandboxId, { apiKey: config.e2bApiKey });
      } catch (e: any) {
        lastErr = e;
        const msg = String(e?.message || e);
        if (/not found|paused|expired|404|killed/i.test(msg)) throw e;
        if (attempt < CONNECT_RETRIES) {
          this.logger.warn(`[${sessionId}] connect attempt ${attempt + 1} failed (${msg}); retrying`);
          await new Promise((r) => setTimeout(r, CONNECT_BACKOFF_MS * (attempt + 1)));
        }
      }
    }
    throw lastErr;
  }

  private shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
  }

  private boundOutput(stdout: string, stderr: string) {
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let anyTruncated = false;

    const outLines = this.capLines(stdout);
    const errLines = this.capLines(stderr);
    stdout = outLines.text;
    stderr = errLines.text;
    if (outLines.truncated) { stdoutTruncated = true; anyTruncated = true; }
    if (errLines.truncated) { stderrTruncated = true; anyTruncated = true; }

    if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
      stdout = this.sliceBytes(stdout, MAX_STDOUT_BYTES);
      stdoutTruncated = true;
      anyTruncated = true;
    }
    if (Buffer.byteLength(stderr, 'utf8') > MAX_STDERR_BYTES) {
      stderr = this.sliceBytes(stderr, MAX_STDERR_BYTES);
      stderrTruncated = true;
      anyTruncated = true;
    }

    const combined = Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8');
    if (combined > MAX_COMBINED_BYTES) {
      const outBudget = Math.min(Buffer.byteLength(stdout, 'utf8'), Math.floor(MAX_COMBINED_BYTES * 0.7));
      const errBudget = Math.max(0, MAX_COMBINED_BYTES - outBudget);
      stdout = this.sliceBytes(stdout, outBudget);
      stderr = this.sliceBytes(stderr, errBudget);
      stdoutTruncated = true;
      stderrTruncated = true;
      anyTruncated = true;
    }

    return { stdout, stderr, stdoutTruncated, stderrTruncated, anyTruncated };
  }

  private capLines(text: string): { text: string; truncated: boolean } {
    if (!text) return { text, truncated: false };
    let truncated = false;
    const out = text
      .split(/\r?\n/)
      .map((l) => {
        if (l.length > MAX_LINE_LENGTH) {
          truncated = true;
          return `${l.slice(0, MAX_LINE_LENGTH)}…[line truncated]`;
        }
        return l;
      })
      .join('\n');
    return { text: out, truncated };
  }

  private sliceBytes(text: string, maxBytes: number): string {
    const marker = '\n…[truncated]';
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    const budget = Math.max(0, maxBytes - markerBytes);
    if (budget === 0) return '';
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= maxBytes) return text;
    const sliced = buf.subarray(0, budget).toString('utf8').replace(/\uFFFD$/, '');
    return sliced + marker;
  }
}