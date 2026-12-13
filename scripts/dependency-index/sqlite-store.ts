// @ts-ignore
import Database = require('better-sqlite3');
import { performance } from 'node:perf_hooks';

import {
  DependencyRecord,
  EdgeType,
  FileRecord,
  SymbolRecord,
  SymbolSearchResult,
  SupportedLanguage,
} from './types';

type ProfileStage =
  | 'parse'
  | 'extract'
  | 'resolve'
  | 'edgeInsert'
  | 'ftsInsert'
  | 'fsRead'
  | 'hashCompute'
  | 'hashInit'
  | 'existingHashRead'
  | 'crossLanguageRecompute'
  | 'queryCompile'
  | 'parserInit'
  | 'languageInit'
  | 'queryMatches'
  | 'queryCaptures';
const profileEnabled = process.env.DEPENDENCY_INDEX_PROFILE === '1';
const profileTotals: Record<ProfileStage, number> = {
  parse: 0,
  extract: 0,
  resolve: 0,
  edgeInsert: 0,
  ftsInsert: 0,
  fsRead: 0,
  hashCompute: 0,
  hashInit: 0,
  existingHashRead: 0,
  crossLanguageRecompute: 0,
  queryCompile: 0,
  parserInit: 0,
  languageInit: 0,
  queryMatches: 0,
  queryCaptures: 0,
};
let profileTransactionCount = 0;
const profileCounts: Partial<Record<ProfileStage, number>> = {};
const profilePatternTotals: Record<string, number> = {};
const profilePatternCounts: Record<string, number> = {};
const profileComplexityTotals: Record<string, number> = {};

export function profileStage<T>(stage: ProfileStage, operation: () => T): T {
  if (!profileEnabled) {
    return operation();
  }
  const start = performance.now();
  try {
    return operation();
  } finally {
    profileTotals[stage] += performance.now() - start;
    profileCounts[stage] = (profileCounts[stage] ?? 0) + 1;
  }
}

export async function profileStageAsync<T>(
  stage: ProfileStage,
  operation: () => Promise<T>
): Promise<T> {
  if (!profileEnabled) {
    return operation();
  }
  const start = performance.now();
  try {
    return await operation();
  } finally {
    profileTotals[stage] += performance.now() - start;
    profileCounts[stage] = (profileCounts[stage] ?? 0) + 1;
  }
}

export function profileTransaction() {
  if (profileEnabled) {
    profileTransactionCount += 1;
  }
}

export function profileMerge(profile: {
  parse: number;
  extract: number;
  parseCount?: number;
  extractCount?: number;
}) {
  if (profileEnabled) {
    profileTotals.parse += profile.parse;
    profileTotals.extract += profile.extract;
    profileCounts.parse = (profileCounts.parse ?? 0) + (profile.parseCount ?? 1);
    profileCounts.extract = (profileCounts.extract ?? 0) + (profile.extractCount ?? 1);
  }
}

export function profilePattern(
  stage: 'queryCompile' | 'queryMatches' | 'queryCaptures',
  pattern: string,
  duration: number
) {
  if (!profileEnabled) {
    return;
  }
  const key = `${stage}:${pattern}`;
  profilePatternTotals[key] = (profilePatternTotals[key] ?? 0) + duration;
  profilePatternCounts[key] = (profilePatternCounts[key] ?? 0) + 1;
  profileTotals[stage] += duration;
  profileCounts[stage] = (profileCounts[stage] ?? 0) + 1;
}

export function profileComplexity(name: string, count: number) {
  if (profileEnabled) {
    profileComplexityTotals[name] = (profileComplexityTotals[name] ?? 0) + count;
  }
}

export function profileSnapshot() {
  return {
    totals: { ...profileTotals },
    counts: { ...profileCounts },
    patternTotals: { ...profilePatternTotals },
    patternCounts: { ...profilePatternCounts },
    complexity: { ...profileComplexityTotals },
    transactionCount: profileTransactionCount,
  };
}

export function resetProfile() {
  for (const stage of Object.keys(profileTotals) as ProfileStage[]) {
    profileTotals[stage] = 0;
  }
  profileTransactionCount = 0;
  for (const key of Object.keys(profileCounts) as ProfileStage[]) {
    delete profileCounts[key];
  }
  for (const key of Object.keys(profilePatternTotals)) {
    delete profilePatternTotals[key];
    delete profilePatternCounts[key];
  }
  for (const key of Object.keys(profileComplexityTotals)) {
    delete profileComplexityTotals[key];
  }
}

