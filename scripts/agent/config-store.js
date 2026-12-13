const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_NAMES = [
  'retrieval',
  'validation',
  'diff-strategy',
  'npm-policy',
  'retry',
  'parser-recovery',
  'context-budget',
];

class ConfigStore {
  constructor({
    projectRoot,
    configRoot = path.join(projectRoot, 'config'),
    promptsRoot = path.join(projectRoot, 'prompts'),
  }) {
    this.projectRoot = projectRoot;
    this.configRoot = configRoot;
    this.promptsRoot = promptsRoot;
  }

  loadText(relativePath, root = this.projectRoot) {
    const filePath = path.join(root, relativePath);
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      value: content,
      version: crypto.createHash('sha256').update(content).digest('hex'),
      filePath,
    };
  }

  loadJson(relativePath, root = this.projectRoot) {
    const filePath = path.join(root, relativePath);
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      value: JSON.parse(content),
      version: crypto.createHash('sha256').update(content).digest('hex'),
      filePath,
    };
  }

  loadAll() {
    const systemPrompt = this.loadText('system.md', this.promptsRoot);
    const configs = {};
    const versions = {
      'prompts/system.md': systemPrompt.version,
    };

    for (const name of CONFIG_NAMES) {
      const config = this.loadJson(`${name}.json`, this.configRoot);
      configs[name] = config;
      versions[`config/${name}.json`] = config.version;
    }

    const toolsRoot = path.join(this.configRoot, 'tools');
    const toolFiles = fs
      .readdirSync(toolsRoot)
      .filter((file) => file.endsWith('.json'))
      .sort();
    const tools = toolFiles.map((file) => {
      const tool = this.loadJson(path.join('tools', file), this.configRoot);
      versions[`config/tools/${file}`] = tool.version;
      return tool;
    });

    return {
      systemPrompt,
      configs,
      tools,
      versions,
    };
  }

  loadConfig(name) {
    return this.loadJson(`${name}.json`, this.configRoot);
  }
}

module.exports = {
  CONFIG_NAMES,
  ConfigStore,
};
