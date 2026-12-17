import {
  withSpan,
  repairRuns,
  repairAttempts,
  repairDurationMs,
  repairRollbacks,
} from './observability';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Sandbox } from 'e2b';
import { SessionStore } from './session.store';
import { ValidationService } from './validation.service';
import { config } from './config';
import { AppError } from './errors';
import { redactSecrets, stripAnsi } from './log-parser';
import { LLM_PROVIDER } from './llm.token';
import { computeDiff } from './patch-diff';
import type { ValidationResult } from './validation.service';
import { TokenBudgetService } from './token-budget.service';
import type { TscDiagnostic, ValidationSummary } from './validation.types';
import type {
  DiffEntry,
  LlmProvider,
  PatchProposal,
  RepairAttempt,
  RepairOptions,
  RepairResult,
  RepairSummary,
} from './repair.types';

const CONNECT_RETRIES = 2;
const CONNECT_BACKOFF_MS = 250;
const MAX_PERSISTED_DIAGNOSTICS = 50;
const LOGS_TAIL_LINES = 100;
const MAX_PATCH_FILE_BYTES = 512 * 1024;
const MAX_PATCH_TOTAL_BYTES = 2 * 1024 * 1024;

/**
 * Conservative per-attempt token estimate passed to TokenBudgetService.checkAllowed.
 * The actual usage reported by Groq (proposal.usage.totalTokens) is what
 * recordUsage charges — the estimate only gates whether we're allowed to try.
 */
const REPAIR_ESTIMATE_TOKENS = 4_000;

