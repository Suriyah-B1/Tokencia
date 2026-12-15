import { SessionStore } from './session.store';

describe('SessionStore.close', () => {
  it('is a no-op when no Redis is configured', async () => {
    const store = new SessionStore();
    await expect(store.close()).resolves.toBeUndefined();
  });

  it('calls quit() on the Redis client', async () => {
    const store = new SessionStore();
    const mockQuit = jest.fn().mockResolvedValue('OK');
    const mockDisconnect = jest.fn();
    (store as any).redis = { quit: mockQuit, disconnect: mockDisconnect };

    await store.close();

    expect(mockQuit).toHaveBeenCalledTimes(1);
  });

  it('is idempotent — second close() is a no-op', async () => {
    const store = new SessionStore();
    const mockQuit = jest.fn().mockResolvedValue('OK');
    const mockDisconnect = jest.fn();
    (store as any).redis = { quit: mockQuit, disconnect: mockDisconnect };

    await store.close();
    await store.close();

    expect(mockQuit).toHaveBeenCalledTimes(1);
  });

  it('swallows quit() errors without throwing', async () => {
    const store = new SessionStore();
    const mockQuit = jest.fn().mockRejectedValue(new Error('redis down'));
    const mockDisconnect = jest.fn();
    (store as any).redis = { quit: mockQuit, disconnect: mockDisconnect };

    await expect(store.close()).resolves.toBeUndefined();
  });

  it('forces disconnect when quit() hangs beyond timeout', async () => {
    jest.useFakeTimers();
    try {
      const store = new SessionStore();
      const mockQuit = jest.fn().mockReturnValue(new Promise(() => {})); // never resolves
      const mockDisconnect = jest.fn();
      (store as any).redis = { quit: mockQuit, disconnect: mockDisconnect };

      const p = store.close();
      await jest.advanceTimersByTimeAsync(3500);
      await p;

      expect(mockDisconnect).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('onApplicationShutdown delegates to close()', async () => {
    const store = new SessionStore();
    const mockQuit = jest.fn().mockResolvedValue('OK');
    const mockDisconnect = jest.fn();
    (store as any).redis = { quit: mockQuit, disconnect: mockDisconnect };

    await store.onApplicationShutdown('SIGTERM');

    expect(mockQuit).toHaveBeenCalledTimes(1);
  });
});