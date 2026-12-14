import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { Language, Node, Parser, Query, QueryCapture, QueryMatch } from 'web-tree-sitter';
import { profileStageAsync, profileMerge, profilePattern, profileStage } from './sqlite-store';

import { ALL_NODES_QUERY, JAVASCRIPT_QUERIES } from './queries';
import { FileAnalysis, SupportedLanguage, SymbolRecord } from './types';

const queryCache = new WeakMap<any, Map<string, any>>();

function getCachedQuery(language: any, querySource: string): any {
  let langCache = queryCache.get(language);
  if (!langCache) {
    langCache = new Map<string, any>();
    queryCache.set(language, langCache);
  }
  
  if (!langCache.has(querySource)) {
    langCache.set(querySource, new Query(language, querySource));
  }
  return langCache.get(querySource);
}

const LANGUAGE_FILES: Record<SupportedLanguage, string> = {
  javascript: 'tree-sitter-wasms/out/tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-wasms/out/tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-wasms/out/tree-sitter-tsx.wasm',
  swift: 'tree-sitter-wasms/out/tree-sitter-swift.wasm',
  kotlin: 'tree-sitter-wasms/out/tree-sitter-kotlin.wasm',
  objc: 'tree-sitter-wasms/out/tree-sitter-objc.wasm',
};

export class DependencyParser {
  private readonly parsers = new Map<SupportedLanguage, Parser>();
  private readonly languages = new Map<SupportedLanguage, Language>();

  static async create(): Promise<DependencyParser> {
    await profileStageAsync('parserInit', async () => Parser.init());
    return new DependencyParser();
  }

  async parseFile(filePath: string, content: string): Promise<FileAnalysis> {
    const languageName = languageForPath(filePath);
    if (!languageName) {
      throw new Error(`Unsupported dependency-index file: ${filePath}`);
    }
    if (languageName === 'swift') {
      return parseSwiftFile(filePath, content);
    }
    const parser = await this.getParser(languageName);
    const tree = await profileStageAsync('parse', async () => parser.parse(content));
    if (!tree) {
      throw new Error(`Unable to parse ${filePath}`);
    }

    function parseSwiftFile(filePath: string, content: string): FileAnalysis {
      const workerPath = path.join(__dirname, 'swift-worker.js');
      const result = spawnSync(process.execPath, [workerPath], {
        input: JSON.stringify({ filePath, content }),
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
      });
      if (result.stdout.trim()) {
        const parsed = JSON.parse(result.stdout) as FileAnalysis & {
          profile?: { parse: number; extract: number };
        };
        if (parsed.profile) {
          profileMerge(parsed.profile);
          delete parsed.profile;
        }
        return parsed;
      }
      throw new Error(
        `Swift Tree-sitter worker failed (${result.status ?? 'unknown'}): ${result.stderr || result.error}`
      );
    }
    const root = tree.rootNode;
    try {
      const language = await this.getLanguage(languageName);
      return await profileStageAsync('extract', async () => {
        if (
          languageName === 'javascript' ||
          languageName === 'typescript' ||
          languageName === 'tsx'
        ) {
          return extractJavaScript(root, language, languageName, filePath);
        }
        return extractNative(root, language, languageName, filePath);
      });
    } finally {
      tree.delete();
    }
  }

  private async getParser(languageName: SupportedLanguage): Promise<Parser> {
    const cached = this.parsers.get(languageName);
    if (cached) {
      return cached;
    }
    const language = await this.getLanguage(languageName);
    const parser = new Parser();
    parser.setLanguage(language);
    this.parsers.set(languageName, parser);
    return parser;
  }

  private async getLanguage(languageName: SupportedLanguage): Promise<Language> {
    const cached = this.languages.get(languageName);
    if (cached) {
      return cached;
    }
    const wasmPath = require.resolve(LANGUAGE_FILES[languageName]);
    const language = await profileStageAsync('languageInit', async () =>
      Language.load(new Uint8Array(fs.readFileSync(wasmPath)))
    );
    this.languages.set(languageName, language);
    return language;
  }
}

