const crypto = require('node:crypto');

class DiffError extends Error {
  constructor(message, { code, newHash, context } = {}) {
    super(message);
    this.name = 'DiffError';
    this.code = code;
    this.newHash = newHash;
    this.context = context;
  }
}

function countOccurrences(content, find) {
  return content.split(find).length - 1;
}

class DiffEngine {
  constructor({ configStore }) {
    this.configStore = configStore;
  }

  apply(original, diff) {
    const config = this.configStore.loadConfig('diff-strategy').value;
    const strategy = config.strategies?.[diff.strategy];
    if (!strategy || typeof strategy !== 'object') {
      throw new DiffError(`Unknown diff strategy: ${diff.strategy}`);
    }

    const conflictPolicy = strategy.conflictPolicy;
    const handleConflict = () => {
      if (conflictPolicy === 'preserve') {
        return original;
      }
      if (conflictPolicy === 'overwrite') {
        return diff.content;
      }
      throw new DiffError(`Diff conflict for strategy ${diff.strategy}`);
    };

    if (strategy.mode === 'replace') {
      return diff.content;
    }
    if (strategy.mode === 'append') {
      return `${original}${diff.content}`;
    }
    if (strategy.mode === 'prepend') {
      return `${diff.content}${original}`;
    }
    if (strategy.mode === 'findReplace') {
      if (typeof diff.find !== 'string' || typeof diff.replace !== 'string') {
        throw new DiffError('findReplace diffs require find and replace');
      }
      if (config.partialEdit?.requireContext && typeof diff.context !== 'string') {
        throw new DiffError('Partial edit requires context');
      }

      const occurrences = countOccurrences(original, diff.find);
      const maxEdits = config.partialEdit?.maxEdits;
      if (
        occurrences === 0 ||
        (typeof maxEdits === 'number' && maxEdits > 0 && occurrences > maxEdits)
      ) {
        return handleConflict();
      }
      return original.split(diff.find).join(diff.replace);
    }

    throw new DiffError(`Unsupported diff mode: ${strategy.mode}`);
  }

  hash(content) {
    const normalized = content.replace(/\r\n?/g, '\n');
    return `sha256:${crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
  }

  applyUnified(original, diff, baseHash) {
    const config = this.configStore.loadConfig('diff-strategy').value;
    const currentHash = this.hash(original);
    if (baseHash !== currentHash) {
      throw new DiffError('STALE_FILE', { code: 'STALE_FILE', newHash: currentHash });
    }

    const hunks = parseUnifiedDiff(diff);
    if (hunks.length === 0) {
      throw new DiffError('NO_MATCH', { code: 'NO_MATCH', context: closestContext(original, '') });
    }

    const ranges = hunks.map((hunk) => ({
      start: hunk.oldStart,
      end: hunk.oldStart + hunk.oldCount,
    }));
    for (let index = 0; index < ranges.length; index += 1) {
      for (let other = index + 1; other < ranges.length; other += 1) {
        if (ranges[index].start < ranges[other].end && ranges[other].start < ranges[index].end) {
          throw new DiffError('OVERLAP', { code: 'OVERLAP' });
        }
      }
    }

    let lines = original.replace(/\r\n?/g, '\n').split('\n');
    for (const hunk of hunks) {
      const oldLines = hunk.lines.filter((line) => line[0] !== '+').map((line) => line.slice(1));
      const newLines = hunk.lines.filter((line) => line[0] !== '-').map((line) => line.slice(1));
      const match = locateLines(
        lines,
        oldLines,
        hunk.oldStart,
        config.apply_diff?.max_offset_lines
      );
      if (match < 0) {
        throw new DiffError('NO_MATCH', {
          code: 'NO_MATCH',
          context: closestContext(lines.join('\n'), oldLines.join('\n')),
        });
      }
      lines.splice(match, oldLines.length, ...newLines);
    }

    return lines.join('\n');
  }

  applyEdits(original, edits, baseHash) {
    const currentHash = this.hash(original);
    if (baseHash !== currentHash) {
      throw new DiffError('STALE_FILE', { code: 'STALE_FILE', newHash: currentHash });
    }

    let staged = original;
    for (const edit of edits) {
      if (typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string') {
        throw new DiffError('Invalid edit');
      }
      const occurrences = staged.split(edit.old_string).length - 1;
      if (occurrences === 0) {
        throw new DiffError('NO_MATCH', { code: 'NO_MATCH' });
      }
      if (occurrences > 1 && edit.replace_all !== true) {
        throw new DiffError('NOT_UNIQUE', { code: 'NOT_UNIQUE' });
      }
      staged =
        edit.replace_all === true
          ? staged.split(edit.old_string).join(edit.new_string)
          : staged.replace(edit.old_string, edit.new_string);
    }
    return staged;
  }
}

function parseUnifiedDiff(diff) {
  if (typeof diff !== 'string') {
    return [];
  }
  const hunks = [];
  let current;
  for (const line of diff.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        lines: [],
      };
      hunks.push(current);
    } else if (current && /^[ +\-]/.test(line)) {
      current.lines.push(line);
    }
  }
  return hunks;
}

function locateLines(lines, pattern, hintedStart, maxOffset = 50) {
  const hint = Math.max(0, hintedStart - 1);
  const start = Math.max(0, hint - maxOffset);
  const end = Math.min(lines.length, hint + maxOffset + 1);
  for (let index = start; index <= end - pattern.length; index += 1) {
    if (pattern.every((line, offset) => lines[index + offset] === line)) {
      return index;
    }
  }
  return -1;
}

function closestContext(content, target) {
  const lines = content.split(/\r?\n/);
  const targetLines = target.split(/\r?\n/);
  let bestIndex = 0;
  let bestScore = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const score = targetLines.reduce((total, line) => total + (lines[index] === line ? 1 : 0), 0);
    if (score > bestScore) {
      bestIndex = index;
      bestScore = score;
    }
  }
  const start = Math.max(0, bestIndex - 10);
  return lines.slice(start, start + 20).join('\n');
}

module.exports = {
  DiffEngine,
  DiffError,
};
