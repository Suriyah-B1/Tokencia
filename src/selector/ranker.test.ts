import { describe, expect, it, vi } from 'vitest';
import type {
  DependencyIndexApi,
  DependencyRecord,
  SymbolSearchResult,
} from '../../scripts/dependency-index/types';
import { rankFiles } from './ranker';

function createIndex(
  getDependencies: (filePath: string) => DependencyRecord[],
  getDependents: (filePath: string) => DependencyRecord[],
  searchSymbols: (query: string) => SymbolSearchResult[],
): DependencyIndexApi {
  return {
    getDependencies: vi.fn(getDependencies),
    getDependents: vi.fn(getDependents),
    searchSymbols: vi.fn(searchSymbols),
  } as unknown as DependencyIndexApi;
}

describe('rankFiles', () => {
  it('seeds files via searchSymbols', () => {
    const index = createIndex(
      () => [],
      () => [],
      () => [
        {
          path: '/src/auth.ts',
          symbol: 'AuthService',
          kind: 'component',
        },
      ],
    );

    const result = rankFiles(index, {
      task: 'auth',
      maxFiles: 10,
    });

    expect(index.searchSymbols).toHaveBeenCalledWith('auth');
    expect(result).toEqual([
      {
        path: '/src/auth.ts',
        score: 310,
        reason: '1 symbol match',
      },
    ]);
  });

  it('bounds graph expansion at MAX_GRAPH_DEPTH = 2', () => {
    const index = createIndex(
      (filePath) => {
        if (filePath === '/src/seed.ts') {
          return [{ path: '/src/depth-1.ts', type: 'imports' }];
        }
        if (filePath === '/src/depth-1.ts') {
          return [{ path: '/src/depth-2.ts', type: 'imports' }];
        }
        if (filePath === '/src/depth-2.ts') {
          return [{ path: '/src/depth-3.ts', type: 'imports' }];
        }
        return [];
      },
      () => [],
      () => [
        {
          path: '/src/seed.ts',
          symbol: 'AuthService',
          kind: 'component',
        },
      ],
    );

    const result = rankFiles(index, {
      task: 'auth',
      maxFiles: 10,
    });

    expect(result.map((file) => file.path)).toEqual([
      '/src/seed.ts',
      '/src/depth-1.ts',
      '/src/depth-2.ts',
    ]);
    expect(index.getDependencies).toHaveBeenCalledTimes(2);
    expect(index.getDependencies).not.toHaveBeenCalledWith('/src/depth-2.ts');
  });

  it('ranks depth 0 files higher than depth 2 files', () => {
    const index = createIndex(
      (filePath) => {
        if (filePath === '/src/seed.ts') {
          return [{ path: '/src/depth-1.ts', type: 'imports' }];
        }
        if (filePath === '/src/depth-1.ts') {
          return [{ path: '/src/depth-2.ts', type: 'imports' }];
        }
        return [];
      },
      () => [],
      () => [
        {
          path: '/src/seed.ts',
          symbol: 'AuthService',
          kind: 'component',
        },
      ],
    );

    const result = rankFiles(index, {
      task: 'auth',
      maxFiles: 10,
    });

    expect(result.map((file) => file.path)).toEqual([
      '/src/seed.ts',
      '/src/depth-1.ts',
      '/src/depth-2.ts',
    ]);
    expect(result[0].score).toBeGreaterThan(result[2].score);
  });

  it('deduplicates seed and graph paths', () => {
    const index = createIndex(
      () => [
        { path: '/src/shared.ts', type: 'imports' },
        { path: '/src/shared.ts', type: 'imports' },
      ],
      () => [
        { path: '/src/shared.ts', type: 'importedBy' },
        { path: '/src/other.ts', type: 'importedBy' },
      ],
      () => [
        {
          path: '/src/seed.ts',
          symbol: 'AuthService',
          kind: 'component',
        },
        {
          path: '/src/seed.ts',
          symbol: 'AuthService',
          kind: 'component',
        },
      ],
    );

    const result = rankFiles(index, {
      task: 'auth',
      maxFiles: 10,
    });

    expect(result.map((file) => file.path)).toEqual([
      '/src/seed.ts',
      '/src/other.ts',
      '/src/shared.ts',
    ]);
    expect(new Set(result.map((file) => file.path)).size).toBe(result.length);
  });

  it('returns an empty result for an empty or no-match search', () => {
    const index = createIndex(
      () => [],
      () => [],
      () => [
        {
          path: '/src/unrelated.ts',
          symbol: 'Unrelated',
          kind: 'component',
        },
      ],
    );

    const result = rankFiles(index, {
      task: 'auth',
      maxFiles: 10,
    });

    expect(result).toEqual([]);
    expect(index.getDependencies).not.toHaveBeenCalled();
    expect(index.getDependents).not.toHaveBeenCalled();
  });
});