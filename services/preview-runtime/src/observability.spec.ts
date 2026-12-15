import { withSpan } from './observability';

describe('withSpan', () => {
  it('returns callback result', async () => {
    const r = await withSpan('test.span', { k: 'v' }, async () => 42);
    expect(r).toBe(42);
  });

  it('rethrows callback errors', async () => {
    await expect(
      withSpan('test.span', {}, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('tolerates undefined attribute values', async () => {
    const r = await withSpan(
      'test.span',
      { a: undefined, b: 1, c: 'x', d: true },
      async () => 'ok',
    );
    expect(r).toBe('ok');
  });
});