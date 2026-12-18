import { Test } from '@nestjs/testing';
import { ValidationController } from './validation.controller';
import { ValidationService } from './validation.service';
import { LockService, LockHandle } from './lock.service';
import { ApiKeyService } from './api-key.service';
import { AuthGuard } from './security';
import { RateLimitGuard } from './rate-limit.guard';
import { RateLimitService } from './rate-limit.service';
import { config } from './config';

const LIVE_SESSION_ID = process.env.LIVE_SESSION_ID ?? '';
const LIVE_TENANT_ID = process.env.LIVE_TENANT_ID ?? 'default';
const LIVE_API_KEY = process.env.LIVE_API_KEY ?? '';

const describeLive = LIVE_SESSION_ID ? describe : describe.skip;

function buildLiveRequest(tenantId: string, apiKey?: string): any {
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers['x-api-key'] = apiKey;
    headers.authorization = `Bearer ${apiKey}`;
  }
  return {
    tenantId,
    headers,
  };
}

describeLive('ValidationController (live)', () => {
  let controller: ValidationController;
  let validationService: ValidationService;
  let lockService: LockService;
  let rateLimitService: RateLimitService;

  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      controllers: [ValidationController],
      providers: [
        ValidationService,
        LockService,
        ApiKeyService,
        AuthGuard,
        RateLimitService,
        RateLimitGuard,
      ],
    }).compile();

    controller = mod.get(ValidationController);
    validationService = mod.get(ValidationService);
    lockService = mod.get(LockService);
    rateLimitService = mod.get(RateLimitService);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rateLimitService.onApplicationShutdown();
    await lockService.onApplicationShutdown();
  });

  it('rejects malformed session ids with 400 INVALID_SESSION_ID', async () => {
    await expect(
      controller.validate('invalid-session-id', buildLiveRequest(LIVE_TENANT_ID, LIVE_API_KEY)),
    ).rejects.toMatchObject({
      code: 'INVALID_SESSION_ID',
      status: 400,
      retryable: false,
    });
  });

  it('acquires and releases the lock around a live validation', async () => {
    const req = buildLiveRequest(LIVE_TENANT_ID, LIVE_API_KEY);
    const result = await controller.validate(LIVE_SESSION_ID, req);

    expect(result).toBeDefined();
    expect(result.sessionId).toBe(LIVE_SESSION_ID);

    const lockKey = LockService.sessionMutateKey(LIVE_SESSION_ID, LIVE_TENANT_ID);
    expect(await lockService.pttl(lockKey)).toBe(-2);
  });

  it('uses config.validateLockTtlMs when acquiring the lock', async () => {
    const acquireSpy = jest.spyOn(lockService, 'acquire');
    const req = buildLiveRequest(LIVE_TENANT_ID, LIVE_API_KEY);

    await controller.validate(LIVE_SESSION_ID, req);

    expect(acquireSpy).toHaveBeenCalledWith(
      LockService.sessionMutateKey(LIVE_SESSION_ID, LIVE_TENANT_ID),
      config.validateLockTtlMs,
    );
  });

  it('returns 409 VALIDATION_IN_PROGRESS when the session lock is already held', async () => {
    const lockKey = LockService.sessionMutateKey(LIVE_SESSION_ID, LIVE_TENANT_ID);
    const heldLock: LockHandle | null = await lockService.acquire(
      lockKey,
      config.validateLockTtlMs,
    );
    expect(heldLock).not.toBeNull();

    try {
      await expect(
        controller.validate(LIVE_SESSION_ID, buildLiveRequest(LIVE_TENANT_ID, LIVE_API_KEY)),
      ).rejects.toMatchObject({
        code: 'VALIDATION_IN_PROGRESS',
        status: 409,
        retryable: true,
      });
    } finally {
      if (heldLock) {
        await lockService.release(heldLock);
      }
    }
  });

  it('releases the lock and propagates the original error when validation fails', async () => {
    const liveError = new Error('live validation failed');
    jest.spyOn(validationService, 'validate').mockRejectedValueOnce(liveError);

    await expect(
      controller.validate(LIVE_SESSION_ID, buildLiveRequest(LIVE_TENANT_ID, LIVE_API_KEY)),
    ).rejects.toThrow('live validation failed');

    const lockKey = LockService.sessionMutateKey(LIVE_SESSION_ID, LIVE_TENANT_ID);
    expect(await lockService.pttl(lockKey)).toBe(-2);
  });

  it('propagates the original error even if lock.release fails', async () => {
    const liveError = new Error('original error');
    const releaseError = new Error('redis down during release');

    jest.spyOn(validationService, 'validate').mockRejectedValueOnce(liveError);
    const releaseSpy = jest
      .spyOn(lockService, 'release')
      .mockRejectedValueOnce(releaseError);

    await expect(
      controller.validate(LIVE_SESSION_ID, buildLiveRequest(LIVE_TENANT_ID, LIVE_API_KEY)),
    ).rejects.toThrow('original error');

    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });
});