export function languageForPath(filePath: string): SupportedLanguage | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return 'tsx';
  }
  if (lower.endsWith('.ts')) {
    return 'typescript';
  }
  if (lower.endsWith('.jsx') || lower.endsWith('.js') || lower.endsWith('.mjs')) {
    return 'javascript';
  }
  if (lower.endsWith('.swift')) {
    return 'swift';
  }
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) {
    return 'kotlin';
  }
  if (lower.endsWith('.m') || lower.endsWith('.mm') || lower.endsWith('.h')) {
    return 'objc';
  }
  return undefined;
}

function extractJavaScript(
  root: Node,
  language: Language,
  languageName: SupportedLanguage,
  filePath: string
): FileAnalysis {
  const imports = new Set<string>();
  const nativeDeclarations = new Set<string>();
  const nativeUsage = new Set<string>();
  const symbols: SymbolRecord[] = [];

  collectStringCaptures(root, language, languageName, JAVASCRIPT_QUERIES.import, 'source', imports);
  collectStringCaptures(
    root,
    language,
    languageName,
    JAVASCRIPT_QUERIES.exportSource,
    'source',
    imports
  );
  collectStringCaptures(
    root,
    language,
    languageName,
    JAVASCRIPT_QUERIES.dynamicImport,
    'source',
    imports
  );

  for (const match of queryMatches(root, language, languageName, JAVASCRIPT_QUERIES.require)) {
    const captures = captureMap(match);
    if (captures.function?.text === 'require') {
      addString(captures.source?.text, imports);
    }
  }

  collectSymbolMatches(
    root,
    language,
    languageName,
    [
      JAVASCRIPT_QUERIES.functionComponent,
      JAVASCRIPT_QUERIES.arrowComponent,
      languageName === 'tsx' || languageName === 'typescript'
        ? JAVASCRIPT_QUERIES.classComponentTs
        : JAVASCRIPT_QUERIES.classComponent,
    ],
    'component',
    symbols
  );
  collectSymbolMatches(
    root,
    language,
    languageName,
    [
      JAVASCRIPT_QUERIES.exportFunction,
      JAVASCRIPT_QUERIES.exportVariable,
      languageName === 'tsx' || languageName === 'typescript'
        ? JAVASCRIPT_QUERIES.exportClassTs
        : JAVASCRIPT_QUERIES.exportClass,
    ],
    'export',
    symbols
  );

  for (const match of queryMatches(root, language, languageName, JAVASCRIPT_QUERIES.nativeMember)) {
    const captures = captureMap(match);
    const objectName = captures.object?.text;
    const propertyName = captures.property?.text;
    if (objectName === 'NativeModules' && propertyName) {
      nativeUsage.add(propertyName);
      symbols.push({
        name: propertyName,
        kind: 'native_api',
        line: captures.property?.startPosition.row + 1,
      });
    }
    if (objectName === 'Platform' && propertyName === 'OS') {
      symbols.push({
        name: 'Platform.OS',
        kind: 'native_api',
        line: captures.property?.startPosition.row + 1,
      });
    }
  }

  for (const match of queryMatches(root, language, languageName, JAVASCRIPT_QUERIES.nativeCall)) {
    const captures = captureMap(match);
    if (captures.function?.text === 'requireNativeModule') {
      addString(captures.module?.text, nativeUsage);
    }
  }

  for (const match of queryMatches(
    root,
    language,
    languageName,
    JAVASCRIPT_QUERIES.nativeMethodCall
  )) {
    const captures = captureMap(match);
    if (
      captures.object?.text === 'TurboModuleRegistry' &&
      captures.property?.text === 'getEnforcing'
    ) {
      addString(captures.module?.text, nativeUsage);
    }
  }

  for (const match of queryMatches(
    root,
    language,
    languageName,
    JAVASCRIPT_QUERIES.nativeEventEmitter
  )) {
    const captures = captureMap(match);
    const constructorNode = captures['constructor'];
    if (constructorNode?.text === 'NativeEventEmitter') {
      symbols.push({
        name: 'NativeEventEmitter',
        kind: 'native_api',
        line: constructorNode.startPosition.row + 1,
      });
    }
  }

  for (const match of queryMatches(root, language, languageName, JAVASCRIPT_QUERIES.screen)) {
    const captures = captureMap(match);
    if (captures.screen?.text === 'Screen') {
      symbols.push({
        name: 'Screen',
        kind: 'screen',
        line: captures.screen.startPosition.row + 1,
      });
    }
  }

  for (const match of queryMatches(root, language, languageName, JAVASCRIPT_QUERIES.navigation)) {
    const captures = captureMap(match);
    const name = captures.function?.text;
    if (
      name === 'createStackNavigator' ||
      name === 'createNativeStackNavigator' ||
      name === 'createDrawerNavigator' ||
      name === 'createBottomTabNavigator'
    ) {
      symbols.push({
        name,
        kind: 'screen',
        line: captures.function?.startPosition.row + 1,
      });
    }
  }

  const route = routeFromPath(filePath);
  if (route) {
    symbols.push({ name: route, kind: 'route', line: 1 });
  }

  return {
    language: languageName,
    imports: [...imports],
    symbols: dedupeSymbols(symbols),
    nativeDeclarations: [...nativeDeclarations],
    nativeUsage: [...nativeUsage],
    hasErrors: root.hasError,
  };
}

