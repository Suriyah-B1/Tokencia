jest.mock('./config', () => ({
  config: { databaseUrl: '', dbPoolMax: 5 },
  isProd: false,
}));

import { DatabaseService } from './database.service';
import { Pool } from 'pg';

jest.mock('pg', () => {
  const mockPoolInstance = {
    query: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    connect: jest.fn(),
  };
  return {
    Pool: jest.fn().mockImplementation(() => mockPoolInstance),
    __mockPoolInstance: mockPoolInstance,
  };
});

describe('DatabaseService', () => {
  const mockPool = (Pool as unknown as jest.Mock)();
  const mockPoolInstance = (require('pg') as any).__mockPoolInstance;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('disabled when DATABASE_URL missing', () => {
    const svc = new DatabaseService();
    expect(svc.isEnabled).toBe(false);
    expect(Pool).not.toHaveBeenCalled();
  });

  it('getPool() throws when disabled', () => {
    const svc = new DatabaseService();
    expect(() => svc.getPool()).toThrow(/not configured/);
  });

  it('ping() returns false when disabled', async () => {
    const svc = new DatabaseService();
    expect(await svc.ping()).toBe(false);
  });

  // For the next tests, simulate DATABASE_URL being set by re-importing config.
  describe('with DATABASE_URL set', () => {
    beforeAll(() => {
      jest.resetModules();
      jest.doMock('./config', () => ({
        config: { databaseUrl: 'postgres://test', dbPoolMax: 5 },
        isProd: false,
      }));
      jest.doMock('pg', () => {
        const inst = {
          query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
          end: jest.fn().mockResolvedValue(undefined),
          on: jest.fn(),
          connect: jest.fn().mockResolvedValue({
            query: jest.fn().mockResolvedValue({ rows: [] }),
            release: jest.fn(),
          }),
        };
        return {
          Pool: jest.fn().mockImplementation(() => inst),
          __inst: inst,
        };
      });
    });

    it('enabled when DATABASE_URL set', () => {
      const { DatabaseService: Svc } = require('./database.service');
      const svc = new Svc();
      expect(svc.isEnabled).toBe(true);
    });

    it('ping() returns true when query succeeds', async () => {
      const { DatabaseService: Svc } = require('./database.service');
      const svc = new Svc();
      expect(await svc.ping()).toBe(true);
    });
  });
});