const { defineConfig } = require('vitest/config');

module.exports = defineConfig({
  test: {
    include: [
      'scripts/agent/config-runtime.test.js', 
      'scripts/dependency-index/**/*.test.ts', 
      'src/selector/**/*.test.ts', 
      'src/budget/**/*.test.ts', 
      'src/skills/**/*.test.ts', 
      'src/knowledge/**/*.test.ts',
      'src/agent/**/*.test.ts' // <--- ADDED HERE
    ],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: [
        'scripts/agent/streaming-parser.js',
        'scripts/agent/diff-engine.js',
        'scripts/agent/validator.js',
        'scripts/agent/npm-installer.js',
        'scripts/agent/virtual-filesystem.js',
        'scripts/agent/llm-runtime.js',
        'src/selector/**/*.ts',
        'src/budget/**/*.ts',
        'src/skills/**/*.ts',
        'src/knowledge/**/*.ts',
        'src/agent/**/*.ts' // <--- CHANGED TO .ts (no test)
      ],
      thresholds: {
        statements: 85,
        branches: 75,
        functions: 85,
        lines: 85,
      },
    },
  },
});