import { createRequire } from 'node:module';
import { describe, it, expect, vi } from 'vitest';

const require = createRequire(import.meta.url);
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { ConfigStore } = require('./config-store');
const { StreamingJsonParser, ParserError } = require('./streaming-parser');
const { DiffEngine, DiffError } = require('./diff-engine');
const { Validator, ValidationError } = require('./validator');
const { VirtualFileSystem } = require('./virtual-filesystem');
const { NpmInstaller } = require('./npm-installer');
const { ActionExecutor } = require('./action-executor');
const {
  LLMLogger,
  LLMRuntime,
  createCopilotTransport,
  getGitHubAuthToken,
  renderSystemPrompt,
} = require('./llm-runtime');

const projectRoot = path.resolve(__dirname, '..', '..');
const configStore = new ConfigStore({ projectRoot });
const config = (name) => configStore.loadConfig(name).value;

function createParser() {
  return new StreamingJsonParser({ configStore });
}

function validCall(type, fields = {}) {
  return JSON.stringify({ type, ...fields });
}

describe('streaming parser from parser-recovery.json', () => {
  it('reads valid NDJSON, concatenated objects, and markdown-fenced JSON', () => {
    const parser = createParser();
    const first = validCall('read_file', { paths: ['src/a.ts'] });
    const second = validCall('read_file', { paths: ['src/b.ts'] });

    expect(parser.push(`${first}\n${second}\n`)).toEqual([
      { type: 'read_file', paths: ['src/a.ts'] },
      { type: 'read_file', paths: ['src/b.ts'] },
    ]);
    expect(parser.push(`${first}${second}`)).toEqual([
      { type: 'read_file', paths: ['src/a.ts'] },
      { type: 'read_file', paths: ['src/b.ts'] },
    ]);
    expect(parser.push(`\`\`\`json\n${first}\n\`\`\``)).toEqual([
      { type: 'read_file', paths: ['src/a.ts'] },
    ]);
  });

  it('applies configured safe repairs for trailing commas and raw control characters', () => {
    const parser = createParser();
    const safeRepairs = config('parser-recovery').safe_repairs;
    expect(safeRepairs).toContain('remove_trailing_commas_outside_strings');
    expect(safeRepairs).toContain('escape_raw_control_chars_in_strings');

    expect(parser.push('{"type":"read_file","paths":["src/a.ts"],}')).toEqual([
      { type: 'read_file', paths: ['src/a.ts'] },
    ]);
    expect(parser.push('{"type":"read_file","paths":["src/a.ts"],"start_line":1}')).toEqual([
      { type: 'read_file', paths: ['src/a.ts'], start_line: 1 },
    ]);
    expect(parser.push('{"type":"read_file","paths":["src/a\u0001.ts"]}')).toEqual([
      { type: 'read_file', paths: ['src/a\u0001.ts'] },
    ]);
  });

  it('parses protocol plan and tool-call envelopes', () => {
    const parser = createParser();
    const toolCall = {
      type: 'tool_call',
      id: 'c1',
      tool: 'apply_diff',
      args: {
        path: 'src/a.ts',
        base_hash: `sha256:${'0'.repeat(64)}`,
        diff: '@@ -1 +1 @@\n-alpha\n+ALPHA',
      },
    };
    expect(parser.push(JSON.stringify({ type: 'plan', text: 'Edit the file' }))).toEqual([
      { type: 'plan', text: 'Edit the file' },
    ]);
    expect(parser.push(JSON.stringify(toolCall))).toEqual([toolCall]);
  });

  it('rejects invalid structures and does not guess missing required fields', () => {
    const parser = createParser();
    const forbidden = config('parser-recovery').forbidden_repairs;
    expect(forbidden).toContain('guess_missing_required_fields');

    expect(() => parser.push(validCall('apply_diff', { path: 'src/a.ts' }))).toThrow(ParserError);
    expect(parser.push(validCall('unknown_tool', {}))).toEqual([]);
    expect(() =>
      parser.push(
        validCall('tool_call', {
          id: 'c1',
          tool: 'unknown_tool',
          args: {},
        })
      )
    ).toThrow(ParserError);
  });

  it('returns no calls when finishing an empty stream', () => {
    expect(createParser().finish()).toEqual([]);
  });

  it('discards a truncated max-token call while keeping staged calls', () => {
    const parser = createParser();
    const staged = validCall('read_file', { paths: ['src/a.ts'] });
    expect(parser.push(staged)).toEqual([{ type: 'read_file', paths: ['src/a.ts'] }]);

    parser.push('{"type":"read_file","paths":["src/b.ts"');
    expect(parser.finish({ stopReason: 'stop_reason_max_tokens' })).toEqual([]);
  });

  it('rejects an unterminated object instead of applying a forbidden close repair', () => {
    const parser = createParser();
    expect(config('parser-recovery').forbidden_repairs).toContain(
      'auto_close_truncated_write_call'
    );
    parser.push('{"type":"read_file","paths":["src/a.ts"');
    expect(() => parser.finish()).toThrow(ParserError);
  });

  it('applies BOM and markdown recovery and unwraps configured top-level arrays', () => {
    const parser = createParser();
    const call = validCall('read_file', { paths: ['src/a.ts'] });
    expect(parser.parse(`\uFEFF${call}`)).toEqual({
      type: 'read_file',
      paths: ['src/a.ts'],
    });
    expect(parser.parse(`\`\`\`json\n${call}\n\`\`\``)).toEqual({
      type: 'read_file',
      paths: ['src/a.ts'],
    });
    expect(parser.push(`[${call},${call}]`)).toEqual([
      { type: 'read_file', paths: ['src/a.ts'] },
      { type: 'read_file', paths: ['src/a.ts'] },
    ]);
  });

  it('rejects objects over the configured maximum size', () => {
    const parser = createParser();
    const maxBytes = config('parser-recovery').stream.max_object_bytes;
    const oversized = validCall('read_file', {
      paths: ['x'.repeat(maxBytes)],
    });
    expect(() => parser.push(oversized)).toThrow(
      expect.objectContaining({ message: expect.stringContaining(String(maxBytes)) })
    );
  });

  it('rejects non-string chunks and unknown arguments', () => {
    const parser = createParser();
    expect(() => parser.push(Buffer.from('{}'))).toThrow(TypeError);
    expect(() => parser.push(validCall('read_file', { paths: ['src/a.ts'], extra: true }))).toThrow(
      ParserError
    );
  });
});

