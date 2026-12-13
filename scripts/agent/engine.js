const path = require('node:path');
const { ConfigStore } = require('./config-store');
const { LLMLogger, LLMRuntime } = require('./llm-runtime');
const { DebugView } = require('./debug-view');
const { StreamingJsonParser } = require('./streaming-parser');
const { Validator } = require('./validator');
const { VirtualFileSystem } = require('./virtual-filesystem');
const { DiffEngine } = require('./diff-engine');
const { NpmInstaller } = require('./npm-installer');
const { RetryExecutor } = require('./retry-executor');
const { ActionExecutor } = require('./action-executor');

function createAgentEngine({
  projectRoot,
  logFilePath = path.join(projectRoot, 'logs', 'llm.jsonl'),
}) {
  const configStore = new ConfigStore({ projectRoot });
  const logger = new LLMLogger(logFilePath);
  const llmRuntime = new LLMRuntime({ configStore, logger });
  const validator = new Validator({ configStore });
  const virtualFileSystem = new VirtualFileSystem({ validator });
  const diffEngine = new DiffEngine({ configStore });
  const npmInstaller = new NpmInstaller({ configStore });
  const retryExecutor = new RetryExecutor({ configStore });
  const actionExecutor = new ActionExecutor({
    validator,
    virtualFileSystem,
    diffEngine,
    npmInstaller,
    retryExecutor,
  });

  return {
    configStore,
    logger,
    llmRuntime,
    debugView: new DebugView(logger),
    parser: new StreamingJsonParser({ configStore }),
    validator,
    virtualFileSystem,
    diffEngine,
    npmInstaller,
    retryExecutor,
    actionExecutor,
  };
}

module.exports = {
  createAgentEngine,
};
