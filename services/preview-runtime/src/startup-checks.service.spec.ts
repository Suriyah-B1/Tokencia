import { StartupChecksService } from './startup-checks.service';
import { config } from './config';

describe('StartupChecksService', () => {
  let store: { ping: jest.Mock };
  let svc: StartupChecksService;
  const origRedisUrl = config.redisUrl;
  const origNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    store = { ping: jest.fn() };
    svc = new StartupChecksService(store as any);
    config.redisUrl = '';
    process.env.NODE_ENV = origNodeEnv;
  });

  afterEach(() => {
    config.redisUrl = origRedisUrl;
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
});