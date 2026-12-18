import { Test } from '@nestjs/testing';
import { RepairService } from './repair.service';
import { SessionStore } from './session.store';
import { ValidationService } from './validation.service';
import { LLM_PROVIDER } from './llm.token';
import { TokenBudgetService } from './token-budget.service';
import { LockService } from './lock.service';
import { AppError } from './errors';
import * as e2b from 'e2b';
import type { ValidationResult } from './validation.service';

jest.mock('e2b', () => ({ Sandbox: { connect: jest.fn() } }));

const SID = '00000000-0000-0000-0000-000000000000';
const APP = '/home/user/app';

const ready = {
  sessionId: SID,
  tenantId: 't1',
  previewUrl: '',
  status: 'ready' as const,
  createdAt: 0,
  sandboxId: 'sbx-1',
};

const makeValidation = (overrides: Partial<ValidationResult> = {}): ValidationResult => ({
  sessionId: SID,
  valid: false,
  exitCode: 2,
  stdout: "bad.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\n",
  stderr: '',
  durationMs: 50,
  truncated: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  diagnostics: [
    {
      file: 'bad.ts',
      line: 1,
      column: 7,
      code: 'TS2322',
      codeNumber: 2322,
      message: 'Type mismatch',
      severity: 'error',
    },
  ],
  errorCount: 1,
  warningCount: 0,
  runnerError: false,
  ...overrides,
});

const validV = makeValidation({
  valid: true,
  exitCode: 0,
  stdout: '',
  diagnostics: [],
  errorCount: 0,
});

interface FakeSandbox {
  files: { read: jest.Mock; write: jest.Mock };
  commands: { run: jest.Mock };
  _map: Map<string, string>;
}

