export type SupportedLanguage = 'javascript' | 'typescript' | 'tsx' | 'swift' | 'kotlin' | 'objc';

export type EdgeType = 'imports' | 'importedBy' | 'native_bridge' | 'objc_bridge';

export interface SymbolRecord {
  name: string;
  kind: 'component' | 'export' | 'route' | 'screen' | 'native_module' | 'native_api';
  line: number;
}

export interface FileRecord {
  path: string;
  language: SupportedLanguage;
  hash: string;
  symbols: SymbolRecord[];
  nativeDeclarations: string[];
  nativeUsage: string[];
  updatedAt: string;
}

export interface FileAnalysis {
  language: SupportedLanguage;
  imports: string[];
  symbols: SymbolRecord[];
  nativeDeclarations: string[];
  nativeUsage: string[];
  hasErrors: boolean;
}

export interface DependencyRecord {
  path: string;
  type: EdgeType;
}

export interface ImpactAnalysis {
  root: string;
  dependencies: DependencyRecord[];
  dependents: DependencyRecord[];
  transitiveDependencies: DependencyRecord[];
  transitiveDependents: DependencyRecord[];
  affectedFiles: string[];
}

export interface SymbolSearchResult {
  path: string;
  symbol: string;
  kind: string;
}

export interface DependencyIndexOptions {
  root: string;
  dbPath?: string;
  ignored?: string[];
}

export interface SyncFileOptions {
  recomputeCrossLanguage?: boolean;
}

export interface DependencyIndexApi {
  indexProject(): Promise<void>;
  syncFile(filePath: string, options?: SyncFileOptions): Promise<boolean>;
  removeFile(filePath: string): Promise<void>;
  getDependencies(filePath: string): DependencyRecord[];
  getDependents(filePath: string): DependencyRecord[];
  impactAnalysis(filePath: string): ImpactAnalysis;
  searchSymbols(query: string): SymbolSearchResult[];
  getFile(filePath: string): FileRecord | undefined;
  watch(): Promise<FSWatcher>;
  getWatchError(): Error | undefined;
  close(): Promise<void>;
}
import type { FSWatcher } from 'chokidar';

