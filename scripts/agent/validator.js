const path = require('node:path');
const { Buffer } = require('node:buffer');

class ConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

class ValidationError extends Error {
  constructor(message, { code, rule } = {}) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.rule = rule;
  }
}

function globToRegExp(glob) {
  let pattern = '';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === '*' && glob[index + 1] === '*' && glob[index + 2] === '/') {
      pattern += '(?:.*\\/)?';
      index += 2;
    } else if (character === '*') {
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
    if (path.isAbsolute(filePath) || path.posix.isAbsolute(filePath) || filePath.includes('\\')) {
      throw new ValidationError('File paths must be workspace-relative POSIX paths');
    }
    const normalized = path.posix.normalize(filePath);
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new ValidationError('File path escapes the workspace');
    }

    const policy = this.loadPolicy();
    const pathRules = policy.path_rules ?? {};
    if (pathRules.reject_null_and_control_chars && /[\0-\x1f\x7f]/.test(filePath)) {
      throw new ValidationError('File path contains control characters');
    }
    if (
      pathRules.reject_parent_segments &&
      filePath.split('/').some((segment) => segment === '..')
    ) {
      throw new ValidationError('File path escapes the workspace');
    }
    if (
      typeof pathRules.max_path_length === 'number' &&
      filePath.length > pathRules.max_path_length
    ) {
      throw new ValidationError('File path exceeds the maximum length');
    }
    if (
      typeof pathRules.max_depth === 'number' &&
      normalized.split('/').filter(Boolean).length > pathRules.max_depth
    ) {
      throw new ValidationError('File path exceeds the maximum depth');
    }

    const blocked = policy.blocked;
    if (
      Array.isArray(blocked) &&
      blocked.some((glob) => typeof glob === 'string' && globToRegExp(glob).test(normalized))
    ) {
      throw new ValidationError(`Path is blocked: ${normalized}`);
    }

    const readOnly = policy.read_only;
    if (
      Array.isArray(readOnly) &&
      readOnly.some((glob) => typeof glob === 'string' && globToRegExp(glob).test(normalized))
    ) {
      throw new ValidationError(`Path is read-only: ${normalized}`);
    }

    const allowedPaths = policy.allowedPaths ?? policy.allowed_write;
    if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
      throw new ConfigurationError('validation.json has no allowedPaths');
    }
    if (
      !allowedPaths.some((glob) => {
        if (typeof glob !== 'string') {
          return false;
        }
        const pattern = globToRegExp(glob);
        return pattern.test(normalized) || pattern.test(`${normalized}/`);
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
    const blockedOperations = policy.blockedOperations ?? policy.blocked_operations;
    if (
      Array.isArray(allowedOperations) &&
      allowedOperations.length > 0 &&
      !allowedOperations.includes(action.type)
    ) {
      throw new ConfigurationError(`validation.json does not allow operation ${action.type}`);
    }
    if (Array.isArray(blockedOperations) && blockedOperations.includes(action.type)) {
      throw new ValidationError(`Operation is blocked: ${action.type}`);
    }
    return action;
  }

  validateFileSize(content) {
    const policy = this.loadPolicy();
    const limit = policy.limits?.maxFileSizeBytes ?? policy.size_limits?.max_file_bytes;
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
    const limit = policy.limits?.maxFiles ?? policy.size_limits?.max_files_written_per_turn;
    if (typeof limit !== 'number') {
      throw new ConfigurationError('validation.json has no maxFiles');
    }
    if (count > limit) {
      throw new ValidationError(`Workspace exceeds ${limit} files`);
    }
  }

  validateContent(content) {
    if (typeof content !== 'string') {
      throw new ValidationError('File content must be a string');
    }
    const policy = this.loadPolicy();
    const rules = policy.content_rules;
    if (!Array.isArray(rules)) {
      return;
    }

    for (const rule of rules) {
      if (typeof rule.regex === 'string' && new RegExp(rule.regex, 'i').test(content)) {
        const severity = rule.severity;
        if (severity === 'block') {
          throw new ValidationError(`Content rule ${rule.id} rejected the file`, {
            code: 'reject_and_report',
            rule: rule.id,
          });
        }
        if (severity === 'reject_retry') {
          throw new ValidationError(`Content rule ${rule.id} requires a retry`, {
            code: 'reject_retry',
            rule: rule.id,
          });
        }
      }
    }
  }
}

module.exports = {
  ConfigurationError,
  ValidationError,
  Validator,
  globToRegExp,
};
