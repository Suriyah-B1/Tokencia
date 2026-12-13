const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createAgentEngine } = require('./engine');
const { ConfigStore } = require('./config-store');
const { StreamingJsonParser } = require('./streaming-parser');
const { DebugView } = require('./debug-view');

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function createAgentProject(root) {
  fs.mkdirSync(path.join(root, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config', 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'prompts', 'system.md'), '', 'utf8');
  writeJson(path.join(root, 'config', 'tools', 'test.json'), {
    name: 'test',
    description: 'test tool',
    inputSchema: { type: 'object' },
  });

  const defaults = {
    retrieval: { weights: { test: 1 } },
    validation: {
      allowedPaths: ['src', 'src/**'],
      allowedOperations: [
        'read_file',
        'write_file',
        'delete_file',
        'list_files',
        'apply_diff',
        'npm_install',
        'retry',
      ],
      blockedOperations: [],
      limits: {
        maxFileSizeBytes: 1024,
        maxFiles: 10,
      },
    },
    'diff-strategy': {
      strategies: {
        findReplace: {
          mode: 'findReplace',
          conflictPolicy: 'abort',
        },
      },
      partialEdit: {
        requireContext: false,
        maxEdits: 1,
      },
    },
    'npm-policy': {
      enabled: false,
    },
    retry: {
      order: ['test'],
      maxAttempts: 2,
      backoffMs: 0,
      retryOn: ['RetryError'],
    },
    'parser-recovery': {
      rules: [],
    },
    'context-budget': {
      maxTokens: 1000,
      reserveTokens: 100,
      truncation: {
        strategy: 'test',
        keep: [],
      },
    },
  };

  for (const [name, value] of Object.entries(defaults)) {
    writeJson(path.join(root, 'config', `${name}.json`), value);
  }

  return root;
}

function createTempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-engine-'));
  createAgentProject(root);
  return root;
}

test('config files hot reload and LLM requests log exact packages', async () => {
  const root = createTempProject();

  try {
    const engine = createAgentEngine({
      projectRoot: root,
      logFilePath: path.join(root, 'logs', 'llm.jsonl'),
    });
    const first = engine.llmRuntime.assemblePackage({
      messages: [{ role: 'user', content: 'hello' }],
    });

    writeJson(path.join(root, 'config', 'retrieval.json'), {
      weights: { test: 2 },
    });
    const second = engine.llmRuntime.assemblePackage({
      messages: [{ role: 'user', content: 'again' }],
    });

    assert.equal(first.retrieval.weights.test, 1);
    assert.equal(second.retrieval.weights.test, 2);
    assert.notEqual(
      first.configVersions['config/retrieval.json'],
      second.configVersions['config/retrieval.json']
    );

    let transported;
    const sent = await engine.llmRuntime.send({
      messages: [{ role: 'user', content: 'send' }],
      transport: async (packageSent) => {
        transported = packageSent;
        return { content: 'response' };
      },
    });
    const loggedRequest = engine.logger.getRequest(sent.requestId);

    assert.deepEqual(loggedRequest.package, transported);
    assert.equal(
      engine.logger.readEntries().filter((entry) => entry.type === 'response').length,
      1
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('streaming parser applies configured recovery rules', () => {
  const root = createTempProject();

  try {
    writeJson(path.join(root, 'config', 'parser-recovery.json'), {
      rules: [
        {
          pattern: 'TRAILING',
          replacement: '"ok"',
          flags: 'g',
        },
      ],
    });
    const parser = new StreamingJsonParser({
      configStore: new ConfigStore({ projectRoot: root }),
    });

    assert.deepEqual(parser.push('{"a":TRAILING}'), [{ a: 'ok' }]);
    assert.deepEqual(parser.push('{"b":2}{"c":3}'), [{ b: 2 }, { c: 3 }]);
    assert.deepEqual(parser.finish(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validator, virtual filesystem, diff engine, and action executor work together', async () => {
  const root = createTempProject();

  try {
    const engine = createAgentEngine({
      projectRoot: root,
      logFilePath: path.join(root, 'logs', 'llm.jsonl'),
    });
    await engine.actionExecutor.execute({
      type: 'write_file',
      filePath: 'src/app.txt',
      content: 'hello world',
    });
    await engine.actionExecutor.execute({
      type: 'apply_diff',
      filePath: 'src/app.txt',
      diff: {
        strategy: 'findReplace',
        find: 'world',
        replace: 'there',
      },
    });

    assert.equal(engine.virtualFileSystem.read('src/app.txt'), 'hello there');
    assert.deepEqual(engine.virtualFileSystem.list('src'), ['src/app.txt']);
    assert.throws(() => engine.validator.validatePath('../escape'), /escapes/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('npm installer reads policy and executes a configured command', async () => {
  const root = createTempProject();
  const cwd = path.join(root, 'sandbox');
  fs.mkdirSync(cwd, { recursive: true });

  try {
    writeJson(path.join(root, 'config', 'npm-policy.json'), {
      enabled: true,
      command: process.execPath,
      args: ['-e', 'process.stdout.write("ok")'],
      pinning: {
        requireExact: false,
        allowedPackages: [],
        allowedRegistries: [],
      },
      sandbox: {
        timeoutMs: 10000,
        envAllowlist: ['PATH', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP'],
        cwdAllowlist: [cwd],
      },
    });
    const engine = createAgentEngine({
      projectRoot: root,
      logFilePath: path.join(root, 'logs', 'llm.jsonl'),
    });
    const result = await engine.npmInstaller.install({ cwd, packages: [] });
    assert.equal(result.stdout, 'ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('debug view shows the exact assembled package', () => {
  const root = createTempProject();

  try {
    const engine = createAgentEngine({
      projectRoot: root,
      logFilePath: path.join(root, 'logs', 'llm.jsonl'),
    });
    const packageSent = engine.llmRuntime.assemblePackage({
      messages: [{ role: 'user', content: 'debug' }],
    });
    const debugView = new DebugView(engine.logger);
    let html = '';
    const response = {
      writeHead(statusCode, headers) {
        assert.equal(statusCode, 200);
        assert.equal(headers['Content-Type'], 'text/html; charset=utf-8');
      },
      end(content) {
        html = content;
      },
    };

    debugView.handle({ method: 'GET', url: `/admin/debug/llm/${packageSent.requestId}` }, response);
    assert.match(html, /debug/);
    assert.match(html, /requestId/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