function extractNative(
  root: Node,
  language: Language,
  languageName: SupportedLanguage,
  filePath: string
): FileAnalysis {
  const imports = new Set<string>();
  const nativeDeclarations = new Set<string>();
  const symbols: SymbolRecord[] = [];
  const captures = queryCaptures(root, language, languageName, ALL_NODES_QUERY);

  for (const capture of captures) {
    const node = capture.node;
    const text = node.text;
    if (
      node.type === 'import_declaration' ||
      node.type === 'import_header' ||
      node.type === 'preproc_import'
    ) {
      const moduleName = text
        .replace(/^import\s+/, '')
        .replace(/^#import\s*/, '')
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
      const declarationMatches =
        text.match(/(?:class|interface)\s+([A-Za-z_$][\w$]*)/) ??
        text.match(/@objc\(([^)]+)\)/) ??
        text.match(/RCT_(?:EXTERN_)?MODULE\(([^,)]+)/);
      const declaration = declarationMatches?.[1];
      if (declaration) {
        nativeDeclarations.add(declaration);
        symbols.push({
          name: declaration,
          kind: 'native_module',
          line: node.startPosition.row + 1,
        });
      }
    }
  }

  const fallbackDeclarations = extractNativeDeclarationsFromText(root.text, languageName);
  for (const declaration of fallbackDeclarations) {
    nativeDeclarations.add(declaration);
    symbols.push({ name: declaration, kind: 'native_module', line: 1 });
  }

  const route = routeFromPath(filePath);
  if (route) {
    symbols.push({ name: route, kind: 'route', line: 1 });
  }

  return {
    language: languageName,
    imports: [...imports],
    symbols: dedupeSymbols(symbols),
    nativeDeclarations: [...nativeDeclarations],
    nativeUsage: [],
    hasErrors: root.hasError,
  };
}

