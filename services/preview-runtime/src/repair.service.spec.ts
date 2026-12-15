import { Test } from '@nestjs/testing';
import { RepairService } from './repair.service';
import { SessionStore } from './session.store';
import { ValidationService } from './validation.service';
import { LLM_PROVIDER } from './llm.token';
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
  let sbx: FakeSandbox;

  beforeEach(async () => {
    store = { get: jest.fn(), update: jest.fn().mockResolvedValue(null) };
    validation = { validate: jest.fn() };
    llm = { name: 'groq', proposePatch: jest.fn() };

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
      ],
    }).compile();

    svc = mod.get(RepairService);
  });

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
  });

  it('happy path: one Groq patch -> valid', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate
      .mockResolvedValueOnce(makeValidation())
      .mockResolvedValueOnce(validV);

    llm.proposePatch.mockResolvedValueOnce({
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

    llm.proposePatch
      .mockResolvedValueOnce({ files: { 'bad.ts': 'const x: number = "still wrong";' } })
      .mockResolvedValueOnce({ files: { 'bad.ts': 'const x: number = 5;' } });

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

    llm.proposePatch
      .mockResolvedValueOnce({ files: { 'bad.ts': 'bad1' } })
      .mockResolvedValueOnce({ files: { 'bad.ts': 'bad2' } })
      .mockResolvedValueOnce({ files: { 'bad.ts': 'bad3' } });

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

    llm.proposePatch.mockResolvedValueOnce({ files: { 'new.ts': 'export const n = 1;' } });

    const r = await svc.repair('t1', SID, { maxAttempts: 1 });

    expect(r.success).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(sbx._map.has(`${APP}/new.ts`)).toBe(false);
  });

  it('rejects unsafe patch paths without writing', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValueOnce({ files: { '../evil.ts': 'x' } });

    const r = await svc.repair('t1', SID);

    expect(r.success).toBe(false);
    expect(r.attempts[0].errorCode).toBe('invalid_patch_path');
    expect(sbx.files.write).not.toHaveBeenCalled();
  });

  it('rejects edits to existing files that were not provided to the model', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValueOnce({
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
    llm.proposePatch.mockRejectedValueOnce(
      new AppError('LLM_NOT_CONFIGURED', 503, 'GROQ_API_KEY is not configured'),
    );

    await expect(svc.repair('t1', SID)).rejects.toMatchObject({ code: 'LLM_NOT_CONFIGURED' });
  });

  it('records no_patch_proposed when model returns empty files', async () => {
    store.get.mockResolvedValue(ready);
    validation.validate.mockResolvedValueOnce(makeValidation());
    llm.proposePatch.mockResolvedValueOnce({ files: {} });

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
    llm.proposePatch.mockResolvedValueOnce({ files: {} });

    await svc.repair('t1', SID);

    const call = llm.proposePatch.mock.calls[0][0];
    expect(Object.keys(call.files).some((p) => p.startsWith('node_modules'))).toBe(false);
  });

  it('dedups concurrent repair calls for the same session', async () => {
    store.get.mockResolvedValue(ready);
    let resolveValidation!: (v: any) => void;
    validation.validate.mockReturnValueOnce(new Promise((r) => (resolveValidation = r)));

    const p1 = svc.repair('t1', SID);
    const p2 = svc.repair('t1', SID);
    resolveValidation(validV);

    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual(b);
    expect(validation.validate).toHaveBeenCalledTimes(1);
  });
});