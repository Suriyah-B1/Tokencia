import fs from 'node:fs';
import path from 'node:path';
import { watch } from 'chokidar';
import xxhash from 'xxhash-wasm';

import { DependencyParser, languageForPath } from './parser';
import {
  DependencyStore,
  profileComplexity,
  profileStage,
  profileStageAsync,
} from './sqlite-store';
import {
  DependencyIndexApi,
  DependencyIndexOptions,
  DependencyRecord,
  FileRecord,
  ImpactAnalysis,
  SyncFileOptions,
  SymbolSearchResult,
} from './types';

export type {
  EdgeType,
  FileAnalysis,
  DependencyIndexOptions,
  DependencyRecord,
  FileRecord,
  ImpactAnalysis,
  DependencyIndexApi,
  SupportedLanguage,
  SymbolRecord,
  SymbolSearchResult,
  SyncFileOptions,
} from './types';

const IGNORED_DIRECTORIES = [
  '.git',
  '.expo',
  '.workspace-cache',
  'coverage',
  'logs',
  'node_modules',
  'workspaces',
];

const SUPPORTED_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.ts',
  '.tsx',
  '.swift',
  '.kt',
  '.kts',
  '.m',
  '.mm',
  '.h',
]);

export class DependencyIndex implements DependencyIndexApi {
  private readonly root: string;
  private readonly ignored: string[];
  private readonly store: DependencyStore;
  private readonly parser: DependencyParser;
  private readonly hashApi: Awaited<ReturnType<typeof xxhash>>;
  private readonly tsconfigPaths: TsconfigPaths;
  private watcher?: ReturnType<typeof watch>;
  private watchError?: Error;

  private constructor({
    root,
    ignored,
    store,
    parser,
    hashApi,
    tsconfigPaths,
  }: {
    root: string;
    ignored: string[];
    store: DependencyStore;
    parser: DependencyParser;
    hashApi: Awaited<ReturnType<typeof xxhash>>;
    tsconfigPaths: TsconfigPaths;
  }) {
    this.root = root;
    this.ignored = ignored;
    this.store = store;
    this.parser = parser;
    this.hashApi = hashApi;
    this.tsconfigPaths = tsconfigPaths;
  }

  static async create(options: DependencyIndexOptions): Promise<DependencyIndex> {
    const root = path.resolve(options.root);
    const dbPath = options.dbPath ?? path.join(root, '.dependency-index.sqlite');
    const [parser, hashApi] = await Promise.all([
      DependencyParser.create(),
      profileStageAsync('hashInit', async () => xxhash()),
    ]);
    return new DependencyIndex({
      root,
      ignored: [...IGNORED_DIRECTORIES, ...(options.ignored ?? [])],
      store: new DependencyStore(dbPath),
      parser,
      hashApi,
      tsconfigPaths: readTsconfigPaths(root),
    });
  }

  async indexProject(): Promise<void> {
    const files = scanSupportedFiles(this.root, this.ignored);
    let beginSucceeded = false;
    let commitReached = false;
    try {
      this.store.beginTransaction();
      beginSucceeded = true;
      for (const filePath of files) {
        await this.syncFileInternal(filePath, { recomputeCrossLanguage: false }, false);
      }
      this.recomputeCrossLanguageEdges(false);
      this.store.commitTransaction();
      commitReached = true;
    } catch (error) {
      if (beginSucceeded && !commitReached) {
        try {
          this.store.rollbackTransaction();
        } catch (rollbackError) {
          if (error instanceof Error) {
            Object.defineProperty(error, 'rollbackError', {
              value: rollbackError,
              configurable: true,
            });
          }
        }
      }
      throw error;
    }
  }

  async syncFile(
    filePath: string,
    { recomputeCrossLanguage = true }: SyncFileOptions = {}
  ): Promise<boolean> {
    return this.syncFileInternal(filePath, { recomputeCrossLanguage }, true);
  }

