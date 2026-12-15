import type { DiffEntry } from './repair.types';

const MAX_UNIFIED_LENGTH = 16 * 1024;

interface DiffOp {
  type: 'ctx' | 'add' | 'del';
  line: string;
}

function diffLines(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;

  if (n * m > 2_000_000) {
    return [
      ...a.map((line): DiffOp => ({ type: 'del', line })),
      ...b.map((line): DiffOp => ({ type: 'add', line })),
    ];
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;

  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'ctx', line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', line: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', line: b[j] });
      j++;
    }
  }

  while (i < n) ops.push({ type: 'del', line: a[i++] });
  while (j < m) ops.push({ type: 'add', line: b[j++] });

  return ops;
}

/** Split into lines, treating an empty string as zero lines (not one empty line). */
function toLines(text: string | null): string[] {
  if (text === null || text === '') return [];
  return text.split(/\r?\n/);
}

export function computeDiff(path: string, before: string | null, after: string): DiffEntry {
  const beforeLines = toLines(before);
  const afterLines = toLines(after);
  const ops = diffLines(beforeLines, afterLines);

  let added = 0;
  let removed = 0;
  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];

  for (const op of ops) {
    if (op.type === 'ctx') {
      lines.push(` ${op.line}`);
    } else if (op.type === 'add') {
      lines.push(`+${op.line}`);
      added++;
    } else {
      lines.push(`-${op.line}`);
      removed++;
    }
  }

  let unified = lines.join('\n');
  if (unified.length > MAX_UNIFIED_LENGTH) {
    unified = `${unified.slice(0, MAX_UNIFIED_LENGTH)}\n…[diff truncated]`;
  }

  return {
    path,
    existed: before !== null,
    addedLines: added,
    removedLines: removed,
    unified,
  };
}