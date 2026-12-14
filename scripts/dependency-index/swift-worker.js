#!/usr/bin/env node
const queryCache = new WeakMap();

function getCachedQuery(language, querySource) {
  let langCache = queryCache.get(language);
  if (!langCache) {
    langCache = new Map();
    queryCache.set(language, langCache);
  }
  
  if (!langCache.has(querySource)) {
    langCache.set(querySource, new Query(language, querySource));
  }
  return langCache.get(querySource);
}

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { Language, Parser, Query } = require('web-tree-sitter');
const profileEnabled = process.env.DEPENDENCY_INDEX_PROFILE === '1';

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  await Parser.init();
  const wasm = fs.readFileSync(require.resolve('tree-sitter-wasms/out/tree-sitter-swift.wasm'));
  const language = await Language.load(new Uint8Array(wasm));
  const parser = new Parser();
  parser.setLanguage(language);
  const parseStart = profileEnabled ? performance.now() : 0;
  const tree = parser.parse(input.content);
  const parseMs = profileEnabled ? performance.now() - parseStart : 0;
  const root = tree.rootNode;
  const hasErrors = root.hasError;
  const extractStart = profileEnabled ? performance.now() : 0;
  const query = getCachedQuery(language, '(_) @node');
  const captures = query.captures(root);
  const imports = new Set();
  const nativeDeclarations = new Set();
  const symbols = [];

  for (const capture of captures) {
    const node = capture.node;
    const text = node.text;
    if (node.type === 'import_declaration') {
      const moduleName = text
        .replace(/^import\s+/, '')
        .replace(/["';]/g, '')
        .trim();
      if (moduleName) {
        imports.add(moduleName);
      }
    }
    if (
      node.type === 'class_declaration' ||
      node.type === 'attribute' ||
      node.type === 'preproc_function_def'
    ) {
      const match =
        text.match(/(?:class|interface)\s+([A-Za-z_$][\w$]*)/) ??
        text.match(/@objc\(([^)]+)\)/) ??
        text.match(/RCT_(?:EXTERN_)?MODULE\(([^,)]+)/);
      if (match?.[1]) {
        nativeDeclarations.add(match[1]);
        symbols.push({
          name: match[1],
          kind: 'native_module',
          line: node.startPosition.row + 1,
        });
      }
    }
  }

  for (const pattern of [
    /@objc\(([^)]+)\)/g,
    /class\s+([A-Za-z_$][\w$]*)/g,
    /RCT_(?:EXTERN_)?MODULE\(([^,)]+)/g,
  ]) {
    for (const match of input.content.matchAll(pattern)) {
      if (match[1]) {
        nativeDeclarations.add(match[1]);
        symbols.push({ name: match[1], kind: 'native_module', line: 1 });
      }
    }
  }

  query.delete();
  tree.delete();
  const extractMs = profileEnabled ? performance.now() - extractStart : 0;
  fs.writeSync(
    process.stdout.fd,
    JSON.stringify({
      language: 'swift',
      imports: [...imports],
      symbols,
      nativeDeclarations: [...nativeDeclarations],
      nativeUsage: [],
      hasErrors,
      ...(profileEnabled
        ? {
            profile: {
              parse: parseMs,
              extract: extractMs,
              parseCount: 1,
              extractCount: 1,
            },
          }
        : {}),
    })
  );
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
