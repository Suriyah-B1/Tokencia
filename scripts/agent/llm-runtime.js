const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class LLMLogger {
  constructor(logFilePath) {
    this.logFilePath = logFilePath;
  }

  append(entry) {
    fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
    fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  logRequest(requestId, packageSent, configVersions) {
    this.append({
      type: 'request',
      requestId,
      timestamp: new Date().toISOString(),
      package: packageSent,
      configVersions,
    });
  }

  logResponse(requestId, response) {
    this.append({
      type: 'response',
      requestId,
      timestamp: new Date().toISOString(),
      response,
    });
  }

  readEntries() {
    if (!fs.existsSync(this.logFilePath)) {
      return [];
    }
    return fs
      .readFileSync(this.logFilePath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  getRequest(requestId) {
    return this.readEntries().find(
      (entry) => entry.type === 'request' && entry.requestId === requestId
    );
  }

  listRequests() {
    return this.readEntries()
      .filter((entry) => entry.type === 'request')
      .map((entry) => ({
        requestId: entry.requestId,
        timestamp: entry.timestamp,
        configVersions: entry.configVersions,
      }));
  }
}

class LLMRuntime {
  constructor({ configStore, logger }) {
    this.configStore = configStore;
    this.logger = logger;
  }

  assemblePackage({ messages = [], context = {} } = {}) {
    const artifacts = this.configStore.loadAll();
    const packageSent = {
      requestId: crypto.randomUUID(),
      system: artifacts.systemPrompt.value,
      messages,
      tools: artifacts.tools.map((tool) => tool.value),
      retrieval: artifacts.configs.retrieval.value,
      contextBudget: artifacts.configs['context-budget'].value,
      context,
      configVersions: artifacts.versions,
    };

    this.logger.logRequest(packageSent.requestId, packageSent, artifacts.versions);
    return packageSent;
  }

  async send({ messages = [], context = {}, transport }) {
    if (typeof transport !== 'function') {
      throw new TypeError('A transport function is required');
    }

    const packageSent = this.assemblePackage({ messages, context });
    const response = await transport(packageSent);
    this.logger.logResponse(packageSent.requestId, response);
    return {
      requestId: packageSent.requestId,
      package: packageSent,
      response,
    };
  }
}

module.exports = {
  LLMLogger,
  LLMRuntime,
};
