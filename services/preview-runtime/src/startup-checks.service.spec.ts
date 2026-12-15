import { StartupChecksService } from './startup-checks.service';
import { config } from './config';

describe('StartupChecksService', () => {
  let store: { ping: jest.Mock };
  let database: {
    isEnabled: boolean;
    ping: jest.Mock;
    getPool: jest.Mock;
  };
  let svc: StartupChecksService;
  const origRedisUrl = config.redisUrl;
  const origDatabaseUrl = config.databaseUrl;
  const origNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    store = { ping: jest.fn() };
    database = {
      isEnabled: false,
      ping: jest.fn(),
      getPool: jest.fn().mockReturnValue({
        query: jest.fn().mockResolvedValue({ rows: [{ v: '001_initial' }] }),
      }),
    };
    svc = new StartupChecksService(store as any, database as any);
    config.redisUrl = '';
    config.databaseUrl = '';
    process.env.NODE_ENV = origNodeEnv;
  });

  afterEach(() => {
    config.redisUrl = origRedisUrl;
    config.databaseUrl = origDatabaseUrl;
    process.env.NODE_ENV = origNodeEnv;
  });

  it('no Redis configured → logs and does not ping', async () => {
    await svc.onApplicationBootstrap();
    expect(store.ping).not.toHaveBeenCalled();
  });

  it('Redis reachable → logs and does not throw', async () => {
    config.redisUrl = 'redis://localhost:6379';
    store.ping.mockResolvedValueOnce(true);
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(store.ping).toHaveBeenCalledTimes(1);
  });

  it('Redis unreachable in dev → warns, does not throw', async () => {
    config.redisUrl = 'redis://localhost:6379';
    store.ping.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    process.env.NODE_ENV = 'development';
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it('Redis unreachable in prod → throws', async () => {
    config.redisUrl = 'redis://localhost:6379';
    store.ping.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    process.env.NODE_ENV = 'production';
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/Redis unreachable/);
  });

  it('Redis ping returns false (timeout path) → throws in prod', async () => {
    config.redisUrl = 'redis://localhost:6379';
    store.ping.mockResolvedValueOnce(false);
    process.env.NODE_ENV = 'production';
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/Redis unreachable/);
  });

  it('Postgres disabled → no ping, no throw', async () => {
    database.isEnabled = false;
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(database.ping).not.toHaveBeenCalled();
  });

  it('Postgres reachable + schema up to date → passes', async () => {
    database.isEnabled = true;
    database.ping.mockResolvedValueOnce(true);
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(database.ping).toHaveBeenCalledTimes(1);
  });

  it('Postgres unreachable in prod → throws', async () => {
    database.isEnabled = true;
    database.ping.mockResolvedValueOnce(false);
    process.env.NODE_ENV = 'production';
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/Postgres ping failed/);
  });

  it('Postgres unreachable in dev → warns, does not throw', async () => {
    database.isEnabled = true;
    database.ping.mockResolvedValueOnce(false);
    process.env.NODE_ENV = 'development';
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it('schema out of date in prod → throws', async () => {
    database.isEnabled = true;
    database.ping.mockResolvedValueOnce(true);
    database.getPool.mockReturnValue({
      query: jest.fn().mockResolvedValue({ rows: [{ v: '000_old' }] }),
    });
    process.env.NODE_ENV = 'production';
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/schema/i);
  });

  it('schema query error in prod → throws', async () => {
    database.isEnabled = true;
    database.ping.mockResolvedValueOnce(true);
    database.getPool.mockReturnValue({
      query: jest.fn().mockRejectedValue(new Error('connection lost')),
    });
    process.env.NODE_ENV = 'production';
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/schema verification/);
  });
});