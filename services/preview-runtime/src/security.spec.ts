import { AuthGuard } from './security';

describe('AuthGuard (per-tenant API keys)', () => {
  let apiKeys: { authenticate: jest.Mock };
  let guard: AuthGuard;

  const mkCtx = (headers: Record<string, string>): any => ({
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
    }),
  });

  beforeEach(() => {
    apiKeys = { authenticate: jest.fn() };
    guard = new AuthGuard(apiKeys as any);
  });

  it('rejects missing x-api-key', async () => {
    await expect(guard.canActivate(mkCtx({}))).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
    expect(apiKeys.authenticate).not.toHaveBeenCalled();
  });

  it('rejects invalid API key', async () => {
    apiKeys.authenticate.mockResolvedValueOnce(null);
    await expect(guard.canActivate(mkCtx({ 'x-api-key': 'bad' }))).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('accepts valid key and sets tenantId from DB', async () => {
    apiKeys.authenticate.mockResolvedValueOnce({ id: 'id1', tenantId: 'tenantA', keyPrefix: 'tks_aaa' });
    const req: any = { headers: { 'x-api-key': 'tks_a_b' } };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) };
    const ok = await guard.canActivate(ctx as any);
    expect(ok).toBe(true);
    expect(req.tenantId).toBe('tenantA');
    expect(req.apiKeyId).toBe('id1');
    expect(req.apiKeyPrefix).toBe('tks_aaa');
  });

  it('ignores x-tenant-id header — tenant always from DB', async () => {
    apiKeys.authenticate.mockResolvedValueOnce({ id: 'id1', tenantId: 'tenantA', keyPrefix: 'tks_aaa' });
    const req: any = {
      headers: {
        'x-api-key': 'tks_a_b',
        'x-tenant-id': 'tenantB',
      },
    };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) };
    await guard.canActivate(ctx as any);
    expect(req.tenantId).toBe('tenantA');
  });

  it('accepts Authorization: Bearer <key>', async () => {
    apiKeys.authenticate.mockResolvedValueOnce({ id: 'id1', tenantId: 'tenantA', keyPrefix: 'tks_aaa' });
    const req: any = { headers: { authorization: 'Bearer tks_x_y' } };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) };
    const ok = await guard.canActivate(ctx as any);
    expect(ok).toBe(true);
    expect(apiKeys.authenticate).toHaveBeenCalledWith('tks_x_y');
  });
});