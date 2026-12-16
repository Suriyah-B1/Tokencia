import { CleanupProcessor } from './cleanup.processor';
import * as e2b from 'e2b';

jest.mock('e2b', () => ({ Sandbox: { connect: jest.fn() } }));

describe('CleanupProcessor', () => {
  let store: {
    listTrackedSandboxes: jest.Mock;
    get: jest.Mock;
    untrackSandbox: jest.Mock;
    purgeExpired: jest.Mock;
  };
  let proc: CleanupProcessor;

  beforeEach(() => {
    store = {
      listTrackedSandboxes: jest.fn(),
      get: jest.fn(),
      untrackSandbox: jest.fn().mockResolvedValue(undefined),
      purgeExpired: jest.fn().mockResolvedValue(0),
    };
    proc = new CleanupProcessor(store as any);
    (e2b.Sandbox.connect as jest.Mock).mockReset();
  });

  it('empty tracked set → all zeros', async () => {
    store.listTrackedSandboxes.mockResolvedValue({});
    const r = await proc.reconcile();
    expect(r).toMatchObject({
      checked: 0,
      killed: 0,
      untracked: 0,
      skipped: 0,
      expiredPurged: 0,
      errors: [],
    });
    expect(e2b.Sandbox.connect).not.toHaveBeenCalled();
  });

  it('skips tracked sandboxes whose session is alive', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1' });
    store.get.mockResolvedValue({ sessionId: 's1', status: 'ready' });
    const r = await proc.reconcile();
    expect(r).toMatchObject({ checked: 1, killed: 0, untracked: 0, skipped: 1 });
    expect(e2b.Sandbox.connect).not.toHaveBeenCalled();
    expect(store.untrackSandbox).not.toHaveBeenCalled();
  });

  it('kills and untracks orphan when session is missing', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1' });
    store.get.mockResolvedValue(null);
    const kill = jest.fn().mockResolvedValue(undefined);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue({ kill });

    const r = await proc.reconcile();
    expect(r).toMatchObject({ checked: 1, killed: 1, untracked: 1, skipped: 0 });
    expect(kill).toHaveBeenCalledTimes(1);
    expect(store.untrackSandbox).toHaveBeenCalledWith('s1');
  });

  it('kills and untracks session with status stopped', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1' });
    store.get.mockResolvedValue({ sessionId: 's1', status: 'stopped' });
    const kill = jest.fn().mockResolvedValue(undefined);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue({ kill });

    const r = await proc.reconcile();
    expect(r).toMatchObject({ killed: 1, untracked: 1 });
  });

  it('untracks but does not count killed when sandbox is already gone', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1' });
    store.get.mockResolvedValue(null);
    (e2b.Sandbox.connect as jest.Mock).mockRejectedValue(new Error('sandbox not found'));

    const r = await proc.reconcile();
    expect(r).toMatchObject({ killed: 0, untracked: 1, errors: [] });
    expect(store.untrackSandbox).toHaveBeenCalledWith('s1');
  });

  it('keeps tracking and records error when kill fails for a transient reason', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1' });
    store.get.mockResolvedValue(null);
    const kill = jest.fn().mockRejectedValue(new Error('network timeout'));
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue({ kill });

    const r = await proc.reconcile();
    expect(r).toMatchObject({ killed: 0, untracked: 0 });
    expect(r.errors).toHaveLength(1);
    expect(store.untrackSandbox).not.toHaveBeenCalled();
  });

  it('handles mixed set correctly', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1', s2: 'sbx2', s3: 'sbx3' });
    store.get.mockImplementation(async (id: string) => {
      if (id === 's1') return null;
      if (id === 's2') return { sessionId: 's2', status: 'ready' };
      return { sessionId: 's3', status: 'stopped' };
    });
    const kill = jest.fn().mockResolvedValue(undefined);
    (e2b.Sandbox.connect as jest.Mock).mockResolvedValue({ kill });

    const r = await proc.reconcile();
    expect(r).toMatchObject({ checked: 3, killed: 2, untracked: 2, skipped: 1 });
  });

  it('purges expired Postgres sessions and reports count', async () => {
    store.listTrackedSandboxes.mockResolvedValue({});
    store.purgeExpired.mockResolvedValueOnce(7);

    const r = await proc.reconcile();

    expect(store.purgeExpired).toHaveBeenCalledTimes(1);
    expect(r.expiredPurged).toBe(7);
  });

  it('records error and continues when purgeExpired throws', async () => {
    store.listTrackedSandboxes.mockResolvedValue({ s1: 'sbx1' });
    store.get.mockResolvedValue({ sessionId: 's1', status: 'ready' });
    store.purgeExpired.mockRejectedValueOnce(new Error('db down'));

    const r = await proc.reconcile();

    expect(r.expiredPurged).toBe(0);
    expect(r.errors.some((e) => e.includes('purgeExpired'))).toBe(true);
    // the tracked-sandbox loop still completed
    expect(r.skipped).toBe(1);
  });
});