  private async syncFileInternal(
    filePath: string,
    { recomputeCrossLanguage = true }: SyncFileOptions,
    manageTransaction: boolean
  ): Promise<boolean> {
    const normalized = normalizeProjectPath(this.root, filePath);
    const absolutePath = path.join(this.root, normalized);
    if (!languageForPath(normalized) || !fs.existsSync(absolutePath)) {
      return false;
    }
    const content = profileStage('fsRead', () => fs.readFileSync(absolutePath, 'utf8'));
    const hash = profileStage('hashCompute', () => this.hashApi.h64ToString(content));
    const existing = profileStage('existingHashRead', () => this.store.getFile(normalized));
    if (existing?.hash === hash) {
      return false;
    }

    const analysis = await this.parser.parseFile(normalized, content);
    const resolvedImports = await profileStageAsync('resolve', async () =>
      analysis.imports
        .map((specifier) => this.resolveSpecifier(normalized, specifier))
        .filter((target): target is string => typeof target === 'string')
    );

    const writeFile = () => {
      this.store.upsertFile({
        path: normalized,
        language: analysis.language,
        hash,
        symbols: analysis.symbols,
        nativeDeclarations: analysis.nativeDeclarations,
        nativeUsage: analysis.nativeUsage,
        updatedAt: new Date().toISOString(),
      });
      this.store.replaceEdgesForFile(normalized);
      this.store.replaceSymbols(normalized, analysis.symbols);
      for (const target of resolvedImports) {
        this.store.insertEdge(normalized, target, 'imports');
        this.store.insertEdge(target, normalized, 'importedBy');
      }
    };
    if (manageTransaction) {
      this.store.transaction(writeFile);
    } else {
      writeFile();
    }

    if (recomputeCrossLanguage) {
      this.recomputeCrossLanguageEdges(manageTransaction);
    }
    return true;
  }

  async removeFile(filePath: string): Promise<void> {
    const normalized = normalizeProjectPath(this.root, filePath);
    this.store.deleteFile(normalized);
    this.recomputeCrossLanguageEdges();
  }

  getDependencies(filePath: string): DependencyRecord[] {
    return this.store.getDependencies(normalizeProjectPath(this.root, filePath));
  }

  getDependents(filePath: string): DependencyRecord[] {
    return this.store.getDependents(normalizeProjectPath(this.root, filePath));
  }

  impactAnalysis(filePath: string): ImpactAnalysis {
    const root = normalizeProjectPath(this.root, filePath);
    const dependencies = this.store.getDependencies(root);
    const dependents = this.store.getDependents(root);
    const transitiveDependencies = collectClosure(dependencies, (entry) =>
      this.store.getDependencies(entry.path)
    );
    const transitiveDependents = collectClosure(dependents, (entry) =>
      this.store.getDependents(entry.path)
    );
    const affectedFiles = new Set<string>([root]);
    for (const entry of [...transitiveDependencies, ...transitiveDependents]) {
      affectedFiles.add(entry.path);
    }
    return {
      root,
      dependencies,
      dependents,
      transitiveDependencies,
      transitiveDependents,
      affectedFiles: [...affectedFiles].sort(),
    };
  }

  searchSymbols(query: string): SymbolSearchResult[] {
    return this.store.searchSymbols(query);
  }

  getFile(filePath: string): FileRecord | undefined {
    return this.store.getFile(normalizeProjectPath(this.root, filePath));
  }

  async watch(): Promise<ReturnType<typeof watch>> {
    await this.indexProject();
    this.watcher = watch(this.root, {
      ignoreInitial: true,
      ignored: (filePath) => this.isIgnored(filePath),
      persistent: true,
    });
    this.watcher.on('add', (filePath) => {
      void this.syncFile(filePath).catch((error) => this.captureWatchError(error));
    });
    this.watcher.on('change', (filePath) => {
      void this.syncFile(filePath).catch((error) => this.captureWatchError(error));
    });
    this.watcher.on('unlink', (filePath) => {
      void this.removeFile(filePath).catch((error) => this.captureWatchError(error));
    });
    this.watcher.on('error', (error) => this.captureWatchError(error));
    await new Promise<void>((resolve) => {
      this.watcher?.once('ready', resolve);
    });
    return this.watcher;
  }

