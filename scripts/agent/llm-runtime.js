const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { encodingForModel } = require('js-tiktoken');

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
    const projectContext = this.buildProjectContext();
    const system = renderSystemPrompt(artifacts.systemPrompt.value, projectContext);
    const packageSent = {
      requestId: crypto.randomUUID(),
      system,
      messages,
      tools: artifacts.tools.map((tool) => tool.value),
      retrieval: artifacts.configs.retrieval.value,
      contextBudget: artifacts.configs['context-budget'].value,
      context,
      projectContext,
      configVersions: artifacts.versions,
    };

    const tokenCounts = this.countPackageTokens(packageSent);
    packageSent.tokenCounts = tokenCounts;
    const maxInputTokens = packageSent.contextBudget.max_input_tokens;
    if (typeof maxInputTokens === 'number' && tokenCounts.total > maxInputTokens) {
      throw new Error(
        `Assembled package exceeds context-budget.json max_input_tokens (${maxInputTokens})`
      );
    }

    this.logger.logRequest(packageSent.requestId, packageSent, artifacts.versions);
    return packageSent;
  }

  buildProjectContext() {
    const projectRoot = this.configStore.projectRoot;
    const packageJsonPath = path.join(projectRoot, 'package.json');
    const appJsonPath = path.join(projectRoot, 'app.json');
    const packageJson = fs.existsSync(packageJsonPath)
      ? JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
      : {};
    const appJson = fs.existsSync(appJsonPath)
      ? JSON.parse(fs.readFileSync(appJsonPath, 'utf8'))
      : {};
    const dependencies = {
      ...(packageJson.dependencies ?? {}),
      ...(packageJson.devDependencies ?? {}),
    };
    const expoSpec = dependencies.expo ?? 'unknown';
    const reactNativeSpec = dependencies['react-native'] ?? 'unknown';
    const platforms = appJson.expo?.platforms;
    const previewTarget = Array.isArray(platforms)
      ? platforms.join(', ')
      : (appJson.expo?.platforms ?? 'ios, android');

    return {
      expoSdk: cleanVersion(expoSpec),
      reactNative: cleanVersion(reactNativeSpec),
      previewTarget,
      routerRoot: fs.existsSync(path.join(projectRoot, 'app')) ? 'app/' : 'app/',
      packageManager: fs.existsSync(path.join(projectRoot, 'package-lock.json')) ? 'npm' : 'npm',
    };
  }

  countPackageTokens(packageSent) {
    const encoding = encodingForModel('gpt-4o');
    const count = (value) => encoding.encode(value).length;
    const sections = {
      system: count(packageSent.system),
      messages: count(JSON.stringify(packageSent.messages)),
      tools: count(JSON.stringify(packageSent.tools)),
      context: count(JSON.stringify(packageSent.context)),
      contextBudget: count(JSON.stringify(packageSent.contextBudget)),
      projectContext: count(JSON.stringify(packageSent.projectContext)),
    };
    let total = count(JSON.stringify(packageSent));
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const next = count(
        JSON.stringify({
          ...packageSent,
          tokenCounts: { ...sections, total },
        })
      );
      if (next === total) {
        break;
      }
      total = next;
    }
    return { ...sections, total };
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

  async sendStreaming({ messages = [], context = {}, transport, onChunk }) {
    if (typeof transport !== 'function') {
      throw new TypeError('A streaming transport function is required');
    }

    const packageSent = this.assemblePackage({ messages, context });
    const response = await transport(packageSent, { onChunk });
    this.logger.logResponse(packageSent.requestId, response);
    return {
      requestId: packageSent.requestId,
      package: packageSent,
      response,
    };
  }
}

function cleanVersion(value) {
  if (typeof value !== 'string') {
    return String(value);
  }
  return value.replace(/^[~^>=<\s]+/, '');
}

function renderSystemPrompt(system, projectContext) {
  const replacements = {
    EXPO_SDK: projectContext.expoSdk,
    RN_VERSION: projectContext.reactNative,
    PREVIEW_TARGET: projectContext.previewTarget,
    ROUTER_ROOT: projectContext.routerRoot,
    PACKAGE_MANAGER: projectContext.packageManager,
  };
  return Object.entries(replacements).reduce(
    (rendered, [name, value]) => rendered.replaceAll(`{{${name}}}`, String(value)),
    system
  );
}

function getGitHubAuthToken({ spawnSyncImpl = spawnSync } = {}) {
  const result = spawnSyncImpl('gh', ['auth', 'token'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(
      `Unable to read GitHub authentication token: ${result.stderr || result.status}`
    );
  }
  const token = result.stdout.trim();
  if (!token) {
    throw new Error('GitHub authentication token is empty');
  }
  return token;
}

function createCopilotTransport({
  fetchImpl = globalThis.fetch,
  tokenProvider = getGitHubAuthToken,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A fetch implementation is required');
  }

  return async (packageSent, { onChunk } = {}) => {
    const token = tokenProvider();
    const messages = [{ role: 'system', content: packageSent.system }, ...packageSent.messages];
    const tools = packageSent.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    const response = await fetchImpl('https://api.githubcopilot.com/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Editor-Version': 'vscode/1.95.0',
        'Editor-Plugin-Version': 'copilot-chat/0.26.7',
        'Copilot-Integration-Id': 'vscode-chat',
        'OpenAI-Intent': 'conversation-panel',
        'User-Agent': 'GitHubCopilotChat/0.26.7',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages,
        tools,
        tool_choice: 'none',
        stream: true,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Copilot API request failed (${response.status}): ${errorText}`);
    }

    const streamResult = await readCopilotStream(response.body, onChunk);
    return streamResult;
  };
}

async function readCopilotStream(body, onChunk) {
  if (!body) {
    throw new Error('Copilot API returned an empty response body');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let usage;

  const parseEvent = (event) => {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    const data = dataLines.join('\n');
    if (!data || data === '[DONE]') {
      return;
    }
    const parsed = JSON.parse(data);
    const delta = parsed.choices?.[0]?.delta?.content;
    if (typeof delta === 'string') {
      content += delta;
      if (typeof onChunk === 'function') {
        onChunk(delta);
      }
    }
    if (parsed.usage) {
      usage = parsed.usage;
    }
  };

  const consume = (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    let separatorIndex = buffer.search(/\r?\n\r?\n/);
    while (separatorIndex >= 0) {
      const event = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex).replace(/^\r?\n\r?\n/, '');
      parseEvent(event);
      separatorIndex = buffer.search(/\r?\n\r?\n/);
    }
  };

  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      consume(value);
    }
  } else {
    for await (const chunk of body) {
      consume(chunk);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    parseEvent(buffer);
  }

  return { content, usage };
}

module.exports = {
  LLMLogger,
  LLMRuntime,
  createCopilotTransport,
  getGitHubAuthToken,
  renderSystemPrompt,
};
