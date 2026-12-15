import { JsonLogger } from './json-logger';

describe('JsonLogger', () => {
  let writeSpy: jest.SpyInstance;

  beforeEach(() => {
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    writeSpy.mockRestore();
  });

  const lastLine = (): any => {
    const call = writeSpy.mock.calls[writeSpy.mock.calls.length - 1][0] as string;
    return JSON.parse(call.trim());
  };

  it('log() writes JSON with info level and context', () => {
    const logger = new JsonLogger();
    logger.log('hello world', 'MyCtx');
    const entry = lastLine();
    expect(entry.level).toBe('info');
    expect(entry.msg).toBe('hello world');
    expect(entry.context).toBe('MyCtx');
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('warn / debug / verbose map to correct levels', () => {
    const logger = new JsonLogger();
    logger.warn('w', 'c');
    expect(lastLine().level).toBe('warn');
    logger.debug('d', 'c');
    expect(lastLine().level).toBe('debug');
    logger.verbose('v', 'c');
    expect(lastLine().level).toBe('trace');
  });

  it('error() with 2 args → context', () => {
    const logger = new JsonLogger();
    logger.error('oops', 'Ctx');
    const entry = lastLine();
    expect(entry.level).toBe('error');
    expect(entry.msg).toBe('oops');
    expect(entry.context).toBe('Ctx');
    expect(entry.stack).toBeUndefined();
  });

  it('error() with 3 args → stack + context', () => {
    const logger = new JsonLogger();
    logger.error('oops', 'Error: at foo', 'Ctx');
    const entry = lastLine();
    expect(entry.msg).toBe('oops');
    expect(entry.stack).toBe('Error: at foo');
    expect(entry.context).toBe('Ctx');
  });

  it('serializes non-string messages safely', () => {
    const logger = new JsonLogger();
    logger.log({ a: 1, b: 'x' } as any, 'Ctx');
    const entry = lastLine();
    expect(JSON.parse(entry.msg)).toEqual({ a: 1, b: 'x' });
  });

  it('handles circular message without throwing', () => {
    const logger = new JsonLogger();
    const circular: any = { a: 1 };
    circular.self = circular;
    logger.log(circular, 'Ctx');
    expect(lastLine().msg).toBe('[object Object]');
  });
});