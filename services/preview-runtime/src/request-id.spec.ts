import { sanitizeRequestId, requestIdHook, generateRequestId, REQUEST_ID_HEADER } from './request-id';

describe('request-id helpers', () => {
  it('sanitizeRequestId accepts valid ids', () => {
    expect(sanitizeRequestId('abc-123')).toBe('abc-123');
    expect(sanitizeRequestId('  abc_123.xyz  ')).toBe('abc_123.xyz');
    expect(sanitizeRequestId('a'.repeat(128))).toBe('a'.repeat(128));
  });

  it('sanitizeRequestId rejects invalid ids', () => {
    expect(sanitizeRequestId('')).toBeNull();
    expect(sanitizeRequestId('has spaces')).toBeNull();
    expect(sanitizeRequestId('has/slash')).toBeNull();
    expect(sanitizeRequestId('a'.repeat(200))).toBeNull();
    expect(sanitizeRequestId(123)).toBeNull();
    expect(sanitizeRequestId(null)).toBeNull();
    expect(sanitizeRequestId(undefined)).toBeNull();
  });

  it('generateRequestId returns a UUID', () => {
    expect(generateRequestId()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('requestIdHook uses incoming x-request-id when valid', () => {
    const req: any = { headers: { [REQUEST_ID_HEADER]: 'req-abc' } };
    const reply = { header: jest.fn() };
    const done = jest.fn();
    requestIdHook(req, reply, done);
    expect(req.requestId).toBe('req-abc');
    expect(reply.header).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'req-abc');
    expect(done).toHaveBeenCalled();
  });

  it('requestIdHook generates a UUID when missing', () => {
    const req: any = { headers: {} };
    const reply = { header: jest.fn() };
    requestIdHook(req, reply, jest.fn());
    expect(req.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(reply.header).toHaveBeenCalledWith(REQUEST_ID_HEADER, req.requestId);
  });

  it('requestIdHook generates a UUID when incoming is invalid', () => {
    const req: any = { headers: { [REQUEST_ID_HEADER]: 'bad value!' } };
    const reply = { header: jest.fn() };
    requestIdHook(req, reply, jest.fn());
    expect(req.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});