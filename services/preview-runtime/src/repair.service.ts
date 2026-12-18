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
import { LockService, LockHandle } from './lock.service';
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

/** Fallback retry hint when LockService.pttl() cannot report a real remaining TTL. */
const DEFAULT_RETRY_AFTER_MS = 5_000;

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
    private readonly lock: LockService,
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

    const inFlightKey = `${tenantId}:${sessionId}`;
    const existing = this.inFlight.get(inFlightKey);
    if (existing) return existing;

    const lockKey = LockService.sessionMutateKey(sessionId, tenantId);
    const p = (async () => {
      const lock = await this.lock.acquire(lockKey, config.repairLockTtlMs);
      if (!lock) {
        const remaining = await this.lock.pttl(lockKey);
        const retryAfterMs = remaining > 0 ? remaining : DEFAULT_RETRY_AFTER_MS;
        throw new AppError(
          'REPAIR_IN_PROGRESS',
          409,
          'another repair or validation is in progress for this session',
          true,
          { retryAfterMs },
        );
      }

      try {
        return await withSpan(
          'repair.run',
          {
            'session.id': sessionId,
            'repair.max_attempts': options.maxAttempts ?? config.repairMaxAttempts,
          },
          async (span) => {
            const result = await this.runRepair(tenantId, sessionId, options, lock);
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
        );
      } finally {
        this.inFlight.delete(inFlightKey);
        await this.lock.release(lock);
      }
    })().catch((error) => {
      this.inFlight.delete(inFlightKey);
      throw error;
    });
    this.inFlight.set(inFlightKey, p);
    return p;
  }

  private async runRepair(
    tenantId: string,
    sessionId: string,
    options: RepairOptions,
    lock: LockHandle,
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

    const rawValidation = await this.validation.validate(tenantId, sessionId);
    if (!rawValidation || typeof rawValidation.valid !== 'boolean') {
      throw new AppError(
        'VALIDATION_UNAVAILABLE',
        502,
        'validation service returned an invalid response',
        true,
      );
    }
    let currentValidation: ValidationResult = rawValidation;

    const attempts: RepairAttempt[] = [];

    if (currentValidation.valid) {
      return this.finish(sessionId, true, attempts, currentValidation, false, started, lock);
    }
    if (currentValidation.runnerError) {
      return this.finish(sessionId, false, attempts, currentValidation, false, started, lock);
    }

    const originals = new Map<string, string | null>();
    const touchedFiles = new Set<string>();
    let rolledBack = false;

    for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber++) {
      const attemptStarted = Date.now();
      const diagnosticsBefore = currentValidation.errorCount ?? currentValidation.diagnostics.length;

      let budgetCheck: Awaited<ReturnType<TokenBudgetService['checkAllowed']>>;
      try {
        budgetCheck = await this.tokenBudget.checkAllowed(tenantId, REPAIR_ESTIMATE_TOKENS);
      } catch (e: any) {
        this.logger.error(
          `[${sessionId}] checkAllowed failed on attempt ${attemptNumber}: ${e?.message || e}`,
        );
        if (rollbackOnFailure && touchedFiles.size > 0) {
          rolledBack = await this.rollback(sessionId, sbx, originals, touchedFiles, lock);
        }
        throw new AppError(
          'TOKEN_BUDGET_UNAVAILABLE',
          503,
          'token budget check failed',
          true,
          { resetAt: nextUtcMidnight().toISOString() },
        );
      }

      if (!budgetCheck.allowed) {
        if (rollbackOnFailure && touchedFiles.size > 0) {
          rolledBack = await this.rollback(sessionId, sbx, originals, touchedFiles, lock);
        }
        throw new AppError(
          'TOKEN_BUDGET_EXCEEDED',
          429,
          'daily LLM token budget exceeded',
          false,
          {
            used: budgetCheck.used,
            limit: budgetCheck.limit,
            remaining: budgetCheck.remaining,
            resetAt: nextUtcMidnight().toISOString(),
          },
        );
      }

      const candidateFiles = this.collectCandidateFiles(currentValidation.diagnostics);
      const filesForPrompt: Record<string, string> = {};
      for (const relPath of candidateFiles) {
        const content = await this.readSandboxFile(sbx, relPath);
        if (content !== null && !originals.has(relPath)) {
          originals.set(relPath, content);
        }
        if (content !== null) {
          filesForPrompt[relPath] = content;
        }
      }

      const logs = includeLogs ? await this.readSandboxLogs(sbx) : undefined;

      let proposal: PatchProposal;
      try {
        proposal = await this.llm.proposePatch({
          sessionId,
          attempt: attemptNumber,
          diagnostics: currentValidation.diagnostics,
          files: filesForPrompt,
          logs,
        });
      } catch (e: any) {
        if (e instanceof AppError) throw e;
        throw new AppError(
          'LLM_UNAVAILABLE',
          502,
          e?.message || 'failed to generate repair patch',
          true,
        );
      }

      const totalTokens = proposal.usage?.totalTokens ?? 0;
      if (totalTokens > 0) {
        try {
          await this.tokenBudget.recordUsage(tenantId, totalTokens);
        } catch (e: any) {
          this.logger.error(
            `[${sessionId}] recordUsage failed on attempt ${attemptNumber} (tokens=${totalTokens}): ${e?.message || e}`,
          );
          if (rollbackOnFailure && touchedFiles.size > 0) {
            rolledBack = await this.rollback(sessionId, sbx, originals, touchedFiles, lock);
          }
          throw new AppError(
            'TOKEN_RECORDING_UNAVAILABLE',
            503,
            'failed to record LLM token usage',
            true,
          );
        }
      }

      const proposedEntries = Object.entries(proposal.files ?? {});
      if (proposedEntries.length === 0) {
        attempts.push({
          attempt: attemptNumber,
          valid: false,
          diagnosticsBefore,
          diagnosticsAfter: diagnosticsBefore,
          filesTouched: [],
          diffs: [],
          errorCode: 'no_patch_proposed',
          rationale: proposal.rationale,
          model: proposal.model,
          usage: proposal.usage,
          durationMs: Date.now() - attemptStarted,
        });
        continue;
      }

      const validationError = await this.validateProposalEntries(
        proposedEntries,
        filesForPrompt,
        originals,
        sbx,
      );
      if (validationError) {
        attempts.push({
          attempt: attemptNumber,
          valid: false,
          diagnosticsBefore,
          diagnosticsAfter: diagnosticsBefore,
          filesTouched: [],
          diffs: [],
          errorCode: validationError,
          rationale: proposal.rationale,
          model: proposal.model,
          usage: proposal.usage,
          durationMs: Date.now() - attemptStarted,
        });
        continue;
      }

      const diffs: DiffEntry[] = [];
      const attemptTouched: string[] = [];

      for (const [relPath, nextContent] of proposedEntries) {
        const prevContent = await this.readSandboxFile(sbx, relPath);
        if (!originals.has(relPath)) {
          originals.set(relPath, prevContent);
        }
        await this.writeSandboxFile(sbx, relPath, nextContent);
        touchedFiles.add(relPath);
        attemptTouched.push(relPath);
        diffs.push(computeDiff(relPath, prevContent ?? '', nextContent));
      }

      const nextValidation = await this.validation.validate(tenantId, sessionId);
      if (!nextValidation || typeof nextValidation.valid !== 'boolean') {
        throw new AppError(
          'VALIDATION_UNAVAILABLE',
          502,
          'validation service returned an invalid response',
          true,
        );
      }
      currentValidation = nextValidation;

      const diagnosticsAfter =
        currentValidation.errorCount ?? currentValidation.diagnostics.length;

      attempts.push({
        attempt: attemptNumber,
        valid: currentValidation.valid,
        diagnosticsBefore,
        diagnosticsAfter,
        filesTouched: attemptTouched,
        diffs,
        errorCode: currentValidation.runnerError
          ? 'runner_error'
          : currentValidation.valid
            ? undefined
            : 'validation_failed',
        rationale: proposal.rationale,
        model: proposal.model,
        usage: proposal.usage,
        durationMs: Date.now() - attemptStarted,
      });

      if (currentValidation.valid || currentValidation.runnerError) {
        return this.finish(
          sessionId,
          currentValidation.valid,
          attempts,
          currentValidation,
          false,
          started,
          lock,
        );
      }
    }

    if (rollbackOnFailure && touchedFiles.size > 0) {
      rolledBack = await this.rollback(sessionId, sbx, originals, touchedFiles, lock);
      if (rolledBack) {
        const postRollback = await this.validation.validate(tenantId, sessionId);
        if (postRollback && typeof postRollback.valid === 'boolean') {
          currentValidation = postRollback;
        }
      }
    }

    return this.finish(
      sessionId,
      false,
      attempts,
      currentValidation,
      rolledBack,
      started,
      lock,
    );
  }

  private async rollback(
    sessionId: string,
    sbx: Sandbox,
    originals: Map<string, string | null>,
    touchedFiles: Set<string>,
    lock: LockHandle,
  ): Promise<boolean> {
    try {
      await this.lock.assertHeld(lock);
    } catch {
      this.logger.warn(`[${sessionId}] skipping rollback: lock no longer held`);
      return false;
    }

    for (const relPath of touchedFiles) {
      const original = originals.get(relPath);
      if (original === undefined || original === null) {
        await this.deleteSandboxFile(sbx, relPath);
      } else {
        await this.writeSandboxFile(sbx, relPath, original);
      }
    }
    return true;
  }

  private toValidationSummary(result: ValidationResult): ValidationSummary {
    const diagnostics = result.diagnostics ?? [];
    return {
      valid: result.valid,
      exitCode: result.exitCode,
      errorCount: result.errorCount,
      warningCount: result.warningCount,
      runnerError: result.runnerError,
      truncated: result.truncated,
      diagnostics: diagnostics.slice(0, MAX_PERSISTED_DIAGNOSTICS),
      diagnosticsTruncated: diagnostics.length > MAX_PERSISTED_DIAGNOSTICS,
      validatedAt: new Date().toISOString(),
      durationMs: result.durationMs,
    };
  }

  private async finish(
    sessionId: string,
    success: boolean,
    attempts: RepairAttempt[],
    finalValidationResult: ValidationResult,
    rolledBack: boolean,
    startedAt: number,
    lock: LockHandle,
  ): Promise<RepairResult> {
    const durationMs = Date.now() - startedAt;
    const finalValidation = this.toValidationSummary(finalValidationResult);
    const summary: RepairSummary = {
      success,
      attempts: attempts.length,
      rolledBack,
      finalValid: finalValidation.valid,
      finalErrorCount: finalValidation.errorCount,
      repairedAt: new Date().toISOString(),
      durationMs,
    };

    try {
      await this.lock.assertHeld(lock);
      await this.store.update(sessionId, {
        lastRepair: summary,
        lastValidation: finalValidation,
      });
    } catch (e: any) {
      this.logger.warn(`[${sessionId}] skipped store.update in finish(): ${e?.message || e}`);
    }

    return {
      sessionId,
      success,
      attempts,
      rolledBack,
      finalValidation,
      durationMs,
    };
  }

  private collectCandidateFiles(diagnostics: TscDiagnostic[]): string[] {
    const seen = new Set<string>();
    for (const d of diagnostics ?? []) {
      const normalized = this.normalizeRelPath(d.file);
      if (!normalized) continue;
      if (normalized.startsWith('node_modules/') || normalized === 'node_modules') continue;
      seen.add(normalized);
    }
    return Array.from(seen);
  }

  private async validateProposalEntries(
    entries: Array<[string, string]>,
    filesForPrompt: Record<string, string>,
    originals: Map<string, string | null>,
    sbx: Sandbox,
  ): Promise<string | null> {
    let totalBytes = 0;
    for (const [rawPath, content] of entries) {
      const relPath = this.normalizeRelPath(rawPath);
      if (!relPath) return 'invalid_patch_path';
      if (typeof content !== 'string') return 'invalid_patch_content';
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > MAX_PATCH_FILE_BYTES) return 'patch_file_too_large';
      totalBytes += bytes;
      if (totalBytes > MAX_PATCH_TOTAL_BYTES) return 'patch_total_too_large';

      const existedBefore =
        Object.prototype.hasOwnProperty.call(filesForPrompt, relPath) ||
        (originals.has(relPath) && originals.get(relPath) !== null);
      const providedToModel = Object.prototype.hasOwnProperty.call(filesForPrompt, relPath);
      const existingInSandbox =
        existedBefore || (!providedToModel && (await this.readSandboxFile(sbx, relPath)) !== null);
      if (existingInSandbox && !providedToModel) {
        return 'file_not_provided';
      }
    }
    return null;
  }

  private normalizeRelPath(raw: string | undefined): string | null {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!cleaned || cleaned.startsWith('/')) return null;
    const parts = cleaned.split('/');
    if (parts.some((p) => p === '..' || p === '')) return null;
    return parts.join('/');
  }

  private async connectSandbox(sessionId: string, sandboxId: string): Promise<Sandbox> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= CONNECT_RETRIES; attempt++) {
      try {
        return await Sandbox.connect(sandboxId);
      } catch (err) {
        lastErr = err;
        if (attempt < CONNECT_RETRIES) {
          await new Promise((r) => setTimeout(r, CONNECT_BACKOFF_MS * (attempt + 1)));
        }
      }
    }
    this.logger.debug(`[${sessionId}] Sandbox.connect(${sandboxId}) exhausted retries`);
    throw lastErr;
  }

  private async readSandboxFile(sbx: Sandbox, relPath: string): Promise<string | null> {
    const fullPath = `${config.appDir}/${relPath}`;
    try {
      return await sbx.files.read(fullPath);
    } catch (e: any) {
      if (e?.code === 'ENOENT' || /enoent|not found/i.test(String(e?.message || ''))) {
        return null;
      }
      throw e;
    }
  }

  private async writeSandboxFile(sbx: Sandbox, relPath: string, content: string): Promise<void> {
    const fullPath = `${config.appDir}/${relPath}`;
    await sbx.files.write(fullPath, content);
  }

  private async deleteSandboxFile(sbx: Sandbox, relPath: string): Promise<void> {
    const fullPath = `${config.appDir}/${relPath}`;
    const escaped = fullPath.replace(/'/g, `'\\''`);
    await sbx.commands.run(`rm -f '${escaped}'`);
  }

  private async readSandboxLogs(_sbx: Sandbox): Promise<string | undefined> {
    return undefined;
  }

  private clampInt(val: number, min: number, max: number, fallback: number): number {
    if (!Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(val)));
  }
}
