class ActionExecutionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ActionExecutionError';
  }
}

class ActionExecutor {
  constructor({ validator, virtualFileSystem, diffEngine, npmInstaller, retryExecutor }) {
    this.validator = validator;
    this.virtualFileSystem = virtualFileSystem;
    this.diffEngine = diffEngine;
    this.npmInstaller = npmInstaller;
    this.retryExecutor = retryExecutor;
  }

  async execute(action) {
    this.validator.validateAction(action);

    switch (action.type) {
      case 'read_file':
        return this.virtualFileSystem.read(action.filePath);
      case 'write_file':
        this.virtualFileSystem.write(action.filePath, action.content);
        return { filePath: action.filePath };
      case 'delete_file':
        this.virtualFileSystem.delete(action.filePath);
        return { filePath: action.filePath };
      case 'list_files':
        return this.virtualFileSystem.list(action.directory);
      case 'apply_diff': {
        const original = this.virtualFileSystem.read(action.filePath);
        const updated =
          typeof action.diff === 'string'
            ? this.diffEngine.applyUnified(original, action.diff, action.base_hash)
            : this.diffEngine.apply(original, action.diff);
        this.virtualFileSystem.write(action.filePath, updated);
        return { filePath: action.filePath };
      }
      case 'edit_file': {
        const original = this.virtualFileSystem.read(action.filePath);
        const updated = this.diffEngine.applyEdits(original, action.edits, action.base_hash);
        this.virtualFileSystem.write(action.filePath, updated);
        return { filePath: action.filePath };
      }
      case 'npm_install':
        return this.npmInstaller.install({
          cwd: action.cwd,
          packages: action.packages,
        });
      case 'retry':
        return this.retryExecutor.execute(action.operation, action.callback);
      default:
        throw new ActionExecutionError(`Unsupported action: ${action.type}`);
    }
  }
}

module.exports = {
  ActionExecutionError,
  ActionExecutor,
};
