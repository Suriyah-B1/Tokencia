#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createAgentEngine } = require('./engine');
const { createCopilotTransport } = require('./llm-runtime');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SEED_ROOTS = ['app', 'components'];
const SEED_FILES = ['app.json', 'README.md'];

function collectFiles(relativePath, root) {
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    return [];
  }
  const stat = fs.statSync(absolutePath);
  if (stat.isFile()) {
    return [relativePath];
  }
  return fs
    .readdirSync(absolutePath)
    .flatMap((entry) => collectFiles(path.join(relativePath, entry), root))
    .map((filePath) => filePath.split(path.sep).join('/'))
    .sort();
}

function seedVirtualFileSystem(vfs, expectedPaths) {
  const projectFiles = [];
  for (const relativePath of expectedPaths) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, relativePath), 'utf8');
    vfs.write(relativePath, content);
    projectFiles.push({ relativePath, content });
  }
  return projectFiles;
}

function buildContext(projectFiles, engine) {
  return {
    projectTree: projectFiles.map(({ relativePath }) => relativePath),
    projectFiles: projectFiles.map(({ relativePath, content }) => ({
      path: relativePath,
      base_hash: engine.diffEngine.hash(content),
      content,
    })),
  };
}

function toolCallDetails(line) {
  if (line.type === 'tool_call') {
    return { tool: line.tool.replace(/^functions\./, ''), args: line.args };
  }
  if (typeof line.type === 'string' && line.type !== 'plan' && line.type !== 'done') {
    const args = { ...line };
    delete args.type;
    return { tool: line.type, args };
  }
  return null;
}

async function executeToolCall(engine, line) {
  const details = toolCallDetails(line);
  if (!details) {
    return { changed: false };
  }
  const { tool, args } = details;
  if (tool === 'apply_diff') {
    await engine.actionExecutor.execute({
      type: 'apply_diff',
      filePath: args.path,
      base_hash: args.base_hash,
      diff: args.diff,
    });
    return { changed: true };
  }
  if (tool === 'edit_file') {
    await engine.actionExecutor.execute({
      type: 'edit_file',
      filePath: args.path,
      base_hash: args.base_hash,
      edits: args.edits,
    });
    return { changed: true };
  }
  if (tool === 'create_file') {
    await engine.actionExecutor.execute({
      type: 'write_file',
      filePath: args.path,
      content: args.content,
    });
    return { changed: true };
  }
  if (tool === 'read_file') {
    const files = args.paths.map((filePath) => {
      const content = engine.virtualFileSystem.read(filePath);
      return {
        path: filePath,
        content,
        base_hash: engine.diffEngine.hash(content),
      };
    });
    return { changed: false, result: { files } };
  }
  return { changed: false };
}

