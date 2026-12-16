import { SessionRepository } from './session.repository';

const SID = '11111111-1111-4111-8111-111111111111';

const makeRow = (overrides: Record<string, unknown> = {}) => ({
  session_id: SID,
  tenant_id: 'demo',
  status: 'ready',
  sandbox_id: 'sbx-1',
  preview_url: 'https://x.on.expo.app',
  exp_url: 'https://x.on.expo.app',
  error: null,
  idempotency_key: null,
  last_validation: null,
  last_repair: null,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  updated_at: new Date('2026-01-01T00:00:00.000Z'),
  expires_at: new Date('2026-01-01T00:30:00.000Z'),
  ...overrides,
});

describe('SessionRepository', () => {
  let db: { isEnabled: boolean; query: jest.Mock; withTransaction: jest.Mock };
  let repo: SessionRepository;

  beforeEach(() => {
    db = { isEnabled: true, query: jest.fn(), withTransaction: jest.fn() };
    repo = new SessionRepository(db as any);
  });

  it('isEnabled reflects db.isEnabled', () => {
    expect(repo.isEnabled).toBe(true);
    db.isEnabled = false;
    expect(repo.isEnabled).toBe(false);
  });

  describe('upsert', () => {
    it('throws when db disabled', async () => {
      db.isEnabled = false;
      await expect(
        repo.upsert({ sessionId: SID, tenantId: 'demo', previewUrl: '', status: 'starting', createdAt: 1 }),
      ).rejects.toThrow();
    });

    it('issues INSERT ... ON CONFLICT with correct params', async () => {
      db.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
      await repo.upsert({ sessionId: SID, tenantId: 'demo', previewUrl: 'https://x', status: 'starting', createdAt: 1000 });
      const [sql, params] = db.query.mock.calls[0];
      expect(sql).toContain('INSERT INTO sessions');
      expect(sql).toContain('ON CONFLICT (session_id) DO UPDATE');
      expect(params[0]).toBe(SID);
      expect(params[1]).toBe('demo');
      expect(params[2]).toBe('starting');
      expect(params[3]).toBeNull();
      expect(params[10]).toBe(1000);
      expect(params[11]).toBeInstanceOf(Date);
    });

    it('serializes lastValidation / lastRepair as JSON strings', async () => {
      db.query.mockResolvedValueOnce({ rows: [] });
      await repo.upsert({
        sessionId: SID,
        tenantId: 'demo',
        previewUrl: '',
        status: 'ready',
        createdAt: 1000,
        lastValidation: { valid: true } as any,
        lastRepair: { success: true } as any,
      });
      const params = db.query.mock.calls[0][1];
      expect(params[8]).toBe(JSON.stringify({ valid: true }));
      expect(params[9]).toBe(JSON.stringify({ success: true }));
    });
  });

  describe('findById', () => {
    it('returns null for malformed UUID without querying', async () => {
      expect(await repo.findById('not-a-uuid')).toBeNull();
      expect(db.query).not.toHaveBeenCalled();
    });

    it('returns null when db disabled', async () => {
      db.isEnabled = false;
      expect(await repo.findById(SID)).toBeNull();
    });

    it('maps row to record', async () => {
      db.query.mockResolvedValueOnce({ rows: [makeRow()] });
      const rec = await repo.findById(SID);
      expect(rec).toMatchObject({
        sessionId: SID,
        tenantId: 'demo',
        status: 'ready',
        previewUrl: 'https://x.on.expo.app',
        expUrl: 'https://x.on.expo.app',
        sandboxId: 'sbx-1',
        createdAt: new Date('2026-01-01T00:00:00.000Z').getTime(),
      });
    });

    it('returns null when no row', async () => {
      db.query.mockResolvedValueOnce({ rows: [] });
      expect(await repo.findById(SID)).toBeNull();
    });
  });

  describe('update', () => {
    it('applies patch atomically via withTransaction', async () => {
      const client = {
        query: jest
          .fn()
          .mockResolvedValueOnce({ rows: [makeRow()] })
          .mockResolvedValueOnce({ rowCount: 1 }),
      };
      db.withTransaction.mockImplementationOnce(async (fn: any) => fn(client));

      const res = await repo.update(SID, { status: 'stopped' });
      expect(res).toMatchObject({ sessionId: SID, tenantId: 'demo', status: 'stopped' });
      expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE');
      expect(client.query.mock.calls[1][0]).toContain('UPDATE sessions');
    });

    it('returns null when row missing', async () => {
      const client = { query: jest.fn().mockResolvedValueOnce({ rows: [] }) };
      db.withTransaction.mockImplementationOnce(async (fn: any) => fn(client));
      expect(await repo.update(SID, { status: 'stopped' })).toBeNull();
    });

    it('rejects malformed UUID', async () => {
      expect(await repo.update('bad', {})).toBeNull();
      expect(db.withTransaction).not.toHaveBeenCalled();
    });
  });

  describe('deleteById', () => {
    it('true when deleted', async () => {
      db.query.mockResolvedValueOnce({ rowCount: 1 });
      expect(await repo.deleteById(SID)).toBe(true);
    });

    it('false when none', async () => {
      db.query.mockResolvedValueOnce({ rowCount: 0 });
      expect(await repo.deleteById(SID)).toBe(false);
    });

    it('false for malformed uuid without querying', async () => {
      expect(await repo.deleteById('bad')).toBe(false);
      expect(db.query).not.toHaveBeenCalled();
    });
  });

  describe('deleteExpired', () => {
    it('returns rowCount', async () => {
      db.query.mockResolvedValueOnce({ rowCount: 5 });
      expect(await repo.deleteExpired()).toBe(5);
    });

    it('0 when disabled', async () => {
      db.isEnabled = false;
      expect(await repo.deleteExpired()).toBe(0);
    });
  });

  describe('countActiveByTenant', () => {
    it('returns count', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ count: 3 }] });
      expect(await repo.countActiveByTenant('demo')).toBe(3);
    });
  });

  describe('findByIdempotency', () => {
    it('returns session id', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ session_id: SID }] });
      expect(await repo.findByIdempotency('demo', 'k1')).toBe(SID);
    });

    it('null when none', async () => {
      db.query.mockResolvedValueOnce({ rows: [] });
      expect(await repo.findByIdempotency('demo', 'k1')).toBeNull();
    });
  });
});