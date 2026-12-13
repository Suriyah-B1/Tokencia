class DiffError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiffError';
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
}

module.exports = {
  DiffEngine,
  DiffError,
};
