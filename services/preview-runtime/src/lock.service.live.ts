import { LockService, LockHandle } from './lock.service';
import { config } from './config';

const LIVE_REDIS_URL = process.env.LIVE_REDIS_URL ?? process.env.REDIS_URL ?? '';
const LIVE_LOCK_KEY = process.env.LIVE_LOCK_KEY ?? '';
const LIVE_ALT_LOCK_KEY = process.env.LIVE_ALT_LOCK_KEY ?? '';
const LIVE_TENANT_A = process.env.LIVE_TENANT_A ?? '';
const LIVE_TENANT_B = process.env.LIVE_TENANT_B ?? '';
const LIVE_SESSION_ID = process.env.LIVE_SESSION_ID ?? '';
const LIVE_TTL_MS = Number(process.env.LIVE_TTL_MS ?? 5_000);
const LIVE_SHORT_TTL_MS = Number(process.env.LIVE_SHORT_TTL_MS ?? 100);

const hasLiveConfig = Boolean(LIVE_REDIS_URL && LIVE_LOCK_KEY);
const describeLive = hasLiveConfig ? describe : describe.skip;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describeLive('LockService (live Redis)', () => {
  let svc: LockService;
  let originalRedisUrl: string;

  beforeAll(() => {
    originalRedisUrl = config.redisUrl;
    config.redisUrl = LIVE_REDIS_URL;
  });

  afterAll(() => {
    config.redisUrl = originalRedisUrl;
  });

  beforeEach(() => {
    svc = new LockService();
  });

  afterEach(async () => {
    await svc.onApplicationShutdown();
  });

  it('rejects non-positive or non-finite ttlMs values', async () => {
    await expect(svc.acquire(LIVE_LOCK_KEY, 0)).rejects.toThrow(/invalid ttlMs/);
    await expect(svc.acquire(LIVE_LOCK_KEY, -1)).rejects.toThrow(/invalid ttlMs/);
    await expect(svc.acquire(LIVE_LOCK_KEY, Number.NaN)).rejects.toThrow(/invalid ttlMs/);
    await expect(svc.acquire(LIVE_LOCK_KEY, Number.POSITIVE_INFINITY)).rejects.toThrow(
      /invalid ttlMs/,
    );
  });

  it('acquires a lock on live Redis and releases it cleanly', async () => {
    const handle = await svc.acquire(LIVE_LOCK_KEY, LIVE_TTL_MS);
    expect(handle).not.toBeNull();
    expect(handle!.key).toBe(LIVE_LOCK_KEY);
    expect(typeof handle!.owner).toBe('string');
    expect(handle!.owner.length).toBeGreaterThan(0);

    try {
      const health = await svc.check(handle!);
      expect(health.held).toBe(true);
      expect(health.key).toBe(LIVE_LOCK_KEY);
      expect(health.remainingMs).toBeGreaterThan(0);
    } finally {
      await svc.release(handle!);
    }

    expect(await svc.pttl(LIVE_LOCK_KEY)).toBe(-2);
  });

  it('enforces contention across separate live LockService instances', async () => {
    const replicaA = new LockService();
    const replicaB = new LockService();

    const handleA = await replicaA.acquire(LIVE_LOCK_KEY, LIVE_TTL_MS);
    expect(handleA).not.toBeNull();

    try {
      const handleB = await replicaB.acquire(LIVE_LOCK_KEY, LIVE_TTL_MS);
      expect(handleB).toBeNull();

      const ttl = await replicaB.pttl(LIVE_LOCK_KEY);
      expect(ttl).toBeGreaterThan(0);
    } finally {
      if (handleA) {
        await replicaA.release(handleA);
      }
      await replicaA.onApplicationShutdown();
      await replicaB.onApplicationShutdown();
    }
  });

  it('does not release a lock when the owner does not match', async () => {
    const handle = await svc.acquire(LIVE_LOCK_KEY, LIVE_TTL_MS);
    expect(handle).not.toBeNull();

    const mismatchedHandle: LockHandle = {
      ...handle!,
      owner: `${handle!.owner}-mismatch`,
    };

    try {
      await svc.release(mismatchedHandle);
      const health = await svc.check(handle!);
      expect(health.held).toBe(true);
    } finally {
      await svc.release(handle!);
    }
  });

  it('extends lock TTL when held and rejects mismatched owners', async () => {
    const handle = await svc.acquire(LIVE_LOCK_KEY, LIVE_TTL_MS);
    expect(handle).not.toBeNull();

    try {
      const before = await svc.check(handle!);
      const extendedTtl = LIVE_TTL_MS * 2;
      const extended = await svc.extend(handle!, extendedTtl);
      expect(extended).toBe(true);
      expect(handle!.ttlMs).toBe(extendedTtl);

      const after = await svc.check(handle!);
      expect(after.held).toBe(true);
      expect(after.remainingMs).toBeGreaterThan(before.remainingMs);

      const mismatchedHandle: LockHandle = {
        ...handle!,
        owner: `${handle!.owner}-mismatch`,
      };
      expect(await svc.extend(mismatchedHandle, extendedTtl)).toBe(false);
    } finally {
      await svc.release(handle!);
    }
  });

  it('assertHeld resolves while held and throws after TTL expiry', async () => {
    const shortHandle = await svc.acquire(LIVE_LOCK_KEY, LIVE_SHORT_TTL_MS);
    expect(shortHandle).not.toBeNull();

    await expect(svc.assertHeld(shortHandle!)).resolves.toBeUndefined();
    await sleep(LIVE_SHORT_TTL_MS + 50);
    await expect(svc.assertHeld(shortHandle!)).rejects.toThrow(/Lock lost/);
  });

  it('keeps distinct keys and tenant-scoped session keys isolated on live Redis', async () => {
    const keyOne =
      LIVE_TENANT_A && LIVE_SESSION_ID
        ? LockService.sessionMutateKey(LIVE_SESSION_ID, LIVE_TENANT_A)
        : LIVE_LOCK_KEY;
    const keyTwo =
      LIVE_TENANT_B && LIVE_SESSION_ID
        ? LockService.sessionMutateKey(LIVE_SESSION_ID, LIVE_TENANT_B)
        : LIVE_ALT_LOCK_KEY;

    if (!keyOne || !keyTwo || keyOne === keyTwo) {
      return;
    }

    const handleOne = await svc.acquire(keyOne, LIVE_TTL_MS);
    const handleTwo = await svc.acquire(keyTwo, LIVE_TTL_MS);

    expect(handleOne).not.toBeNull();
    expect(handleTwo).not.toBeNull();

    await svc.release(handleOne!);
    await svc.release(handleTwo!);
  });
});
