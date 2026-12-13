class VirtualFileSystem {
  constructor({ validator }) {
    this.validator = validator;
    this.files = new Map();
  }

  read(filePath) {
    this.validator.validateAction({ type: 'read_file' });
    const normalized = this.validator.validatePath(filePath);
    return this.files.get(normalized);
  }

  write(filePath, content) {
    this.validator.validateAction({ type: 'write_file' });
    const normalized = this.validator.validatePath(filePath);
    this.validator.validateFileSize(content);
    this.validator.validateContent(content);
    this.files.set(normalized, content);
    this.validator.validateFileCount(this.files.size);
  }

  delete(filePath) {
    this.validator.validateAction({ type: 'delete_file' });
    const normalized = this.validator.validatePath(filePath);
    this.files.delete(normalized);
  }

  list(directory = '') {
    this.validator.validateAction({ type: 'list_files' });
    const normalized = directory ? this.validator.validatePath(directory) : '';
    const prefix = normalized ? `${normalized}/` : '';
    return [...this.files.keys()].filter((filePath) => filePath.startsWith(prefix));
  }

  snapshot() {
    return new Map(this.files);
  }

  restore(snapshot) {
    if (!(snapshot instanceof Map)) {
      throw new TypeError('A Map snapshot is required');
    }
    this.files = new Map(snapshot);
  }
}

module.exports = {
  VirtualFileSystem,
};