function makeSandbox(files: Record<string, string> = {}): FakeSandbox {
  const map = new Map(Object.entries(files));

  return {
    files: {
      read: jest.fn(async (p: string) => {
        if (map.has(p)) return map.get(p);
        const e: any = new Error('ENOENT: no such file');
        e.code = 'ENOENT';
        throw e;
      }),
      write: jest.fn(async (p: string, c: string) => {
        map.set(p, c);
      }),
    },
    commands: {
      run: jest.fn(async (cmd: string) => {
        if (cmd.includes('tail')) {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd.includes('rm -f')) {
          const m = cmd.match(/'(.+)'/);
          if (m) map.delete(m[1]);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    },
    _map: map,
  };
}

describe('RepairService', () => {
  let svc: RepairService;
  let store: { get: jest.Mock; update: jest.Mock };
  let validation: { validate: jest.Mock };
  let llm: { name: string; proposePatch: jest.Mock };
  let tokenBudget: { checkAllowed: jest.Mock; recordUsage: jest.Mock };
  let lock: {
    acquire: jest.Mock;
    release: jest.Mock;
    check: jest.Mock;
    assertHeld: jest.Mock;
    extend: jest.Mock;
    pttl: jest.Mock;
  };
  let sbx: FakeSandbox;

  beforeEach(async () => {
    store = { get: jest.fn(), update: jest.fn().mockResolvedValue(null) };
    validation = { validate: jest.fn() };
    llm = { name: 'groq', proposePatch: jest.fn() };
    tokenBudget = {
      checkAllowed: jest
        .fn()
        .mockResolvedValue({ allowed: true, used: 0, limit: 500_000, remaining: 500_000 }),
      recordUsage: jest.fn().mockResolvedValue(0),
    };
    lock = {
      acquire: jest.fn().mockResolvedValue({
        key: `session:t1:${SID}:mutate`,
        owner: 'test-owner',
        ttlMs: 600_000,
        acquiredAt: Date.now(),
      }),
      release: jest.fn().mockResolvedValue(undefined),
      check: jest.fn().mockResolvedValue({
        held: true,
        remainingMs: 599_000,
        owner: 'test-owner',
        key: `session:t1:${SID}:mutate`,
      }),
      assertHeld: jest.fn().mockResolvedValue(undefined),
      extend: jest.fn().mockResolvedValue(true),
      pttl: jest.fn().mockResolvedValue(15_000),
    };

    sbx = makeSandbox({
      [`${APP}/bad.ts`]: 'const x: number = "not a number";\n',
      [`${APP}/src/other.ts`]: 'export const other = 1;\n',
    });

    (e2b.Sandbox.connect as jest.Mock).mockReset().mockResolvedValue(sbx);

    const mod = await Test.createTestingModule({
      providers: [
        RepairService,
        { provide: SessionStore, useValue: store },
        { provide: ValidationService, useValue: validation },
        { provide: LLM_PROVIDER, useValue: llm },
        { provide: TokenBudgetService, useValue: tokenBudget },
        { provide: LockService, useValue: lock },
      ],
    }).compile();

    svc = mod.get(RepairService);
  });

  // ── Session preconditions ────────────────────────────────────────────

  it('404 when session missing', async () => {
    store.get.mockResolvedValue(null);
    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('404 when tenant mismatch', async () => {
    store.get.mockResolvedValue({ ...ready, tenantId: 'other' });
    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('410 when session stopped', async () => {
    store.get.mockResolvedValue({ ...ready, status: 'stopped' });
    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'SESSION_STOPPED' });
  });

  it('409 when session is still starting', async () => {
    store.get.mockResolvedValue({ ...ready, status: 'starting' });
    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'SESSION_NOT_READY' });
  });

  it('409 when sandbox has not been created', async () => {
    store.get.mockResolvedValue({ ...ready, sandboxId: undefined });
    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'SANDBOX_NOT_READY' });
  });

  it('baseline valid -> immediate success, no LLM call', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(validV);

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(true);
    expect(r.attempts).toEqual([]);
    expect(r.rolledBack).toBe(false);
    expect(llm.proposePatch).not.toHaveBeenCalled();
    expect(tokenBudget.checkAllowed).not.toHaveBeenCalled();
  });

  it('baseline runnerError -> no LLM call and success false', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(
      makeValidation({ runnerError: true, diagnostics: [], errorCount: 0, valid: false, exitCode: 1 }),
    );

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(false);
    expect(r.attempts).toEqual([]);
    expect(llm.proposePatch).not.toHaveBeenCalled();
    expect(tokenBudget.checkAllowed).not.toHaveBeenCalled();
  });

  // ── Core repair loop ─────────────────────────────────────────────────

  it('happy path: one Groq patch -> valid', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(validV);

    llm.proposePatch.mockResolvedValue({
      files: { 'bad.ts': 'const x: number = 5;\n' },
      rationale: 'fix literal',
      model: 'llama-3.3-70b-versatile',
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(true);
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]).toMatchObject({
      valid: true,
      diagnosticsBefore: 1,
      diagnosticsAfter: 0,
      filesTouched: ['bad.ts'],
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    expect(r.attempts[0].diffs[0].unified).toContain('-const x: number = "not a number";');
    expect(r.attempts[0].diffs[0].unified).toContain('+const x: number = 5;');
    expect(r.rolledBack).toBe(false);

    expect(store.update).toHaveBeenCalledWith(
      SID,
      expect.objectContaining({
        lastRepair: expect.objectContaining({
          success: true,
          attempts: 1,
          rolledBack: false,
          finalValid: true,
        }),
      }),
    );
  });

  it('multi-attempt: first fails, second succeeds', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(validV);

    const proposals = [
      { files: { 'bad.ts': 'const x: number = "still wrong";' } },
      { files: { 'bad.ts': 'const x: number = 5;' } },
    ];
    llm.proposePatch.mockImplementation(async () => proposals.shift());

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(true);
    expect(r.attempts).toHaveLength(2);
    expect(r.attempts[0].valid).toBe(false);
    expect(r.attempts[1].valid).toBe(true);
    expect(llm.proposePatch).toHaveBeenCalledTimes(2);
    expect(r.rolledBack).toBe(false);
  });

  it('exhausted attempts -> rollback restores original content', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation());

    const proposals = [
      { files: { 'bad.ts': 'bad1' } },
      { files: { 'bad.ts': 'bad2' } },
      { files: { 'bad.ts': 'bad3' } },
    ];
    llm.proposePatch.mockImplementation(async () => proposals.shift());

    const r = await svc.repair('t1', SID, { maxAttempts: 3 });

    expect(r.success).toBe(false);
    expect(r.attempts).toHaveLength(3);
    expect(r.rolledBack).toBe(true);

    const writes = (sbx.files.write as jest.Mock).mock.calls.filter(
      (c) => c[0] === `${APP}/bad.ts`,
    );
    const lastWrite = writes[writes.length - 1];
    expect(lastWrite?.[1]).toBe('const x: number = "not a number";\n');
  });

  it('rollback deletes files that did not exist before repair', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(makeValidation());

    llm.proposePatch.mockResolvedValue({ files: { 'new.ts': 'export const n = 1;' } });

    const r = await svc.repair('t1', SID, { maxAttempts: 1 });

    expect(r.success).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(sbx._map.has(`${APP}/new.ts`)).toBe(false);
  });

  it('rejects unsafe patch paths without writing', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValue({ files: { '../evil.ts': 'x' } });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(false);
    expect(r.attempts[0].errorCode).toBe('invalid_patch_path');
    expect(sbx.files.write).not.toHaveBeenCalled();
  });

  it('rejects edits to existing files that were not provided to the model', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValue({
      files: { 'src/other.ts': 'export const other = 2;' },
    });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(false);
    expect(r.attempts[0].errorCode).toBe('file_not_provided');
    expect(sbx.files.write).not.toHaveBeenCalled();
  });

  it('rethrows LLM_NOT_CONFIGURED as 503', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockRejectedValue(
      new AppError('LLM_NOT_CONFIGURED', 503, 'GROQ_API_KEY is not configured'),
    );

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'LLM_NOT_CONFIGURED' });
  });

  it('records no_patch_proposed when model returns empty files', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValue({ files: {} });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(false);
    expect(r.attempts[0].errorCode).toBe('no_patch_proposed');
    expect(r.rolledBack).toBe(false);
  });

  it('does not send node_modules files to the LLM even if diagnostics reference them', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(
      makeValidation({
        diagnostics: [
          {
            file: 'node_modules/foo/index.d.ts',
            line: 1,
            column: 1,
            code: 'TS2304',
            codeNumber: 2304,
            message: 'x',
            severity: 'error',
          },
        ],
      }),
    );
    llm.proposePatch.mockResolvedValue({ files: {} });

    await svc.repair('t1', SID);

    const call = llm.proposePatch.mock.calls[0][0];
    expect(Object.keys(call.files).some((p) => p.startsWith('node_modules'))).toBe(false);
  });

  it('dedups concurrent repair calls for the same session', async () => {
    store.get.mockResolvedValue(ready);
    let resolveValidation!: (v: any) => void;
    validation.validate.mockImplementation(
      () => new Promise((r) => (resolveValidation = r)),
    );

    const p1 = svc.repair('t1', SID);
    const p2 = svc.repair('t1', SID);
    await new Promise<void>((resolve) => setImmediate(resolve));
    resolveValidation(validV);

    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual(b);
    expect(validation.validate).toHaveBeenCalledTimes(1);
  });

  // ── Token budget ─────────────────────────────────────────────────────

  it('throws 429 TOKEN_BUDGET_EXCEEDED before calling LLM when budget refused', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    tokenBudget.checkAllowed.mockResolvedValueOnce({
      allowed: false,
      used: 500_000,
      limit: 500_000,
      remaining: 0,
    });

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'TOKEN_BUDGET_EXCEEDED',
      status: 429,
    });
    expect(llm.proposePatch).not.toHaveBeenCalled();
    expect(sbx.files.write).not.toHaveBeenCalled();
  });

  it('rolls back and throws TOKEN_BUDGET_EXCEEDED when budget exhausted mid-loop', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation()) // baseline
      .mockResolvedValueOnce(makeValidation()) // attempt 1 → still invalid
      .mockResolvedValueOnce(makeValidation()); // post-rollback revalidate
    tokenBudget.checkAllowed
      .mockResolvedValueOnce({ allowed: true, used: 0, limit: 500_000, remaining: 500_000 })
      .mockResolvedValueOnce({ allowed: false, used: 500_000, limit: 500_000, remaining: 0 });
    llm.proposePatch.mockResolvedValue({
      files: { 'bad.ts': 'const x: number = 5;' },
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'TOKEN_BUDGET_EXCEEDED',
      status: 429,
    });

    expect(llm.proposePatch).toHaveBeenCalledTimes(1);
    const writes = (sbx.files.write as jest.Mock).mock.calls.filter(
      (c) => c[0] === `${APP}/bad.ts`,
    );
    expect(writes.length).toBeGreaterThanOrEqual(2);
    const lastWrite = writes[writes.length - 1];
    expect(lastWrite?.[1]).toBe('const x: number = "not a number";\n');
  });

  it('happy path records LLM token usage', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation()).mockResolvedValueOnce(validV);
    llm.proposePatch.mockResolvedValue({
      files: { 'bad.ts': 'const x: number = 5;' },
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(true);
    expect(tokenBudget.recordUsage).toHaveBeenCalledWith('t1', 150);
  });

  it('skips usage recording when LLM reports zero tokens', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation()).mockResolvedValueOnce(validV);
    llm.proposePatch.mockResolvedValue({
      files: { 'bad.ts': 'const x: number = 5;' },
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });

    await svc.repair('t1', SID);

    expect(tokenBudget.recordUsage).not.toHaveBeenCalled();
  });

  it('records usage even when no patch proposed', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValue({
      files: {},
      usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
    });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(false);
    expect(tokenBudget.recordUsage).toHaveBeenCalledWith('t1', 70);
  });

  it('fails closed with 503 when checkAllowed throws (DB error)', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    tokenBudget.checkAllowed.mockRejectedValueOnce(new Error('connection refused'));

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'TOKEN_BUDGET_UNAVAILABLE',
      status: 503,
    });

    expect(llm.proposePatch).not.toHaveBeenCalled();
    expect(sbx.files.write).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when recordUsage throws after LLM call', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    tokenBudget.checkAllowed.mockResolvedValueOnce({
      allowed: true,
      used: 0,
      limit: 500_000,
      remaining: 500_000,
    });
    llm.proposePatch.mockResolvedValue({
      files: { 'bad.ts': 'const x: number = 5;' },
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });
    tokenBudget.recordUsage.mockRejectedValueOnce(new Error('db down'));

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'TOKEN_RECORDING_UNAVAILABLE',
      status: 503,
    });

    expect(llm.proposePatch).toHaveBeenCalledTimes(1);
    expect(sbx.files.write).not.toHaveBeenCalled();
  });

  // ── 5e: cross-replica lock ───────────────────────────────────────────

  it('acquires and releases the session mutation lock around a repair', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(validV);

    await svc.repair('t1', SID);

    expect(lock.acquire).toHaveBeenCalledWith(
      LockService.sessionMutateKey(SID, 't1'),
      expect.any(Number),
    );
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('uses tenant-scoped lock key so a leaked sessionId from another tenant cannot contend', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(validV);

    await svc.repair('t1', SID);

    const expectedKey = LockService.sessionMutateKey(SID, 't1');
    expect(expectedKey).toContain('t1');
    expect(lock.acquire).toHaveBeenCalledWith(expectedKey, expect.any(Number));
  });

  it('returns 409 REPAIR_IN_PROGRESS with pttl-based retryAfterMs when lock contended', async () => {
    store.get.mockResolvedValue(ready);
    lock.acquire.mockResolvedValueOnce(null);
    lock.pttl.mockResolvedValueOnce(42_000);

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'REPAIR_IN_PROGRESS',
      status: 409,
      meta: { retryAfterMs: 42_000 },
    });

    expect(lock.pttl).toHaveBeenCalledWith(LockService.sessionMutateKey(SID, 't1'));
    expect(llm.proposePatch).not.toHaveBeenCalled();
    expect(tokenBudget.checkAllowed).not.toHaveBeenCalled();
    expect(lock.release).not.toHaveBeenCalled();
  });

  it('falls back to default retryAfterMs when pttl reports missing/expired key', async () => {
    store.get.mockResolvedValue(ready);
    lock.acquire.mockResolvedValueOnce(null);
    lock.pttl.mockResolvedValueOnce(-2); // key does not exist

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'REPAIR_IN_PROGRESS',
      status: 409,
      meta: { retryAfterMs: 5_000 },
    });
  });

  it('falls back to default retryAfterMs when pttl errors (returns -1)', async () => {
    store.get.mockResolvedValue(ready);
    lock.acquire.mockResolvedValueOnce(null);
    lock.pttl.mockResolvedValueOnce(-1); // Redis error

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'REPAIR_IN_PROGRESS',
      status: 409,
      meta: { retryAfterMs: 5_000 },
    });
  });

  it('releases the lock even when repair throws', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    tokenBudget.checkAllowed.mockRejectedValueOnce(new Error('db down'));

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({
      code: 'TOKEN_BUDGET_UNAVAILABLE',
    });

    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('same-replica concurrent repairs share one promise (inFlight beats lock)', async () => {
    store.get.mockResolvedValue(ready);
    let resolveValidation!: (v: any) => void;
    validation.validate.mockImplementation(
      () => new Promise((r) => (resolveValidation = r)),
    );

    const p1 = svc.repair('t1', SID);
    const p2 = svc.repair('t1', SID);
    await new Promise<void>((resolve) => setImmediate(resolve));
    resolveValidation(validV);

    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual(b);
    expect(lock.acquire).toHaveBeenCalledTimes(1);
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('inFlight.delete runs before lock.release so a post-finish caller cannot hit stale promise', async () => {
    // Ordering test: after the first repair settles, inFlight must be cleared
    // BEFORE lock is released. Otherwise a caller arriving between the two
    // operations would see inFlight still holding the resolved promise, receive
    // a stale result, and never issue its own repair.
    store.get.mockResolvedValue(ready);

    let resolveFirstValidation!: (v: any) => void;
    validation.validate
      .mockReturnValueOnce(new Promise((r) => (resolveFirstValidation = r)))
      .mockResolvedValueOnce(validV);

    let releaseResolve!: () => void;
    lock.release.mockImplementationOnce(
      () => new Promise<void>((r) => (releaseResolve = r)),
    );

    const first = svc.repair('t1', SID);
    resolveFirstValidation(validV);
    await new Promise<void>((resolve) => setImmediate(resolve));

    // At this point release() has been called but not resolved.
    // A new call must NOT receive the stale resolved promise — it must run
    // a fresh repair (a new validation call is the observable signal).
    expect(lock.release).toHaveBeenCalledTimes(1);
    const second = svc.repair('t1', SID);
    releaseResolve();
    await Promise.all([first, second]);

    // The second repair invoked its own validation (distinct from the first).
    expect(validation.validate).toHaveBeenCalledTimes(2);
  });

  it('assertHeld is called before store.update in finish()', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(validV);

    await svc.repair('t1', SID);

    expect(lock.assertHeld).toHaveBeenCalled();
    // store.update happens only after assertHeld resolved
    const assertOrder = (lock.assertHeld as jest.Mock).mock.invocationCallOrder[0];
    const updateOrder = (store.update as jest.Mock).mock.invocationCallOrder[0];
    expect(assertOrder).toBeLessThan(updateOrder);
  });

  it('skips store.update when lock is lost before finish', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(validV);
    lock.assertHeld.mockRejectedValueOnce(new Error('Lock lost for key=...'));

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(true);
    expect(store.update).not.toHaveBeenCalled();
  });

  it('rollback is skipped (rolledBack=false) when lock is lost', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation()) // baseline
      .mockResolvedValueOnce(makeValidation()) // attempt 1 still invalid
      .mockResolvedValueOnce(makeValidation()); // post-rollback revalidate (will not run)
    llm.proposePatch.mockResolvedValue({ files: { 'bad.ts': 'bad1' } });

    // Lock is held through the attempt loop, but lost right before rollback.
    // The first assertHeld call (from finish after rollback) is not reached;
    // rollback's assertHeld is the one that rejects.
    let assertCount = 0;
    lock.assertHeld.mockImplementation(() => {
      assertCount++;
      // Allow the first call (during finish after the loop if reached) —
      // reject the rollback's pre-check.
      if (assertCount === 1) {
        // If rollback runs first, this is the rollback check.
        // If finish runs first (no rollback requested), this is the finish check.
        return Promise.reject(new Error('Lock lost'));
      }
      return Promise.resolve();
    });

    const r = await svc.repair('t1', SID, { maxAttempts: 1 });

    expect(r.success).toBe(false);
    expect(r.rolledBack).toBe(false);
  });
});