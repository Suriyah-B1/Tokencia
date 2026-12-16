jest.mock('./config', () => ({
  config: { redisUrl: '', databaseUrl: '', sessionTtlSeconds: 1800 },
  isProd: false,
}));

import { SessionStore } from './session.store';

describe('SessionStore with Postgres repository (write-through)', () => {
  let repo: any;
  let store: SessionStore;

  const SID = '11111111-1111-4111-8111-111111111111';
  const rec = { sessionId: SID, tenantId: 'demo', previewUrl: '', status: 'ready', createdAt: 123 };

  beforeEach(() => {
    repo = {
      isEnabled: true,
      upsert: jest.fn().mockResolvedValue(undefined),
      findById: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(null),
      deleteById: jest.fn().mockResolvedValue(false),
      deleteExpired: jest.fn().mockResolvedValue(0),
      countActiveByTenant: jest.fn().mockResolvedValue(0),
      findByIdempotency: jest.fn().mockResolvedValue(null),
    };
    store = new SessionStore(repo);
  });

  it('set() writes through to repository', async () => {
    await store.set(rec as any);
    expect(repo.upsert).toHaveBeenCalledWith(rec);
  });

  it('get() reads from repository when Redis is absent', async () => {
    repo.findById.mockResolvedValueOnce(rec);
    expect(await store.get(SID)).toEqual(rec);
  });

  it('update() delegates to repository and returns result', async () => {
    const updated = { ...rec, status: 'stopped' };
    repo.update.mockResolvedValueOnce(updated);
    expect(await store.update(SID, { status: 'stopped' })).toEqual(updated);
  });

  it('delete() delegates to repository', async () => {
    repo.deleteById.mockResolvedValueOnce(true);
    expect(await store.delete(SID)).toBe(true);
    expect(repo.deleteById).toHaveBeenCalledWith(SID);
  });

  it('purgeExpired() delegates to repository', async () => {
    repo.deleteExpired.mockResolvedValueOnce(7);
    expect(await store.purgeExpired()).toBe(7);
  });

  it('countTenantSessions() uses repository when enabled', async () => {
    repo.countActiveByTenant.mockResolvedValueOnce(2);
    expect(await store.countTenantSessions('demo')).toBe(2);
  });

  it('getIdempotency() falls back to repository', async () => {
    repo.findByIdempotency.mockResolvedValueOnce(SID);
    expect(await store.getIdempotency('demo', 'k')).toBe(SID);
  });

  it('addTenantSession/removeTenantSession are no-ops with repository enabled', async () => {
    await expect(store.addTenantSession('demo', SID)).resolves.toBeUndefined();
    await expect(store.removeTenantSession('demo', SID)).resolves.toBeUndefined();
  });

  it('purgeExpired() returns 0 when repository disabled', async () => {
    repo.isEnabled = false;
    expect(await store.purgeExpired()).toBe(0);
  });
});