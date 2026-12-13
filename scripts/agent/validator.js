const path = require('node:path');
const { Buffer } = require('node:buffer');

class ConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

function globToRegExp(glob) {
  let pattern = '';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === '*') {
      if (glob[index + 1] === '*') {
        pattern += '.*';
        index += 1;
      } else {
        pattern += '[^/]*';
      }
    } else if (character === '?') {
      pattern += '[^/]';
    } else {
      pattern += character.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

class Validator {
  constructor({ configStore }) {
    this.configStore = configStore;
  }

  loadPolicy() {
    const config = this.configStore.loadConfig('validation').value;
    if (!config || typeof config !== 'object') {
      throw new ConfigurationError('validation.json must contain an object');
    }
    return config;
  }

  validatePath(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new ValidationError('A file path is required');
    }
    if (path.isAbsolute(filePath) || filePath.includes('\\')) {
      throw new ValidationError('File paths must be workspace-relative POSIX paths');
    }
    const normalized = path.posix.normalize(filePath);
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new ValidationError('File path escapes the workspace');
    }

    const policy = this.loadPolicy();
    const allowedPaths = policy.allowedPaths;
    if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
      throw new ConfigurationError('validation.json has no allowedPaths');
    }
    if (
      !allowedPaths.some((glob) => {
        if (typeof glob !== 'string') {
          return false;
        }
        return globToRegExp(glob).test(normalized);
      })
    ) {
      throw new ValidationError(`Path is not allowed: ${normalized}`);
    }
    return normalized;
  }

  validateAction(action) {
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
      throw new ValidationError('An action type is required');
    }
    const policy = this.loadPolicy();
    const allowedOperations = policy.allowedOperations;
    const blockedOperations = policy.blockedOperations;
    if (!Array.isArray(allowedOperations) || !allowedOperations.includes(action.type)) {
      throw new ConfigurationError(`validation.json does not allow operation ${action.type}`);
    }
    if (Array.isArray(blockedOperations) && blockedOperations.includes(action.type)) {
      throw new ValidationError(`Operation is blocked: ${action.type}`);
    }
    return action;
  }

  validateFileSize(content) {
    const policy = this.loadPolicy();
    const limit = policy.limits?.maxFileSizeBytes;
    if (typeof limit !== 'number') {
      throw new ConfigurationError('validation.json has no maxFileSizeBytes');
    }
    const size =
      typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : Buffer.byteLength(content);
    if (size > limit) {
      throw new ValidationError(`File exceeds ${limit} bytes`);
    }
  }

  validateFileCount(count) {
    const policy = this.loadPolicy();
    const limit = policy.limits?.maxFiles;
    if (typeof limit !== 'number') {
      throw new ConfigurationError('validation.json has no maxFiles');
    }
    if (count > limit) {
      throw new ValidationError(`Workspace exceeds ${limit} files`);
    }
  }
}

module.exports = {
  ConfigurationError,
  ValidationError,
  Validator,
  globToRegExp,
};