  getWatchError(): Error | undefined {
    return this.watchError;
  }

  async close(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = undefined;
    }
    this.store.close();
  }

  private captureWatchError(error: unknown) {
    this.watchError =
      error instanceof Error
        ? error
        : new Error(`Dependency index watcher failed: ${String(error)}`);
  }

  private recomputeCrossLanguageEdges(manageTransaction = true) {
    const recompute = () =>
      profileStage('crossLanguageRecompute', () => {
        this.store.clearCrossLanguageEdges();
        const files = this.store.listFiles();
        profileComplexity('crossLanguageFiles', files.length);
        const declarations = new Map<string, FileRecord[]>();
        for (const file of files) {
          profileComplexity('crossLanguageFileLoops', 1);
          for (const moduleName of file.nativeDeclarations) {
            const matches = declarations.get(moduleName) ?? [];
            matches.push(file);
            declarations.set(moduleName, matches);
          }
        }

        for (const file of files) {
          if (
            file.language !== 'javascript' &&
            file.language !== 'typescript' &&
            file.language !== 'tsx'
          ) {
            continue;
          }
          for (const moduleName of file.nativeUsage) {
            profileComplexity('nativeUsageIterations', 1);
            for (const nativeFile of declarations.get(moduleName) ?? []) {
              profileComplexity('nativeFileMatches', 1);
              this.store.insertEdge(file.path, nativeFile.path, 'native_bridge');
              this.store.insertEdge(nativeFile.path, file.path, 'native_bridge');
            }
          }
        }

        const swiftFiles = files.filter((file) => file.language === 'swift');
        const objcFiles = files.filter((file) => file.language === 'objc');
        for (const swiftFile of swiftFiles) {
          const swiftDirectory = path.posix.dirname(swiftFile.path);
          for (const objcFile of objcFiles) {
            profileComplexity('swiftObjcComparisons', 1);
            const objcDirectory = path.posix.dirname(objcFile.path);
            const sharedDeclaration = swiftFile.nativeDeclarations.some((moduleName) =>
              objcFile.nativeDeclarations.includes(moduleName)
            );
            if (
              swiftDirectory === objcDirectory &&
              (sharedDeclaration || objcFile.path.endsWith('-Bridging-Header.h'))
            ) {
              this.store.insertEdge(swiftFile.path, objcFile.path, 'objc_bridge');
              this.store.insertEdge(objcFile.path, swiftFile.path, 'objc_bridge');
            }
          }
        }
      });
    if (manageTransaction) {
      this.store.transaction(recompute);
    } else {
      recompute();
    }
  }

  private resolveSpecifier(fromPath: string, specifier: string): string | undefined {
    const fromDirectory = path.posix.dirname(fromPath);
    if (specifier.startsWith('.')) {
      return this.resolveFileCandidate(path.resolve(this.root, fromDirectory, specifier));
    }

    const aliasTarget = resolveAlias(specifier, this.tsconfigPaths);
    if (aliasTarget) {
      const resolved = this.resolveFileCandidate(path.resolve(this.root, aliasTarget));
      if (resolved) {
        return resolved;
      }
    }

    const baseUrlTarget = this.tsconfigPaths.baseUrl
      ? path.resolve(this.root, this.tsconfigPaths.baseUrl, specifier)
      : undefined;
    if (baseUrlTarget) {
      const resolved = this.resolveFileCandidate(baseUrlTarget);
      if (resolved) {
        return resolved;
      }
    }

    return this.resolveNodeModule(specifier);
  }

  private resolveNodeModule(specifier: string): string | undefined {
    const packageDirectory = path.join(this.root, 'node_modules', specifier);
    const packageJsonPath = path.join(packageDirectory, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      return undefined;
    }
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
      main?: string;
      types?: string;
      typings?: string;
      exports?: string | { '.': string | { import?: string; require?: string } };
    };
    const exportEntry =
      typeof packageJson.exports === 'string' ? packageJson.exports : packageJson.exports?.['.'];
    const entry =
      typeof exportEntry === 'string' ? exportEntry : (exportEntry?.import ?? exportEntry?.require);
    const candidate =
      entry ?? packageJson.types ?? packageJson.typings ?? packageJson.main ?? 'index.js';
    return this.resolveFileCandidate(path.join(packageDirectory, candidate));
  }

  private resolveFileCandidate(candidate: string): string | undefined {
    const candidates = [candidate];
    const extension = path.extname(candidate);
    if (!extension) {
      candidates.push(...[...SUPPORTED_EXTENSIONS].map((supported) => `${candidate}${supported}`));
      candidates.push(
        ...[...SUPPORTED_EXTENSIONS].map((supported) => path.join(candidate, `index${supported}`))
      );
    }
    for (const item of candidates) {
      if (fs.existsSync(item) && fs.statSync(item).isFile()) {
        return normalizeProjectPath(this.root, item);
      }
    }
    return undefined;
  }

  private isIgnored(filePath: string): boolean {
    const normalized = path.relative(this.root, filePath).replace(/\\/g, '/');
    if (!normalized) {
      return false;
    }
    if (normalized.split('/').some((segment) => this.ignored.includes(segment))) {
      return true;
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      return false;
    }
    return !SUPPORTED_EXTENSIONS.has(path.extname(normalized).toLowerCase());
  }
}