describe('diff conflicts from diff-strategy.json', () => {
  const original = ['alpha', 'beta', 'gamma', 'delta'].join('\n');
  const engine = new DiffEngine({ configStore });

  it('rejects STALE_FILE and returns the new hash', () => {
    const currentHash = engine.hash(original);
    expect(() =>
      engine.applyUnified(original, '@@ -1 +1 @@\n-alpha\n+ALPHA', 'sha256:bad')
    ).toThrow(expect.objectContaining({ code: 'STALE_FILE', newHash: currentHash }));
  });

  it('returns configured 20 lines of context for NO_MATCH', () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line-${index + 1}`);
    const content = lines.join('\n');
    const diff = '@@ -15 +15 @@\n-missing\n+replacement';
    let error;
    try {
      engine.applyUnified(content, diff, engine.hash(content));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DiffError);
    expect(error.code).toBe('NO_MATCH');
    expect(error.context.split('\n')).toHaveLength(20);
  });

  it('rejects overlapping hunks', () => {
    const diff = [
      '@@ -1,2 +1,2 @@',
      ' alpha',
      '-beta',
      '+BETA',
      '@@ -2,2 +2,2 @@',
      ' beta',
      '-gamma',
      '+GAMMA',
    ].join('\n');
    expect(() => engine.applyUnified(original, diff, engine.hash(original))).toThrow(
      expect.objectContaining({ code: 'OVERLAP' })
    );
  });

  it('makes multi-edit calls atomic', () => {
    const edits = [
      { old_string: 'alpha', new_string: 'ALPHA' },
      { old_string: 'missing', new_string: 'never' },
    ];
    expect(() => engine.applyEdits(original, edits, engine.hash(original))).toThrow(
      expect.objectContaining({ code: 'NO_MATCH' })
    );
    expect(
      engine.applyEdits(
        original,
        [{ old_string: 'alpha', new_string: 'ALPHA' }],
        engine.hash(original)
      )
    ).toBe(original.replace('alpha', 'ALPHA'));
  });

  it('covers exact replacement, replace-all, stale, and invalid edit branches', () => {
    const currentHash = engine.hash(original);
    expect(() =>
      engine.applyEdits(original, [{ old_string: 'alpha', new_string: 'ALPHA' }], 'sha256:bad')
    ).toThrow(expect.objectContaining({ code: 'STALE_FILE' }));
    expect(() => engine.applyEdits(original, [{ old_string: 'alpha' }], currentHash)).toThrow(
      'Invalid edit'
    );
    expect(
      engine.applyEdits(
        original,
        [{ old_string: 'alpha', new_string: 'ALPHA', replace_all: true }],
        currentHash
      )
    ).toBe(original.replace('alpha', 'ALPHA'));
    expect(() =>
      engine.applyEdits(
        'alpha alpha',
        [{ old_string: 'alpha', new_string: 'ALPHA' }],
        engine.hash('alpha alpha')
      )
    ).toThrow(expect.objectContaining({ code: 'NOT_UNIQUE' }));
  });

  it('returns a valid updated string for a matching unified diff', () => {
    expect(
      engine.applyUnified(original, '@@ -1 +1 @@\n-alpha\n+ALPHA', engine.hash(original))
    ).toBe(original.replace('alpha', 'ALPHA'));
  });

  it('keeps the virtual filesystem unchanged when an integration write fails', async () => {
    const validator = new Validator({ configStore });
    const vfs = new VirtualFileSystem({ validator });
    const executor = new ActionExecutor({
      validator,
      virtualFileSystem: vfs,
      diffEngine: engine,
      npmInstaller: null,
      retryExecutor: null,
    });
    vfs.write('src/a.ts', original);
    const before = vfs.snapshot();

    await expect(
      executor.execute({
        type: 'apply_diff',
        filePath: 'src/a.ts',
        base_hash: 'sha256:bad',
        diff: '@@ -1 +1 @@\n-alpha\n+ALPHA',
      })
    ).rejects.toMatchObject({ code: 'STALE_FILE' });
    expect(vfs.snapshot()).toEqual(before);
    expect(vfs.read('src/a.ts')).toBe(original);
    expect(vfs.list('src')).toEqual(['src/a.ts']);

    await expect(
      executor.execute({
        type: 'edit_file',
        filePath: 'src/a.ts',
        base_hash: engine.hash(original),
        edits: [
          { old_string: 'alpha', new_string: 'ALPHA' },
          { old_string: 'missing', new_string: 'never' },
        ],
      })
    ).rejects.toMatchObject({ code: 'NO_MATCH' });
    expect(vfs.snapshot()).toEqual(before);
    expect(vfs.read('src/a.ts')).toBe(original);
  });
});

describe('validator from validation.json', () => {
  const validator = new Validator({ configStore });
  const policy = config('validation');

  it.each([
    '../../etc',
    '/etc/passwd',
    'C:\\Windows\\system.ini',
    'C:/Windows/system.ini',
    '//server/share',
    '\\\\server\\share',
  ])('rejects traversal and absolute paths: %s', (filePath) => {
    expect(() => validator.validatePath(filePath)).toThrow(ValidationError);
  });

  it('enforces configured path length, depth, control, and allowed-path rules', () => {
    const pathRules = policy.path_rules;
    const tooLong = `src/${'x'.repeat(pathRules.max_path_length)}`;
    const tooDeep = `src/${'a/'.repeat(pathRules.max_depth)}file.ts`;

    expect(() => validator.validatePath(tooLong)).toThrow(
      expect.objectContaining({ message: expect.stringContaining('maximum length') })
    );
    expect(() => validator.validatePath(tooDeep)).toThrow(
      expect.objectContaining({ message: expect.stringContaining('maximum depth') })
    );
    expect(() => validator.validatePath('src/a\u0001.ts')).toThrow(
      expect.objectContaining({ message: expect.stringContaining('control characters') })
    );
    expect(() => validator.validatePath('test/file.ts')).toThrow(
      expect.objectContaining({ message: expect.stringContaining('not allowed') })
    );
    expect(validator.validatePath('src/a.ts')).toBe('src/a.ts');
  });

  it('rejects empty paths, read-only paths, and blocked operations', () => {
    expect(() => validator.validatePath('')).toThrow(ValidationError);
    expect(() => validator.validatePath('package.json')).toThrow(
      expect.objectContaining({ message: expect.stringContaining('read-only') })
    );
    expect(() => validator.validateAction({ type: 'shell_exec' })).toThrow(
      expect.objectContaining({ message: expect.stringContaining('blocked') })
    );
    expect(() => validator.validateAction({})).toThrow(ValidationError);
  });

  it.each(['node_modules/pkg/index.js', '.env', 'app/.env.local'])(
    'rejects configured blocked paths: %s',
    (filePath) => {
      expect(policy.blocked).toContain(
        filePath.startsWith('node_modules') ? 'node_modules/**' : '**/.env*'
      );
      expect(() => validator.validatePath(filePath)).toThrow(ValidationError);
    }
  );

  it('blocks private keys and API tokens via configured content rules', () => {
    const privateKeyRule = policy.content_rules.find((rule) => rule.id === 'private_key');
    const providerRule = policy.content_rules.find((rule) => rule.id === 'provider_secret');
    expect(privateKeyRule.severity).toBe('block');
    expect(providerRule.severity).toBe('block');

    expect(() => validator.validateContent('-----BEGIN PRIVATE KEY-----')).toThrow(
      expect.objectContaining({ code: 'reject_and_report', rule: 'private_key' })
    );
    expect(() => validator.validateContent('sk_live_1234567890abcdef')).toThrow(
      expect.objectContaining({ code: 'reject_and_report', rule: 'provider_secret' })
    );
  });

  it('returns reject_retry for configured placeholders', () => {
    const placeholder = policy.content_rules.find((rule) => rule.id === 'placeholder');
    expect(placeholder.severity).toBe('reject_retry');
    expect(() => validator.validateContent('// ... existing code')).toThrow(
      expect.objectContaining({ code: 'reject_retry', rule: 'placeholder' })
    );
  });

  it('enforces configured file size and count limits', () => {
    const maxBytes = policy.size_limits.max_file_bytes;
    const maxFiles = policy.size_limits.max_files_written_per_turn;
    expect(() => validator.validateFileSize('x'.repeat(maxBytes + 1))).toThrow(
      expect.objectContaining({ message: expect.stringContaining(String(maxBytes)) })
    );
    expect(() => validator.validateFileCount(maxFiles + 1)).toThrow(
      expect.objectContaining({ message: expect.stringContaining(String(maxFiles)) })
    );
    expect(() => validator.validateFileSize(Buffer.from('ok'))).not.toThrow();
  });

  it('allows warning rules and rejects invalid content types', () => {
    expect(() => validator.validateContent('http://example.com')).not.toThrow();
    expect(() => validator.validateContent(Buffer.from('text'))).toThrow(ValidationError);
  });
});

describe('npm sandbox from npm-policy.json', () => {
  const policy = config('npm-policy');
  const project = projectRoot;

  it('hard-rejects configured blocked packages', () => {
    const packageName = Object.keys(policy.blocked)[0];
    const installer = new NpmInstaller({ configStore });
    expect(() => installer.install({ cwd: project, packages: [packageName] })).toThrow(
      expect.objectContaining({ code: 'BLOCKED' })
    );
  });

  it('returns the configured queued response for approval packages', async () => {
    const packageName = policy.requires_approval[0];
    const installer = new NpmInstaller({ configStore });
    await expect(installer.install({ cwd: project, packages: [packageName] })).resolves.toEqual(
      policy.queued_response
    );
  });

  it('queues configured-but-unlisted packages through the default decision', async () => {
    const installer = new NpmInstaller({ configStore });
    await expect(
      installer.install({ cwd: project, packages: ['unlisted-package'] })
    ).resolves.toEqual(policy.queued_response);
  });

  it('executes the configured auto-install command and handles spawn failures', async () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    const spawnImpl = vi.fn(() => child);
    const installer = new NpmInstaller({ configStore, spawnImpl });
    const packageName = policy.auto_install[0];
    const install = installer.install({ cwd: project, packages: [packageName] });
    child.stdout.write('ok');
    child.emit('close', 0);
    await expect(install).resolves.toEqual({ stdout: 'ok', stderr: '' });
    expect(spawnImpl).toHaveBeenCalledWith(
      policy.install.runtime_command.split(' ')[0],
      [...policy.install.runtime_command.split(' ').slice(1), packageName],
      expect.objectContaining({ cwd: project })
    );

    const errorChild = new EventEmitter();
    errorChild.stdout = new PassThrough();
    errorChild.stderr = new PassThrough();
    errorChild.kill = vi.fn();
    const errorInstaller = new NpmInstaller({
      configStore,
      spawnImpl: vi.fn(() => errorChild),
    });
    const failed = errorInstaller.install({ cwd: project, packages: [packageName] });
    const rejection = expect(failed).rejects.toThrow('spawn failed');
    errorChild.emit('error', new Error('spawn failed'));
    await rejection;
  });

  it('rejects a non-zero install exit and a cwd outside the project root', async () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    const installer = new NpmInstaller({
      configStore,
      spawnImpl: vi.fn(() => child),
    });
    const packageName = policy.auto_install[0];
    const install = installer.install({ cwd: project, packages: [packageName] });
    child.stderr.write('failed');
    child.emit('close', 1);
    await expect(install).rejects.toMatchObject({ code: 1, stderr: 'failed' });

    expect(() =>
      installer.install({
        cwd: path.join(project, 'not-allowed'),
        packages: [packageName],
      })
    ).toThrow(expect.objectContaining({ message: expect.stringContaining('not allowed') }));
  });

  it('aborts a timed-out install without changing the virtual filesystem', async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    const spawnImpl = vi.fn(() => child);
    const installer = new NpmInstaller({ configStore, spawnImpl });
    const validator = new Validator({ configStore });
    const vfs = new VirtualFileSystem({ validator });
    vfs.write('src/a.ts', 'unchanged');
    const before = vfs.snapshot();

    const packageName = policy.auto_install[0];
    const install = installer.install({ cwd: project, packages: [packageName] });
    const rejection = expect(install).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(policy.install.timeout_ms);
    await rejection;
    expect(vfs.snapshot()).toEqual(before);
    vi.useRealTimers();
  });
});

describe('virtual filesystem from validation.json', () => {
  it('supports read, list, delete, snapshot, and restore', () => {
    const validator = new Validator({ configStore });
    const vfs = new VirtualFileSystem({ validator });
    vfs.write('src/a.ts', 'a');
    vfs.write('src/b.ts', 'b');
    expect(vfs.read('src/a.ts')).toBe('a');
    expect(vfs.read('src/missing.ts')).toBeUndefined();
    expect(vfs.list('src')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(vfs.list()).toEqual(['src/a.ts', 'src/b.ts']);

    const snapshot = vfs.snapshot();
    expect(() => vfs.delete('src/a.ts')).toThrow(
      expect.objectContaining({ message: expect.stringContaining('blocked') })
    );
    expect(vfs.list('src')).toEqual(['src/a.ts', 'src/b.ts']);
    vfs.restore(snapshot);
    expect(vfs.read('src/a.ts')).toBe('a');
    expect(() => vfs.restore({})).toThrow(TypeError);
  });
});

describe('real LLM input packaging and streaming transport', () => {
  it('injects actual project placeholders and logs exact context-budget counts', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-package-'));
    try {
      const logger = new LLMLogger(path.join(tempRoot, 'llm.jsonl'));
      const runtime = new LLMRuntime({ configStore, logger });
      const packageSent = runtime.assemblePackage({
        messages: [{ role: 'user', content: 'Build the app' }],
        context: { projectTree: ['app/index.tsx'] },
      });
      const packageJson = JSON.parse(
        fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')
      );
      const expoSpec = packageJson.dependencies.expo;
      const reactNativeSpec = packageJson.dependencies['react-native'];

      expect(packageSent.system).not.toContain('{{EXPO_SDK}}');
      expect(packageSent.system).toContain(`Expo SDK: ${expoSpec.replace(/^[~^>=<\s]+/, '')}`);
      expect(packageSent.system).toContain(
        `React Native: ${reactNativeSpec.replace(/^[~^>=<\s]+/, '')}`
      );
      expect(packageSent.projectContext.expoSdk).toBe(expoSpec.replace(/^[~^>=<\s]+/, ''));
      expect(packageSent.tokenCounts.total).toBeGreaterThan(0);
      expect(packageSent.tokenCounts.total).toBeLessThanOrEqual(
        packageSent.contextBudget.max_input_tokens
      );
      expect(logger.getRequest(packageSent.requestId).package.tokenCounts).toEqual(
        packageSent.tokenCounts
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('streams Copilot SSE content and preserves usage', async () => {
    const chunks = [];
    let requestBody;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"{\\"type\\":\\"plan\\""}}]}\n\n'
          )
        );
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"}"}}],"usage":{"total_tokens":1}}\n\n' +
              'data: [DONE]\n\n'
          )
        );
        controller.close();
      },
    });
    const transport = createCopilotTransport({
      tokenProvider: () => 'test-token',
      fetchImpl: async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return {
          ok: true,
          status: 200,
          body: stream,
          text: async () => '',
        };
      },
    });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-stream-'));
    try {
      const runtime = new LLMRuntime({
        configStore,
        logger: new LLMLogger(path.join(tempRoot, 'llm.jsonl')),
      });
      const packageSent = runtime.assemblePackage({
        messages: [{ role: 'user', content: 'Build the app' }],
      });
      const response = await transport(packageSent, {
        onChunk(chunk) {
          chunks.push(chunk);
        },
      });
      expect(response.content).toBe('{"type":"plan"}');
      expect(response.usage).toEqual({ total_tokens: 1 });
      expect(chunks).toEqual(['{"type":"plan"', '}']);
      expect(requestBody.model).toBe('gpt-4o');
      expect(requestBody.tool_choice).toBe('none');
      expect(requestBody.stream).toBe(true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects failed Copilot API responses and renders system placeholders', async () => {
    const transport = createCopilotTransport({
      tokenProvider: () => 'test-token',
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => 'unauthorized',
      }),
    });
    const rendered = renderSystemPrompt(
      '{{EXPO_SDK}} {{RN_VERSION}} {{PREVIEW_TARGET}} {{ROUTER_ROOT}} {{PACKAGE_MANAGER}}',
      {
        expoSdk: '56',
        reactNative: '0.85',
        previewTarget: 'ios, android',
        routerRoot: 'app/',
        packageManager: 'npm',
      }
    );
    expect(rendered).toBe('56 0.85 ios, android app/ npm');
    await expect(transport({ system: '', messages: [], tools: [] })).rejects.toThrow(
      'Copilot API request failed (401)'
    );
  });

  it('covers send, sendStreaming, auth token, and empty-body branches', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-runtime-'));
    try {
      const runtime = new LLMRuntime({
        configStore,
        logger: new LLMLogger(path.join(tempRoot, 'llm.jsonl')),
      });
      const sent = await runtime.send({
        messages: [{ role: 'user', content: 'send' }],
        transport: async () => ({ content: 'sent' }),
      });
      expect(sent.response).toEqual({ content: 'sent' });

      const streamed = await runtime.sendStreaming({
        messages: [{ role: 'user', content: 'stream' }],
        onChunk: vi.fn(),
        transport: async (_packageSent, { onChunk }) => {
          onChunk('chunk');
          return { content: 'streamed' };
        },
      });
      expect(streamed.response).toEqual({ content: 'streamed' });

      expect(
        getGitHubAuthToken({
          spawnSyncImpl: () => ({ status: 0, stdout: 'token\n', stderr: '' }),
        })
      ).toBe('token');
      expect(() =>
        getGitHubAuthToken({
          spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'failed' }),
        })
      ).toThrow('Unable to read GitHub authentication token');
      expect(() =>
        getGitHubAuthToken({
          spawnSyncImpl: () => ({ status: 0, stdout: '', stderr: '' }),
        })
      ).toThrow('GitHub authentication token is empty');

      expect(() => createCopilotTransport({ fetchImpl: null })).toThrow(
        'A fetch implementation is required'
      );
      const emptyBodyTransport = createCopilotTransport({
        tokenProvider: () => 'test-token',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          body: null,
        }),
      });
      await expect(emptyBodyTransport({ system: '', messages: [], tools: [] })).rejects.toThrow(
        'empty response body'
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('reads async-iterable Copilot streams with a final unterminated event', async () => {
    const body = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('data: {"choices":[{"delta":{"content":"final"}}]}');
      },
    };
    const transport = createCopilotTransport({
      tokenProvider: () => 'test-token',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body,
      }),
    });
    await expect(transport({ system: '', messages: [], tools: [] })).resolves.toEqual({
      content: 'final',
      usage: undefined,
    });
  });
});
