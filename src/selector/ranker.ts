import type {
  DependencyIndexApi,
  DependencyRecord,
  SymbolSearchResult,
} from '../../scripts/dependency-index/types';
import type { RankedFile, SelectorInput } from './types';

const MAX_GRAPH_DEPTH = 2;

interface FileScore {
  path: string;
  depth: number;
  symbolHits: number;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function taskKeywords(task: string): string[] {
  return [...new Set(normalize(task).split(' ').filter(Boolean))];
}

function matchesKeywords(result: SymbolSearchResult, keywords: string[]): boolean {
  const searchable = normalize(`${result.symbol} ${result.path}`);
  return keywords.some((keyword) => searchable.includes(keyword));
}

function relatedPaths(records: DependencyRecord[]): string[] {
  return records.map((record) => record.path);
}

export function rankFiles(
  index: DependencyIndexApi,
  input: SelectorInput,
): RankedFile[] {
  const keywords = taskKeywords(input.task);
  const symbolResults = index.searchSymbols(input.task);
  const seedResults = symbolResults.filter((result) =>
    matchesKeywords(result, keywords),
  );

  const scores = new Map<string, FileScore>();

  const addSeed = (path: string): void => {
    const score = scores.get(path);
    if (score) {
      score.symbolHits += 1;
      score.depth = 0;
    } else {
      scores.set(path, { path, depth: 0, symbolHits: 1 });
    }
  };

  seedResults.forEach((result) => addSeed(result.path));

  const visited = new Set<string>(scores.keys());
  let frontier = [...visited];

  for (let depth = 1; depth <= MAX_GRAPH_DEPTH; depth += 1) {
    const nextFrontier: string[] = [];

    frontier.forEach((path) => {
      const related = [
        ...relatedPaths(index.getDependencies(path)),
        ...relatedPaths(index.getDependents(path)),
      ];

      related.forEach((relatedPath) => {
        if (visited.has(relatedPath)) {
          return;
        }

        visited.add(relatedPath);
        nextFrontier.push(relatedPath);
        scores.set(relatedPath, {
          path: relatedPath,
          depth,
          symbolHits: 0,
        });
      });
    });

    frontier = nextFrontier;
  }

  const symbolHitsByPath = new Map<string, number>();
  seedResults.forEach((result) => {
    symbolHitsByPath.set(
      result.path,
      (symbolHitsByPath.get(result.path) ?? 0) + 1,
    );
  });

  return [...scores.values()]
    .map((file) => {
      const symbolHits = symbolHitsByPath.get(file.path) ?? file.symbolHits;
      const proximityScore = MAX_GRAPH_DEPTH + 1 - file.depth;
      const score = proximityScore * 100 + symbolHits * 10;
      const reason =
        file.depth === 0
          ? `${symbolHits} symbol match${symbolHits === 1 ? '' : 'es'}`
          : `graph depth ${file.depth}`;

      return { path: file.path, score, reason };
    })
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, Math.max(0, input.maxFiles));
}
