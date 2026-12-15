import { parseTscDiagnostics } from './tsc-parser';

describe('parseTscDiagnostics', () => {
  it('returns [] for empty input', () => {
    expect(parseTscDiagnostics('')).toEqual([]);
  });

  it('parses a single file diagnostic', () => {
    const out = parseTscDiagnostics(
      "bad.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\n"
    );
    expect(out).toEqual([
      {
        file: 'bad.ts',
        line: 1,
        column: 7,
        code: 'TS2322',
        codeNumber: 2322,
        message: "Type 'string' is not assignable to type 'number'.",
        severity: 'error',
      },
    ]);
  });

  it('strips the appDir prefix from absolute paths', () => {
    const out = parseTscDiagnostics(
      `/home/user/app/src/App.tsx(12,5): error TS2304: Cannot find name 'foo'.`
    );
    expect(out[0].file).toBe('src/App.tsx');
  });

  it('parses multiple diagnostics and ignores noise', () => {
    const raw = [
      "src/a.ts(1,1): error TS2304: Cannot find name 'x'.",
      'Found 1 error.',
      "src/b.tsx(3,9): warning TS6133: 'y' is declared but its value is never read.",
    ].join('\n');
    const out = parseTscDiagnostics(raw);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ file: 'src/b.tsx', line: 3, column: 9, severity: 'warning' });
  });

  it('parses project-level diagnostics without a location', () => {
    const out = parseTscDiagnostics("error TS5058: The specified path does not exist: 'tsconfig.json'.");
    expect(out).toEqual([
      expect.objectContaining({ file: '', line: 0, column: 0, code: 'TS5058', severity: 'error' }),
    ]);
  });

  it('deduplicates identical diagnostics', () => {
    const line = 'bad.ts(1,7): error TS2322: bad';
    const out = parseTscDiagnostics(`${line}\n${line}`);
    expect(out).toHaveLength(1);
  });

  it('caps at 200 diagnostics', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `f${i}.ts(1,1): error TS2322: msg ${i}`);
    const out = parseTscDiagnostics(lines.join('\n'));
    expect(out).toHaveLength(200);
  });
});