function nextUtcMidnight(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

@Injectable()
export class RepairService {
  private readonly logger = new Logger(RepairService.name);
  private readonly inFlight = new Map<string, Promise<RepairResult>>();

  constructor(
    private readonly store: SessionStore,
    private readonly validation: ValidationService,
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
    private readonly tokenBudget: TokenBudgetService,
  ) {}

  async repair(
    tenantId: string,
    sessionId: string,
    options: RepairOptions = {},
  ): Promise<RepairResult> {
    if (!config.repairEnabled) {
      throw new AppError(
        'REPAIR_DISABLED',
        503,
        'repair loop is disabled (REPAIR_ENABLED=false)',
        false,
      );
    }

    const key = `${tenantId}:${sessionId}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const p = withSpan(
      'repair.run',
      {
        'session.id': sessionId,
        'repair.max_attempts': options.maxAttempts ?? config.repairMaxAttempts,
      },
      async (span) => {
        const result = await this.runRepair(tenantId, sessionId, options);
        span.setAttribute('repair.success', result.success);
        span.setAttribute('repair.attempts', result.attempts.length);
        span.setAttribute('repair.rolled_back', result.rolledBack);
        repairRuns.add(1, {
          outcome: result.success ? 'success' : result.rolledBack ? 'rolled_back' : 'failed',
        });
        repairAttempts.record(result.attempts.length);
        repairDurationMs.record(result.durationMs);
        if (result.rolledBack) repairRollbacks.add(1);
        return result;
      },
    ).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  private async runRepair(
    tenantId: string,
    sessionId: string,
    options: RepairOptions,
  ): Promise<RepairResult> {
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
        session.status === 'starting',
      );
    }
    if (!session.sandboxId) {
      throw new AppError('SANDBOX_NOT_READY', 409, 'sandbox has not been created yet', true);
    }

    const maxAttempts = this.clampInt(
      options.maxAttempts ?? config.repairMaxAttempts,
      1,
      config.repairHardMaxAttempts,
      config.repairMaxAttempts,
    );
    const includeLogs =
      options.includeLogs !== undefined ? options.includeLogs : config.repairIncludeLogsDefault;
    const rollbackOnFailure =
      options.rollbackOnFailure !== undefined
        ? options.rollbackOnFailure
        : config.repairRollbackDefault;

    const started = Date.now();

    let sbx: Sandbox;
    try {
      sbx = await this.connectSandbox(sessionId, session.sandboxId);
    } catch (e: any) {
      const msg = String(e?.message || e);
      this.logger.warn(`[${sessionId}] sandbox connect failed after retries: ${msg}`);
      if (/not found|paused|expired|404|killed/i.test(msg)) {
        throw new AppError(
          'SANDBOX_UNAVAILABLE',
          410,
          'sandbox is no longer available; create a new session',
          true,
        );
      }
      throw new AppError('SANDBOX_UNREACHABLE', 502, 'could not reach sandbox', true);
    }

    let currentValidation = await this.validation.validate(tenantId, sessionId);
    const attempts: RepairAttempt[] = [];

    if (currentValidation.valid) {
      return this.finish(sessionId, true, attempts, currentValidation, false, started);
    }
    if (currentValidation.runnerError) {
      return this.finish(sessionId, false, attempts, currentValidation, false, started);
    }

    // appDir-relative path → pre-repair content. null means the file did not exist.
    const originalSnapshot: Record<string, string | null> = {};

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptStart = Date.now();

      // ─── Token budget gate (fail closed) ────────────────────────────
      await this.enforceBudget(tenantId, sessionId, attempt, sbx, originalSnapshot);

      const collected = await this.collectFiles(sbx, currentValidation.diagnostics);
      const filesForLlm = collected.files;
      const providedPaths = collected.providedPaths;
      const logs = includeLogs ? await this.readLogsTail(sbx) : undefined;

      let proposal: PatchProposal;
      try {
        proposal = await this.llm.proposePatch({
          sessionId,
          attempt,
          diagnostics: currentValidation.diagnostics,
          files: filesForLlm,
          logs,
        });
      } catch (e: any) {
        if (
          e instanceof AppError &&
          (e.code === 'LLM_NOT_CONFIGURED' || e.code === 'LLM_AUTH_FAILED')
        ) {
          // Fatal configuration/auth error: restore any files changed by earlier attempts,
          // revalidate so lastValidation reflects the restored state, then propagate.
          if (Object.keys(originalSnapshot).length > 0) {
            await this.rollback(sbx, originalSnapshot);
            try {
              await this.validation.validate(tenantId, sessionId);
            } catch {
              // best effort
            }
          }
          throw e;
        }

        const code = e instanceof AppError ? e.code : 'llm_error';
        const msg = String(e?.message || e);
        attempts.push({
          attempt,
          diagnosticsBefore: currentValidation.diagnostics.length,
          diagnosticsAfter: currentValidation.diagnostics.length,
          valid: false,
          filesTouched: [],
          diffs: [],
          errorCode: code,
          error: `${code}: ${msg.slice(0, 500)}`,
          durationMs: Date.now() - attemptStart,
        });
        this.logger.warn(`[${sessionId}] LLM call failed on attempt ${attempt}: ${msg}`);
        break;
      }

      // ─── Token budget record (fail closed) ──────────────────────────
      // Tokens were spent at Groq even if the patch is rejected. Record the
      // actual usage BEFORE any path/size/validation gate so we never leak spend.
      // Zero-usage (or missing usage) is skipped per the design contract.
      const tokensUsed = this.extractTokensUsed(proposal);
      if (tokensUsed > 0) {
        try {
          await this.tokenBudget.recordUsage(tenantId, tokensUsed);
        } catch (e: any) {
          const msg = String(e?.message || e);
          this.logger.error(
            `[${sessionId}] recordUsage failed on attempt ${attempt} (tokens=${tokensUsed}): ${msg}`,
          );
          await this.rollbackForFatal(sbx, tenantId, sessionId, originalSnapshot);
          throw new AppError(
            'TOKEN_RECORDING_UNAVAILABLE',
            503,
            'failed to record token usage; repair aborted',
            true,
          );
        }
      }

      // Normalize proposed paths and reject collisions / non-strings.
      const proposedFiles: Record<string, string> = {};
      let normalizeInvalid = false;

      for (const [rawPath, content] of Object.entries(proposal?.files || {})) {
        if (typeof content !== 'string') {
          normalizeInvalid = true;
          break;
        }
        const p = rawPath.replace(/^\.\//, '');
        if (!p || proposedFiles[p] !== undefined) {
          normalizeInvalid = true;
          break;
        }
        proposedFiles[p] = content;
      }

      const attemptError = (
        code: string,
        message: string,
        filesTouched: string[] = [],
        diffs: DiffEntry[] = [],
      ) => {
        attempts.push({
          attempt,
          diagnosticsBefore: currentValidation.diagnostics.length,
          diagnosticsAfter: currentValidation.diagnostics.length,
          valid: false,
          filesTouched,
          diffs,
          rationale: proposal?.rationale,
          model: proposal?.model,
          usage: proposal?.usage,
          errorCode: code,
          error: `${code}: ${message}`.slice(0, 600),
          durationMs: Date.now() - attemptStart,
        });
      };

      if (normalizeInvalid) {
        attemptError(
          'invalid_patch_path',
          'patch proposal contained invalid paths or duplicate normalized paths',
        );
        break;
      }

      const proposedPaths = Object.keys(proposedFiles);

      if (proposedPaths.length === 0) {
        attemptError('no_patch_proposed', 'model returned an empty files object');
        break;
      }

      // Path safety + allowlist.
      let invalidPath: string | null = null;
      for (const p of proposedPaths) {
        if (!this.isAllowedPatchPath(p)) {
          invalidPath = p;
          break;
        }
      }
      if (invalidPath) {
        attemptError('invalid_patch_path', `path is not allowed: ${invalidPath}`);
        break;
      }

      // Size limits.
      let totalBytes = 0;
      let tooLarge = false;
      for (const p of proposedPaths) {
        const bytes = Buffer.byteLength(proposedFiles[p], 'utf8');
        if (bytes > MAX_PATCH_FILE_BYTES) {
          tooLarge = true;
          break;
        }
        totalBytes += bytes;
      }
      if (tooLarge || totalBytes > MAX_PATCH_TOTAL_BYTES) {
        attemptError('patch_too_large', 'patch proposal exceeds size limits');
        break;
      }

      // Read pre-repair content. Existing files must have been fully provided to the
      // model; otherwise the model could overwrite code it never saw.
      const beforeSnapshot: Record<string, string | null> = {};
      let rejectReason: string | null = null;
      let readFailed = false;

      for (const p of proposedPaths) {
        try {
          const before = await this.readFile(sbx, `${config.appDir}/${p}`);
          if (before !== null && !providedPaths.has(p)) {
            rejectReason = 'file_not_provided';
            break;
          }
          beforeSnapshot[p] = before;
        } catch (e: any) {
          attemptError('read_failed', String(e?.message || e));
          readFailed = true;
          break;
        }
      }

      if (readFailed) break;
      if (rejectReason) {
        attemptError(
          rejectReason,
          `model proposed editing a file that was not provided in full: ${rejectReason}`,
        );
        break;
      }

      for (const p of proposedPaths) {
        if (!(p in originalSnapshot)) {
          originalSnapshot[p] = beforeSnapshot[p];
        }
      }

      // Apply patches.
      try {
        for (const p of proposedPaths) {
          await this.writeFile(sbx, `${config.appDir}/${p}`, proposedFiles[p]);
        }
      } catch (e: any) {
        const msg = String(e?.message || e);
        attemptError('apply_failed', msg, proposedPaths);
        this.logger.warn(`[${sessionId}] apply failed on attempt ${attempt}: ${msg}`);
        break;
      }

      const diffs: DiffEntry[] = proposedPaths.map((p) =>
        computeDiff(p, beforeSnapshot[p], proposedFiles[p]),
      );

      let newValidation: ValidationResult;
      try {
        newValidation = await this.validation.validate(tenantId, sessionId);
      } catch (e: any) {
        const msg = String(e?.message || e);
        attempts.push({
          attempt,
          diagnosticsBefore: currentValidation.diagnostics.length,
          diagnosticsAfter: -1,
          valid: false,
          filesTouched: proposedPaths,
          diffs,
          rationale: proposal?.rationale,
          model: proposal?.model,
          usage: proposal?.usage,
          errorCode: 'revalidate_failed',
          error: `revalidate_failed: ${msg.slice(0, 500)}`,
          durationMs: Date.now() - attemptStart,
        });
        this.logger.warn(`[${sessionId}] revalidate failed on attempt ${attempt}: ${msg}`);

        let rolledBack = false;
        if (rollbackOnFailure && Object.keys(originalSnapshot).length > 0) {
          await this.rollback(sbx, originalSnapshot);
          rolledBack = true;
        }
        return this.finish(sessionId, false, attempts, currentValidation, rolledBack, started);
      }

      attempts.push({
        attempt,
        diagnosticsBefore: currentValidation.diagnostics.length,
        diagnosticsAfter: newValidation.diagnostics.length,
        valid: newValidation.valid,
        filesTouched: proposedPaths,
        diffs,
        rationale: proposal?.rationale,
        model: proposal?.model,
        usage: proposal?.usage,
        durationMs: Date.now() - attemptStart,
      });

      currentValidation = newValidation;

      if (newValidation.valid) break;
      if (newValidation.runnerError) break;
    }

    const success = currentValidation.valid;
    let rolledBack = false;

    if (!success && rollbackOnFailure && Object.keys(originalSnapshot).length > 0) {
      await this.rollback(sbx, originalSnapshot);
      rolledBack = true;
      try {
        currentValidation = await this.validation.validate(tenantId, sessionId);
      } catch (e: any) {
        this.logger.warn(`[${sessionId}] post-rollback validate failed: ${e?.message}`);
      }
    }

    return this.finish(sessionId, success, attempts, currentValidation, rolledBack, started);
  }

  /**
   * Throws 429 TOKEN_BUDGET_EXCEEDED (or 503 TOKEN_BUDGET_UNAVAILABLE) before
   * the LLM call. Rolls back any prior attempts and revalidates before throwing
   * so the sandbox is not left half-patched.
   */
  private async enforceBudget(
    tenantId: string,
    sessionId: string,
    attempt: number,
    sbx: Sandbox,
    originalSnapshot: Record<string, string | null>,
  ): Promise<void> {
    let check: { allowed: boolean; used: number; limit: number; remaining: number };
    try {
      check = await this.tokenBudget.checkAllowed(tenantId, REPAIR_ESTIMATE_TOKENS);
    } catch (e: any) {
      const msg = String(e?.message || e);
      this.logger.error(`[${sessionId}] checkAllowed failed on attempt ${attempt}: ${msg}`);
      await this.rollbackForFatal(sbx, tenantId, sessionId, originalSnapshot);
      throw new AppError(
        'TOKEN_BUDGET_UNAVAILABLE',
        503,
        'token budget check unavailable; repair aborted',
        true,
      );
    }

    if (!check.allowed) {
      const resetsAt = nextUtcMidnight();
      this.logger.warn(
        `[${sessionId}] token budget exhausted on attempt ${attempt}: ` +
          `used=${check.used}/${check.limit} resetsAt=${resetsAt.toISOString()}`,
      );
      await this.rollbackForFatal(sbx, tenantId, sessionId, originalSnapshot);
      throw new AppError(
        'TOKEN_BUDGET_EXCEEDED',
        429,
        'Daily LLM token budget exceeded',
        false,
        {
          used: check.used,
          limit: check.limit,
          remaining: check.remaining,
          resetsAt: resetsAt.toISOString(),
        },
      );
    }
  }

  /**
   * Roll back any snapshot entries, revalidate, and increment the rollback
   * counter. Never throws — used right before a fatal throw so the original
   * error is preserved even if rollback itself fails.
   */
  private async rollbackForFatal(
    sbx: Sandbox,
    tenantId: string,
    sessionId: string,
    originalSnapshot: Record<string, string | null>,
  ): Promise<void> {
    if (Object.keys(originalSnapshot).length === 0) return;
    try {
      await this.rollback(sbx, originalSnapshot);
      repairRollbacks.add(1);
    } catch (e: any) {
      this.logger.error(`[${sessionId}] fatal-path rollback failed: ${e?.message}`);
    }
    try {
      await this.validation.validate(tenantId, sessionId);
    } catch (e: any) {
      this.logger.warn(`[${sessionId}] post-rollback validate failed: ${e?.message}`);
    }
  }

  private extractTokensUsed(proposal: PatchProposal | undefined): number {
    const total = proposal?.usage?.totalTokens;
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return 0;
    return total;
  }

  private async finish(
    sessionId: string,
    success: boolean,
    attempts: RepairAttempt[],
    finalValidation: ValidationResult,
    rolledBack: boolean,
    startedAt: number,
  ): Promise<RepairResult> {
    const durationMs = Date.now() - startedAt;
    const summary = this.summarize(finalValidation);

    const result: RepairResult = {
      sessionId,
      success,
      attempts,
      finalValidation: summary,
      rolledBack,
      durationMs,
    };

    try {
      const repairSummary: RepairSummary = {
        success,
        attempts: attempts.length,
        rolledBack,
        finalValid: finalValidation.valid,
        finalErrorCount: finalValidation.errorCount,
        repairedAt: new Date().toISOString(),
        durationMs,
      };
      await this.store.update(sessionId, { lastRepair: repairSummary });
    } catch (e: any) {
      this.logger.warn(`[${sessionId}] failed to persist repair summary: ${e?.message}`);
    }

    return result;
  }

  private summarize(v: ValidationResult): ValidationSummary {
    return {
      valid: v.valid,
      exitCode: v.exitCode,
      errorCount: v.errorCount,
      warningCount: v.warningCount,
      runnerError: v.runnerError,
      truncated: v.truncated,
      diagnostics: v.diagnostics.slice(0, MAX_PERSISTED_DIAGNOSTICS),
      diagnosticsTruncated: v.diagnostics.length > MAX_PERSISTED_DIAGNOSTICS,
      validatedAt: new Date().toISOString(),
      durationMs: v.durationMs,
    };
  }

  private async collectFiles(
    sbx: Sandbox,
    diagnostics: TscDiagnostic[],
  ): Promise<{ files: Record<string, string>; providedPaths: Set<string> }> {
    const uniqueFiles = Array.from(
      new Set(
        diagnostics
          .map((d) => d.file)
          .filter((f): f is string => Boolean(f) && !this.isExcludedFromPrompt(f)),
      ),
    );

    const files: Record<string, string> = {};
    let totalChars = 0;

    for (const f of uniqueFiles.slice(0, config.repairMaxFilesInPrompt)) {
      let content: string | null;
      try {
        content = await this.readFile(sbx, `${config.appDir}/${f}`);
      } catch {
        continue;
      }

      if (content === null) continue;

      // Oversized files are intentionally omitted: the model must not rewrite a file
      // whose full content it did not receive. Proposals for such files are rejected
      // with file_not_provided.
      if (content.length > config.repairMaxFileChars) continue;

      if (totalChars + content.length > config.repairMaxTotalInputChars) continue;

      files[f] = content;
      totalChars += content.length;
    }

    return { files, providedPaths: new Set(Object.keys(files)) };
  }

  /** Files never sent to the LLM — third-party or generated artifacts. */
  private isExcludedFromPrompt(path: string): boolean {
    const lower = path.toLowerCase();
    const excludedPrefixes = ['node_modules/', '.git/', '.expo/', 'dist/', 'build/'];
    if (excludedPrefixes.some((p) => lower.startsWith(p))) return true;
    const excludedExact = new Set([
      'package.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'tsconfig.json',
      '.env',
    ]);
    return excludedExact.has(lower);
  }

  private async readFile(sbx: Sandbox, fullPath: string): Promise<string | null> {
    try {
      const raw: any = await (sbx.files as any).read(fullPath);
      if (raw == null) return null;
      if (typeof raw === 'string') return raw;
      if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8');
      if (typeof raw.content === 'string') return raw.content;
      if (typeof raw.data === 'string') return raw.data;
      return null;
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (/ENOENT|not found|404|No such file/i.test(msg)) return null;
      throw e;
    }
  }

  private async writeFile(sbx: Sandbox, fullPath: string, content: string): Promise<void> {
    const dir = fullPath.includes('/') ? fullPath.slice(0, fullPath.lastIndexOf('/')) : '.';
    await sbx.commands.run(`mkdir -p ${this.shellQuote(dir)}`, { timeoutMs: 5_000 });
    await sbx.files.write(fullPath, content);
  }

  private async readLogsTail(sbx: Sandbox): Promise<string | undefined> {
    try {
      const res = await sbx.commands.run(
        `tail -n ${LOGS_TAIL_LINES} /tmp/expo.log 2>/dev/null || true`,
        { timeoutMs: 10_000 },
      );
      const out = redactSecrets(stripAnsi(res.stdout || ''));
      return out.trim() ? out : undefined;
    } catch {
      return undefined;
    }
  }

  private async rollback(sbx: Sandbox, snapshot: Record<string, string | null>): Promise<void> {
    for (const [path, content] of Object.entries(snapshot)) {
      const fullPath = `${config.appDir}/${path}`;
      try {
        if (content === null) {
          await sbx.commands.run(`rm -f ${this.shellQuote(fullPath)}`, { timeoutMs: 5_000 });
        } else {
          await this.writeFile(sbx, fullPath, content);
        }
      } catch (e: any) {
        this.logger.warn(`[${path}] rollback failed: ${e?.message}`);
      }
    }
  }

  private isSafeRelativePath(p: string): boolean {
    if (!p || typeof p !== 'string') return false;
    if (p.startsWith('/') || p.includes('\0') || p.includes('\\')) return false;
    if (p.endsWith('/')) return false;
    if (p.split('/').includes('..')) return false;
    return true;
  }

  private isAllowedPatchPath(p: string): boolean {
    if (!this.isSafeRelativePath(p)) return false;

    const lower = p.toLowerCase();

    const bannedExact = new Set([
      'package.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'tsconfig.json',
      '.env',
      '.env.local',
      '.env.production',
    ]);
    if (bannedExact.has(lower)) return false;

    const bannedPrefixes = ['node_modules/', '.git/', '.expo/', 'dist/', 'build/'];
    if (bannedPrefixes.some((pref) => lower.startsWith(pref))) return false;

    const ext = lower.slice(lower.lastIndexOf('.'));
    const allowedExt = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']);
    return allowedExt.has(ext) || lower.endsWith('.d.ts');
  }

  private shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
  }

  private clampInt(raw: any, min: number, max: number, fallback: number): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
    return Math.min(Math.max(n, min), max);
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
}