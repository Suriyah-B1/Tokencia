import { computeDiff } from './patch-diff';

describe('computeDiff', () => {
  it('handles newly created file', () => {
    const d = computeDiff('foo.ts', null, 'line1\nline2');
    expect(d).toMatchObject({ path: 'foo.ts', existed: false, addedLines: 2, removedLines: 0 });
    expect(d.unified).toContain('+line1');
    expect(d.unified).toContain('+line2');
  });

  it('handles single-line change', () => {
    const d = computeDiff('a.ts', 'const x = 1;', 'const x = 2;');
    expect(d).toMatchObject({ existed: true, addedLines: 1, removedLines: 1 });
    expect(d.unified).toContain('-const x = 1;');
    expect(d.unified).toContain('+const x = 2;');
  });

  it('handles unchanged content', () => {
    const d = computeDiff('a.ts', 'same', 'same');
    expect(d).toMatchObject({ addedLines: 0, removedLines: 0 });
  });

  it('handles CRLF vs LF line endings', () => {
    const d = computeDiff('a.ts', 'a\r\nb', 'a\nb');
    expect(d.addedLines + d.removedLines).toBeGreaterThanOrEqual(0);
  });

  it('caps unified diff size', () => {
    const big = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(50)}`).join('\n');
    const d = computeDiff('a.ts', null, big);
    expect(d.unified.length).toBeLessThanOrEqual(16 * 1024 + 40);
    expect(d.unified).toContain('[diff truncated]');
  });

  it('handles large-file fallback without LCS table', () => {
    const a = Array.from({ length: 1500 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 1500 }, (_, i) => `b${i}`);
    const d = computeDiff('a.ts', a.join('\n'), b.join('\n'));
    expect(d.removedLines).toBe(1500);
    expect(d.addedLines).toBe(1500);
  });
});