export class DependencyStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.initialize();
  }

  private initialize() {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY,
        language TEXT NOT NULL,
        hash TEXT NOT NULL,
        symbols TEXT NOT NULL,
        native_declarations TEXT NOT NULL,
        native_usage TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edges (
        from_path TEXT NOT NULL,
        to_path TEXT NOT NULL,
        type TEXT NOT NULL,
        PRIMARY KEY (from_path, to_path, type)
      );
      CREATE INDEX IF NOT EXISTS edges_to_idx ON edges(to_path);
      CREATE INDEX IF NOT EXISTS edges_from_idx ON edges(from_path);
      CREATE VIRTUAL TABLE IF NOT EXISTS symbol_index USING fts5(
        path UNINDEXED,
        symbol,
        kind UNINDEXED
      );
    `);
  }

  transaction<T>(callback: () => T): T {
    profileTransaction();
    return this.db.transaction(callback)();
  }

  beginTransaction() {
    profileTransaction();
    this.db.exec('BEGIN');
  }

  commitTransaction() {
    this.db.exec('COMMIT');
  }

  rollbackTransaction() {
    this.db.exec('ROLLBACK');
  }

  upsertFile(file: FileRecord) {
    this.db
      .prepare(
        `
        INSERT INTO files (
          path,
          language,
          hash,
          symbols,
          native_declarations,
          native_usage,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          language = excluded.language,
          hash = excluded.hash,
          symbols = excluded.symbols,
          native_declarations = excluded.native_declarations,
          native_usage = excluded.native_usage,
          updated_at = excluded.updated_at
      `
      )
      .run(
        file.path,
        file.language,
        file.hash,
        JSON.stringify(file.symbols),
        JSON.stringify(file.nativeDeclarations),
        JSON.stringify(file.nativeUsage),
        file.updatedAt
      );
  }

  replaceEdgesForFile(filePath: string) {
    this.db
      .prepare(
        `
        DELETE FROM edges
        WHERE (from_path = ? AND type IN ('imports', 'native_bridge', 'objc_bridge'))
           OR (to_path = ? AND type IN ('importedBy', 'native_bridge', 'objc_bridge'))
      `
      )
      .run(filePath, filePath);
  }

  insertEdge(from: string, to: string, type: EdgeType) {
    profileStage('edgeInsert', () =>
      this.db
        .prepare('INSERT OR IGNORE INTO edges(from_path, to_path, type) VALUES (?, ?, ?)')
        .run(from, to, type)
    );
  }

  clearCrossLanguageEdges() {
    this.db.prepare("DELETE FROM edges WHERE type IN ('native_bridge', 'objc_bridge')").run();
  }

  replaceSymbols(filePath: string, symbols: SymbolRecord[]) {
    profileStage('ftsInsert', () => {
      this.db.prepare('DELETE FROM symbol_index WHERE path = ?').run(filePath);
      const insert = this.db.prepare(
        'INSERT INTO symbol_index(path, symbol, kind) VALUES (?, ?, ?)'
      );
      for (const symbol of symbols) {
        insert.run(filePath, symbol.name, symbol.kind);
      }
    });
  }

  deleteFile(filePath: string) {
    this.db.prepare('DELETE FROM files WHERE path = ?').run(filePath);
    this.db.prepare('DELETE FROM symbol_index WHERE path = ?').run(filePath);
    this.db.prepare('DELETE FROM edges WHERE from_path = ? OR to_path = ?').run(filePath, filePath);
  }

  getFile(filePath: string): FileRecord | undefined {
    const row = this.db
      .prepare(
        `
        SELECT path, language, hash, symbols, native_declarations, native_usage, updated_at
        FROM files
        WHERE path = ?
      `
      )
      .get(filePath) as FileRow | undefined;
    return row ? deserializeFile(row) : undefined;
  }

  listFiles(): FileRecord[] {
    const rows = this.db
      .prepare(
        `
        SELECT path, language, hash, symbols, native_declarations, native_usage, updated_at
        FROM files
        ORDER BY path
      `
      )
      .all() as FileRow[];
    return rows.map(deserializeFile);
  }

  getDependencies(filePath: string): DependencyRecord[] {
    return this.db
      .prepare(
        `
        SELECT to_path AS path, type
        FROM edges
        WHERE from_path = ?
          AND type IN ('imports', 'native_bridge', 'objc_bridge')
        ORDER BY to_path
      `
      )
      .all(filePath) as DependencyRecord[];
  }

  getDependents(filePath: string): DependencyRecord[] {
    return this.db
      .prepare(
        `
        SELECT to_path AS path, type
        FROM edges
        WHERE from_path = ?
          AND type IN ('importedBy', 'native_bridge', 'objc_bridge')
        ORDER BY to_path
      `
      )
      .all(filePath) as DependencyRecord[];
  }

  searchSymbols(query: string): SymbolSearchResult[] {
    const match = `"${query.replace(/"/g, '""')}"`;
    return this.db
      .prepare(
        `
        SELECT path, symbol, kind
        FROM symbol_index
        WHERE symbol_index MATCH ?
        ORDER BY rank
      `
      )
      .all(match) as SymbolSearchResult[];
  }

  close() {
    this.db.close();
  }
}

interface FileRow {
  path: string;
  language: SupportedLanguage;
  hash: string;
  symbols: string;
  native_declarations: string;
  native_usage: string;
  updated_at: string;
}

function deserializeFile(row: FileRow): FileRecord {
  return {
    path: row.path,
    language: row.language,
    hash: row.hash,
    symbols: JSON.parse(row.symbols) as SymbolRecord[],
    nativeDeclarations: JSON.parse(row.native_declarations) as string[],
    nativeUsage: JSON.parse(row.native_usage) as string[],
    updatedAt: row.updated_at,
  };
}
