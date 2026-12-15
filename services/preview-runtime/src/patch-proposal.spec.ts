import { parsePatchProposal } from './patch-proposal';

describe('parsePatchProposal', () => {
  it('parses a valid proposal', () => {
    const r = parsePatchProposal(
      JSON.stringify({ files: { 'bad.ts': 'const x: number = 5;' }, rationale: 'fix' }),
    );
    expect(r).toEqual({
      files: { 'bad.ts': 'const x: number = 5;' },
      rationale: 'fix',
    });
  });

  it('strips markdown fences', () => {
    const r = parsePatchProposal('```json\n{"files":{"a.ts":"x"}}\n```');
    expect(r.files).toEqual({ 'a.ts': 'x' });
  });

  it('rejects invalid JSON', () => {
    expect(() => parsePatchProposal('not json')).toThrow();
  });

  it('rejects wrong schema', () => {
    expect(() => parsePatchProposal(JSON.stringify({ files: [] }))).toThrow();
  });

  it('rejects empty output', () => {
    expect(() => parsePatchProposal('')).toThrow();
  });

  it('rejects response larger than 1 MB', () => {
    const huge = '{"files":{"a.ts":"' + 'x'.repeat(1024 * 1024 + 100) + '"}}';
    expect(() => parsePatchProposal(huge)).toThrow(/exceeds/);
  });

  it('rejects more than 10 files', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 11; i++) files[`f${i}.ts`] = 'x';
    expect(() => parsePatchProposal(JSON.stringify({ files }))).toThrow(/maximum is 10/);
  });

  it('truncates long rationale', () => {
    const r = parsePatchProposal(
      JSON.stringify({ files: { 'a.ts': 'x' }, rationale: 'y'.repeat(5000) }),
    );
    expect(r.rationale?.length).toBeLessThanOrEqual(2001);
    expect(r.rationale?.endsWith('…')).toBe(true);
  });

  it('rejects non-string file content', () => {
    expect(() => parsePatchProposal(JSON.stringify({ files: { 'a.ts': 123 } }))).toThrow();
  });
});