interface TsconfigPaths {
  baseUrl?: string;
  paths: Record<string, string[]>;
}

function readTsconfigPaths(root: string): TsconfigPaths {
  const tsconfigPath = path.join(root, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) {
    return { paths: {} };
  }
  const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8')) as {
    compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
  };
  return {
    baseUrl: tsconfig.compilerOptions?.baseUrl,
    paths: tsconfig.compilerOptions?.paths ?? {},
  };
}

function resolveAlias(specifier: string, tsconfigPaths: TsconfigPaths): string | undefined {
  for (const [alias, targets] of Object.entries(tsconfigPaths.paths)) {
    const wildcard = alias.endsWith('*');
    const prefix = wildcard ? alias.slice(0, -1) : alias;
    if (!specifier.startsWith(prefix)) {
      continue;
    }
    const suffix = wildcard ? specifier.slice(prefix.length) : '';
    for (const target of targets) {
      const resolved = target.replace('*', suffix);
      if (resolved) {
        return resolved;
      }
    }
  }
  return undefined;
}

function collectClosure(
  direct: DependencyRecord[],
  next: (entry: DependencyRecord) => DependencyRecord[]
): DependencyRecord[] {
  const queue = [...direct];
  const seen = new Set<string>();
  const result: DependencyRecord[] = [];
  while (queue.length > 0) {
    const entry = queue.shift();
    if (!entry || seen.has(entry.path)) {
      continue;
    }
    seen.add(entry.path);
    result.push(entry);
    queue.push(...next(entry));
  }
  return result;
}

function scanSupportedFiles(root: string, ignored: string[]): string[] {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replace(/\\/g, '/');
      if (relative.split('/').some((segment) => ignored.includes(segment))) {
        continue;
      }
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (
        entry.isFile() &&
        SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        files.push(relative);
      }
    }
  };
  visit(root);
  return files.sort();
}

function normalizeProjectPath(root: string, filePath: string): string {
  const absolute = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(root, filePath);
  return path.relative(root, absolute).replace(/\\/g, '/');
}

export async function createDependencyIndex(
  options: DependencyIndexOptions
): Promise<DependencyIndexApi> {
  return DependencyIndex.create(options);
}
