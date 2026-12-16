import { ApiKeyService } from './api-key.service';
import * as util from './api-key.util';

describe('ApiKeyService', () => {
  let svc: ApiKeyService;
  let db: { isEnabled: boolean; query: jest.Mock };

  beforeEach(() => {
    db = { isEnabled: true, query: jest.fn() };
    svc = new ApiKeyService(db as any);
  });

  describe('authenticate', () => {
    it('throws 503 when DB disabled', async () => {
      db.isEnabled = false;
      const { fullKey } = util.generateApiKey();
      await expect(svc.authenticate(fullKey)).rejects.toMatchObject({
        code: 'AUTH_BACKEND_UNAVAILABLE',
        status: 503,
      });
    });

    it('returns null for malformed key', async () => {
      expect(await svc.authenticate('not-valid')).toBeNull();
      expect(db.query).not.toHaveBeenCalled();
    });

    it('returns null when prefix not found', async () => {
      db.query.mockResolvedValueOnce({ rows: [] });
      const { fullKey } = util.generateApiKey();
      expect(await svc.authenticate(fullKey)).toBeNull();
    });

    it('returns null when hash mismatches', async () => {
      const { fullKey, prefix } = util.generateApiKey();
      db.query.mockResolvedValueOnce({
        rows: [{ id: 'id1', tenant_id: 'demo', key_hash: '0'.repeat(64), key_prefix: prefix }],
      });
      expect(await svc.authenticate(fullKey)).toBeNull();
    });

    it('returns AuthenticatedKey when key is valid', async () => {
      const { fullKey, prefix, hash } = util.generateApiKey();
      db.query
        .mockResolvedValueOnce({
          rows: [{ id: 'id1', tenant_id: 'demo', key_hash: hash, key_prefix: prefix }],
        })
        .mockResolvedValue({ rowCount: 1 });
      const result = await svc.authenticate(fullKey);
      expect(result).toEqual({ id: 'id1', tenantId: 'demo', keyPrefix: prefix });
    });

    it('throws 503 when the auth query fails', async () => {
      const { fullKey } = util.generateApiKey();
      db.query.mockRejectedValueOnce(new Error('connection lost'));
      await expect(svc.authenticate(fullKey)).rejects.toMatchObject({
        code: 'AUTH_BACKEND_UNAVAILABLE',
        status: 503,
      });
    });
  });

  describe('createKey', () => {
    it('inserts hashed key and returns plaintext once', async () => {
      db.query.mockResolvedValueOnce({ rows: [] });
      const result = await svc.createKey({ tenantId: 'demo', name: 'test' });
      expect(result.fullKey).toMatch(/^tks_[0-9a-f]{16}_[0-9a-f]{64}$/);
      expect(result.prefix).toBe(result.fullKey.slice(0, 20));
      const call = db.query.mock.calls[0];
      const params = call[1];
      expect(params[3]).toBe(result.prefix);
      expect(params[4]).not.toBe(result.fullKey);
      expect(params[4]).toHaveLength(64);
    });

    it('rejects invalid tenant id', async () => {
      await expect(svc.createKey({ tenantId: 'has spaces', name: 'test' })).rejects.toThrow(/Invalid tenantId/);
    });

    it('rejects empty name', async () => {
      await expect(svc.createKey({ tenantId: 'demo', name: '' })).rejects.toThrow(/name/);
    });

    it('throws when DB disabled', async () => {
      db.isEnabled = false;
      await expect(svc.createKey({ tenantId: 'demo', name: 'test' })).rejects.toThrow();
    });
  });

  describe('revokeKey', () => {
    it('returns true when a row was updated', async () => {
      db.query.mockResolvedValueOnce({ rowCount: 1 });
      expect(await svc.revokeKey({ prefix: 'tks_a1b2c3d4e5f67890' })).toBe(true);
    });

    it('returns false when no row matched', async () => {
      db.query.mockResolvedValueOnce({ rowCount: 0 });
      expect(await svc.revokeKey({ prefix: 'tks_doesnotexist0000' })).toBe(false);
    });

    it('throws without id or prefix', async () => {
      await expect(svc.revokeKey({})).rejects.toThrow();
    });
  });
});