function extractNativeDeclarationsFromText(
  text: string,
  languageName: SupportedLanguage
): string[] {
  const declarations = new Set<string>();
  const patterns =
    languageName === 'swift'
      ? [/@objc\(([^)]+)\)/g, /class\s+([A-Za-z_$][\w$]*)/g, /RCT_(?:EXTERN_)?MODULE\(([^,)]+)/g]
      : languageName === 'kotlin'
        ? [
            /@ReactModule\(name\s*=\s*["']([^"']+)["']/g,
            /class\s+([A-Za-z_$][\w$]*)/g,
            /ExpoModule\(["']([^"']+)["']/g,
          ]
        : [/RCT_(?:EXTERN_)?MODULE\(([^,)]+)/g, /@interface\s+([A-Za-z_$][\w$]*)/g];

  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[1]) {
        declarations.add(match[1]);
      }
    }
  }
  return [...declarations];
}

function collectStringCaptures(
  root: Node,
  language: Language,
  languageName: SupportedLanguage,
  querySource: string,
  captureName: string,
  output: Set<string>
) {
  for (const match of queryMatches(root, language, languageName, querySource)) {
    const capture = captureMap(match)[captureName];
    addString(capture?.text, output);
  }
}

function collectSymbolMatches(
  root: Node,
  language: Language,
  languageName: SupportedLanguage,
  querySources: readonly string[],
  kind: SymbolRecord['kind'],
  output: SymbolRecord[]
) {
  for (const querySource of querySources) {
    for (const match of queryMatches(root, language, languageName, querySource)) {
      const symbol = captureMap(match).symbol;
      if (symbol && /^[A-Z]/.test(symbol.text)) {
        output.push({
          name: symbol.text,
          kind,
          line: symbol.startPosition.row + 1,
        });
      }
    }
  }
}

function queryMatches(
  root: Node,
  language: Language,
  languageName: SupportedLanguage,
  querySource: string
): QueryMatch[] {
  let query: Query | undefined;
  try {
    const compileStart = performance.now();
    query = getCachedQuery(language, querySource);
    profilePattern('queryCompile', querySource, performance.now() - compileStart);
    const executeStart = performance.now();
    const matches = query!.matches(root);
    profilePattern('queryMatches', querySource, performance.now() - executeStart);
    return matches;
  } catch (error) {
    throw new Error(`Tree-sitter query failed for ${languageName}: ${querySource}`, {
      cause: error,
    });
  } 
}

function queryCaptures(
  root: Node,
  language: Language,
  languageName: SupportedLanguage,
  querySource: string
): QueryCapture[] {
  let query: Query | undefined;
  try {
    const compileStart = performance.now();
    query = getCachedQuery(language, querySource);
    profilePattern('queryCompile', querySource, performance.now() - compileStart);
    const executeStart = performance.now();
    const captures = query!.captures(root);
    profilePattern('queryCaptures', querySource, performance.now() - executeStart);
    return captures;
  } catch (error) {
    throw new Error(`Tree-sitter query failed for ${languageName}: ${querySource}`, {
      cause: error,
    });
  } finally {
    query?.delete();
  }
}

function captureMap(match: QueryMatch): Record<string, Node> {
  const captures: Record<string, Node> = {};
  for (const capture of match.captures) {
    captures[capture.name] = capture.node;
  }
  return captures;
}

function addString(value: string | undefined, output: Set<string>) {
  if (!value) {
    return;
  }
  const normalized = value.replace(/^['"`]|['"`]$/g, '').trim();
  if (normalized) {
    output.add(normalized);
  }
}

function dedupeSymbols(symbols: SymbolRecord[]): SymbolRecord[] {
  const seen = new Set<string>();
  return symbols.filter((symbol) => {
    const key = `${symbol.kind}:${symbol.name}:${symbol.line}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function routeFromPath(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/g, '/');
  if (!normalized.startsWith('app/')) {
    return undefined;
  }
  let route = normalized
    .slice(4)
    .replace(/\.(?:tsx?|jsx?|mjs)$/, '')
    .replace(/(^|\/)index$/, '');
  route = route
    .split('/')
    .filter((segment) => !segment.startsWith('(') || !segment.endsWith(')'))
    .join('/');
  route = route.replace(/\[([^\]]+)\]/g, ':$1');
  return route ? `/${route}` : '/';
}
