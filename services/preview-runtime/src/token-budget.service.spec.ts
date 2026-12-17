import { TokenBudgetService } from './token-budget.service';

jest.mock('./config', () => ({
  config: { maxTokensPerDayPerTenant: 10_000 },
  isProd: false,
}));

describe('TokenBudgetService', () => {
  let db: { isEnabled: boolean; query: jest.Mock };
  let svc: TokenBudgetService;

  beforeEach(() => {
    db = { isEnabled: true, query: jest.fn() };
    svc = new TokenBudgetService(db as any);
  });

  describe('checkAllowed', () => {
    it('allowed=true when dev (db disabled)', async () => {
      db.isEnabled = false;
      const b = await svc.checkAllowed('demo', 5000);
      expect(b.allowed).toBe(true);
    });

    it('allowed=true when remaining >= estimate', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ total: '2000' }] });
      const b = await svc.checkAllowed('demo', 5000);
      expect(b).toMatchObject({ allowed: true, used: 2000, limit: 10000, remaining: 8000 });
    });

    it('allowed=false when remaining < estimate', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ total: '9000' }] });
      const b = await svc.checkAllowed('demo', 5000);
      expect(b).toMatchObject({ allowed: false, used: 9000, remaining: 1000 });
    });

    it('allowed=false (fail-closed) on DB error', async () => {
      db.query.mockRejectedValueOnce(new Error('connection lost'));
      const b = await svc.checkAllowed('demo', 5000);
      expect(b.allowed).toBe(false);
    });
  });

  describe('recordUsage', () => {
    it('upserts and returns new total', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ total_tokens: '1200' }] });
      const total = await svc.recordUsage('demo', 300);
      expect(total).toBe(1200);
    });

    it('no-op for zero tokens', async () => {
      await svc.recordUsage('demo', 0);
      expect(db.query).not.toHaveBeenCalled();
    });

    it('no-op when DB disabled', async () => {
      db.isEnabled = false;
      expect(await svc.recordUsage('demo', 100)).toBe(0);
    });
  });

  describe('getToday', () => {
    it('returns 0 when DB disabled', async () => {
      db.isEnabled = false;
      expect(await svc.getToday('demo')).toBe(0);
    });

    it('returns total from row', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ total: '4200' }] });
      expect(await svc.getToday('demo')).toBe(4200);
    });
  });
});