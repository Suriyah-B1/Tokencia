import { Test } from '@nestjs/testing';
import { ValidationService } from './validation.service';
import { SessionStore } from './session.store';
import * as e2b from 'e2b';

jest.mock('e2b', () => ({ Sandbox: { connect: jest.fn() } }));

const MAX_LINE_LENGTH_PLUS_MARKER = 4000 + 32;

const SID = '00000000-0000-0000-0000-000000000000';
const ready = {
  sessionId: SID, tenantId: 't1', previewUrl: '', status: 'ready' as const,
  createdAt: 0, sandboxId: 'sbx-1',
};

const fakeExec = (r: any) => ({ commands: { run: jest.fn().mockResolvedValue(r) } });

describe('ValidationService', () => {
  let svc: ValidationService;
  let store: { get: jest.Mock; update: jest.Mock };

  beforeEach(async () => {
    store = { get: jest.fn(), update: jest.fn().mockResolvedValue(null) };
    const mod = await Test.createTestingModule({
      providers: [ValidationService, { provide: SessionStore, useValue: store }],
    }).compile();
    svc = mod.get(ValidationService);
    (e2b.Sandbox.connect as jest.Mock).mockReset();
  });

  it('404 when session missing', async () => {
    store.get.mockResolvedValue(null);
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('404 when tenant mismatch', async () => {
    store.get.mockResolvedValue({ ...ready, tenantId: 'other' });
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('409 when sandbox not ready', async () => {
    store.get.mockResolvedValue({ ...ready, sandboxId: undefined });
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'SANDBOX_NOT_READY' });
  });

  it('410 when session stopped', async () => {
    store.get.mockResolvedValue({ ...ready, status: 'stopped' });
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'SESSION_STOPPED' });
  });

  it('409 SESSION_NOT_READY while starting even if sandboxId is set', async () => {
    store.get.mockResolvedValue({ ...ready, status: 'starting' });
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'SESSION_NOT_READY' });
  });

  it('valid=true on exit 0', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: 0, stdout: '', stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r).toMatchObject({ valid: true, exitCode: 0, truncated: false });
  });

  it('valid=true -> empty diagnostics, counts 0, runnerError=false', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: 0, stdout: '', stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r.diagnostics).toEqual([]);
    expect(r.errorCount).toBe(0);
    expect(r.warningCount).toBe(0);
    expect(r.runnerError).toBe(false);
  });

  it('valid=false and preserves raw diagnostics', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(
      fakeExec({ exitCode: 1, stdout: 'src/App.tsx(3,5): error TS2322: bad type', stderr: '' }),
    );
    const r = await svc.validate('t1', SID);
    expect(r.valid).toBe(false);
    expect(r.stdout).toContain('TS2322');
  });

  it('parses tsc output into structured diagnostics', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(
      fakeExec({ exitCode: 2, stdout: 'src/App.tsx(3,5): error TS2322: bad type\n', stderr: '' }),
    );
    const r = await svc.validate('t1', SID);
    expect(r.diagnostics).toEqual([
      {
        file: 'src/App.tsx',
        line: 3,
        column: 5,
        code: 'TS2322',
        codeNumber: 2322,
        message: 'bad type',
        severity: 'error',
      },
    ]);
    expect(r.errorCount).toBe(1);
    expect(r.warningCount).toBe(0);
    expect(r.runnerError).toBe(false);
  });

  it('runnerError=true when exit non-zero with no parseable tsc diagnostics', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(
      fakeExec({ exitCode: 1, stdout: 'pnpm: something crashed\n', stderr: '' }),
    );
    const r = await svc.validate('t1', SID);
    expect(r.valid).toBe(false);
    expect(r.diagnostics).toEqual([]);
    expect(r.runnerError).toBe(true);
  });

  it('exit code null -> treated as failure with exitCode -1', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: undefined, stdout: '', stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r).toMatchObject({ valid: false, exitCode: -1 });
  });

  it('retries transient connect failure then succeeds', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock)
      .mockRejectedValueOnce(new Error('network hiccup'))
      .mockResolvedValueOnce(fakeExec({ exitCode: 0, stdout: '', stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r.valid).toBe(true);
    expect(e2b.Sandbox.connect).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry permanent connect failure', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockRejectedValue(new Error('sandbox not found'));
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    expect(e2b.Sandbox.connect).toHaveBeenCalledTimes(1);
  });

  it('maps timeout -> VALIDATION_TIMEOUT', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue({
      commands: { run: jest.fn().mockRejectedValue(new Error('command timed out')) },
    });
    await expect(svc.validate('t1', SID)).rejects.toMatchObject({ code: 'VALIDATION_TIMEOUT' });
  });

  it('dedups concurrent calls for the same session', async () => {
    store.get.mockResolvedValue(ready);
    let resolveRun!: (v: any) => void;
    const run = jest.fn().mockReturnValue(new Promise((r) => (resolveRun = r)));
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue({ commands: { run } });

    const p1 = svc.validate('t1', SID);
    const p2 = svc.validate('t1', SID);
    resolveRun({ exitCode: 0, stdout: '', stderr: '' });
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual(b);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('truncates very large stdout while keeping the prefix', async () => {
    store.get.mockResolvedValue(ready);
    const huge = 'A'.repeat(600_000); // 600 KB
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: 1, stdout: huge, stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r.truncated).toBe(true);
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stdout.startsWith('AAAA')).toBe(true);
    expect(Buffer.byteLength(r.stdout, 'utf8')).toBeLessThanOrEqual(480 * 1024);
  });

  it('caps single very long line', async () => {
    store.get.mockResolvedValue(ready);
    const line = 'x'.repeat(20_000);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: 1, stdout: line, stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r.stdout).toContain('[line truncated]');
    expect(r.stdout.length).toBeLessThanOrEqual(MAX_LINE_LENGTH_PLUS_MARKER);
  });

  it('persists lastValidation summary on the session record', async () => {
    store.get.mockResolvedValue(ready);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(
      fakeExec({ exitCode: 2, stdout: 'bad.ts(1,7): error TS2322: nope\n', stderr: '' }),
    );
    await svc.validate('t1', SID);
    expect(store.update).toHaveBeenCalledWith(SID, {
      lastValidation: expect.objectContaining({
        valid: false,
        exitCode: 2,
        errorCount: 1,
        warningCount: 0,
        runnerError: false,
        diagnostics: [expect.objectContaining({ code: 'TS2322', file: 'bad.ts', line: 1, column: 7 })],
      }),
    });
  });

  it('validation still succeeds when summary persistence fails', async () => {
    store.get.mockResolvedValue(ready);
    store.update.mockRejectedValue(new Error('redis down'));
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: 0, stdout: '', stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r.valid).toBe(true);
  });

  it('caps persisted diagnostics at 50 entries', async () => {
    store.get.mockResolvedValue(ready);
    const lines = Array.from({ length: 80 }, (_, i) => `f${i}.ts(1,1): error TS2322: msg ${i}`).join('\n');
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue(fakeExec({ exitCode: 2, stdout: lines + '\n', stderr: '' }));
    const r = await svc.validate('t1', SID);
    expect(r.diagnostics.length).toBe(80); // full list in the response
    const arg = store.update.mock.calls[0][1].lastValidation;
    expect(arg.diagnostics.length).toBe(50);
    expect(arg.diagnosticsTruncated).toBe(true);
  });
});