async function main() {
  const expectedPaths = [
    ...SEED_ROOTS.flatMap((relativePath) => collectFiles(relativePath, PROJECT_ROOT)),
    ...SEED_FILES.filter((relativePath) => fs.existsSync(path.join(PROJECT_ROOT, relativePath))),
  ].sort();
  assert(expectedPaths.includes('app/index.tsx'));
  assert(expectedPaths.includes('app/_layout.tsx'));
  assert(expectedPaths.includes('components/Button.tsx'));

  const engine = createAgentEngine({
    projectRoot: PROJECT_ROOT,
    logFilePath: path.join(PROJECT_ROOT, 'logs', 'llm-e2e.jsonl'),
  });
  const projectFiles = seedVirtualFileSystem(engine.virtualFileSystem, expectedPaths);
  const originalHome = projectFiles.find(
    ({ relativePath }) => relativePath === 'app/index.tsx'
  ).content;
  const context = buildContext(projectFiles, engine);
  const parsedLines = [];
  const transport = createCopilotTransport();
  const onChunk = (chunk) => {
    parsedLines.push(...engine.parser.push(chunk));
  };
  const requestMessage = {
    role: 'user',
    content:
      'Update app/index.tsx to a polished daily habit tracker. Preserve the existing Expo Router structure and route. Use apply_diff or edit_file with the base_hash from projectFiles. Return only NDJSON protocol lines and end with done.',
  };
  const first = await engine.llmRuntime.sendStreaming({
    messages: [requestMessage],
    context,
    transport,
    onChunk,
  });
  const second = await engine.llmRuntime.sendStreaming({
    messages: [
      requestMessage,
      { role: 'assistant', content: first.response.content },
      {
        role: 'user',
        content:
          'Continue the one-shot E2E run. Emit exactly one tool_call for apply_diff or edit_file now, then emit done. Do not emit await_results or prose.',
      },
    ],
    context,
    transport,
    onChunk,
  });
  const secondToolCalls = parsedLines.filter((line) => toolCallDetails(line));
  const readCall = secondToolCalls.find((line) => toolCallDetails(line)?.tool === 'read_file');
  assert(readCall, 'The real LLM did not request the project file');
  const readExecution = await executeToolCall(engine, readCall);
  const beforeThird = parsedLines.length;
  const third = await engine.llmRuntime.sendStreaming({
    messages: [
      requestMessage,
      { role: 'assistant', content: first.response.content },
      {
        role: 'user',
        content:
          'Continue the one-shot E2E run. Emit exactly one tool_call for apply_diff or edit_file now, then emit done. Do not emit await_results or prose.',
      },
      { role: 'assistant', content: second.response.content },
      {
        role: 'user',
        content: JSON.stringify({
          type: 'tool_result',
          id: readCall.id,
          ok: true,
          result: readExecution.result,
        }),
      },
      {
        role: 'user',
        content:
          'Use the tool_result content and hash to emit exactly one apply_diff or edit_file tool_call, then done.',
      },
    ],
    context,
    transport,
    onChunk,
  });
  parsedLines.push(...engine.parser.finish());

  const thirdLines = parsedLines.slice(beforeThird);
  const thirdToolCalls = thirdLines.filter((line) => toolCallDetails(line));
  assert(thirdToolCalls.length > 0, 'The real LLM did not emit an edit call');

  let changed = false;
  let applyError;
  for (const line of thirdToolCalls) {
    try {
      const execution = await executeToolCall(engine, line);
      changed = execution.changed || changed;
    } catch (error) {
      applyError = error;
    }
  }

  let fourth;
  if (applyError) {
    const beforeFourth = parsedLines.length;
    fourth = await engine.llmRuntime.sendStreaming({
      messages: [
        requestMessage,
        { role: 'assistant', content: first.response.content },
        {
          role: 'user',
          content:
            'Continue the one-shot E2E run. Emit exactly one tool_call for apply_diff or edit_file now, then emit done. Do not emit await_results or prose.',
        },
        { role: 'assistant', content: second.response.content },
        {
          role: 'user',
          content: JSON.stringify({
            type: 'tool_result',
            id: readCall.id,
            ok: true,
            result: readExecution.result,
          }),
        },
        {
          role: 'user',
          content:
            'Use the tool_result content and hash to emit exactly one apply_diff or edit_file tool_call, then done.',
        },
        { role: 'assistant', content: third.response.content },
        {
          role: 'user',
          content: JSON.stringify({
            type: 'tool_result',
            id: thirdToolCalls[0].id,
            ok: false,
            error: {
              code: applyError.code || applyError.name,
              hint: applyError.context || applyError.message,
            },
          }),
        },
        {
          role: 'user',
          content:
            'The apply_diff failed to match. Use edit_file now with old_string equal to the exact current file content and new_string equal to the complete updated file. Emit exactly one tool_call and done.',
        },
      ],
      context,
      transport,
      onChunk,
    });
    parsedLines.push(...engine.parser.finish());
    const fourthLines = parsedLines.slice(beforeFourth);
    const fourthToolCalls = fourthLines.filter((line) => toolCallDetails(line));
    assert(fourthToolCalls.length > 0, 'The real LLM did not emit a retry edit');
    for (const line of fourthToolCalls) {
      const execution = await executeToolCall(engine, line);
      changed = execution.changed || changed;
    }
  }

  assert(changed, 'The real LLM did not emit an applicable edit');
  assert.notEqual(engine.virtualFileSystem.read('app/index.tsx'), originalHome);
  for (const relativePath of expectedPaths) {
    assert.notEqual(
      engine.virtualFileSystem.read(relativePath),
      undefined,
      `Missing expected path: ${relativePath}`
    );
  }

  const runResults = [first, second, third];
  if (fourth) {
    runResults.push(fourth);
  }
  const requests = runResults.map(({ requestId }) => {
    const request = engine.logger.getRequest(requestId);
    const tokenCounts = request.package.tokenCounts;
    const maxInputTokens = request.package.contextBudget.max_input_tokens;
    assert(tokenCounts.total <= maxInputTokens);
    return { requestId, tokenCounts, maxInputTokens };
  });

  process.stdout.write(
    `${JSON.stringify({
      requests,
      toolCalls: parsedLines.filter((line) => toolCallDetails(line)).length,
      usage: fourth ? fourth.response.usage : third.response.usage,
      finalPaths: expectedPaths,
    })}\n`
  );
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  if (error.cause) {
    process.stderr.write(`${error.cause.stack || error.cause.message}\n`);
  }
  process.exitCode = 1;
});
