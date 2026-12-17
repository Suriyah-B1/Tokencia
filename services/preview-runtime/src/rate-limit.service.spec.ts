jest.mock('./config', () => ({
  config: { redisUrl: '' },
  isProd: false,
}));

import { RateLimitService } from './rate-limit.service';

describe('RateLimitService (memory mode)', () => {
  let svc: RateLimitService;

  beforeEach(() => {
    svc = new RateLimitService();
  });

  afterEach(async () => {
    await svc.onApplicationShutdown();
  });

  it('allows within limit', async () => {
    const d = await svc.consume('session_create', 'demo', 3, 3600);
    expect(d).toMatchObject({ allowed: true, limit: 3, remaining: 2 });
  });

  it('blocks once limit is reached', async () => {
    await svc.consume('repair', 'demo', 2, 3600);
    await svc.consume('repair', 'demo', 2, 3600);
    const d = await svc.consume('repair', 'demo', 2, 3600);
    expect(d.allowed).toBe(false);
    expect(d.remaining).toBe(0);
  });

  it('different tenants have independent counters', async () => {
    await svc.consume('api_request', 'tenantA', 1, 60);
    const d = await svc.consume('api_request', 'tenantB', 1, 60);
    expect(d.allowed).toBe(true);
  });

  it('different buckets have independent counters', async () => {
    await svc.consume('session_create', 'demo', 1, 3600);
    const d = await svc.consume('api_request', 'demo', 1, 60);
    expect(d.allowed).toBe(true);
  });

  it('resets after window elapses', async () => {
    // Fix a stable point on a 60s boundary and control Date.now()
    let fakeNowMs = 1_700_000_040_000; // = 1_700_000_040 s, a multiple of 60
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);

    try {
      const d1 = await svc.consume('api_request', 'demo', 1, 60);
      expect(d1.allowed).toBe(true);
      expect(d1.remaining).toBe(0);

      const d2 = await svc.consume('api_request', 'demo', 1, 60);
      expect(d2.allowed).toBe(false);

      // Advance past the current 60s window
      fakeNowMs += 61 * 1000;

      const d3 = await svc.consume('api_request', 'demo', 1, 60);
      expect(d3.allowed).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });
});