export type Framework = 'expo' | 'react-native';
export type Platform = 'ios' | 'android' | 'universal';
export type DocType = 'guide' | 'api' | 'tutorial' | 'reference';

export interface DocSnippet {
  id: string;
  title: string;
  content: string;
  sourceUrl: string;
  framework: Framework;
  platform: Platform;
  docType: DocType;
  version: string; // e.g., 'sdk-50', 'latest'
  breadcrumbs: string[]; // e.g., ['Router', 'Basics', 'Navigation']
  tags: string[];
  tokenCount: number; // Pre-calculated during ingestion
}

export interface SearchResult {
  snippet: DocSnippet;
  score: number;
}

export interface SearchOptions {
  limit?: number;
  platform?: Platform;
  framework?: Framework;
  version?: string;
}

export interface KnowledgeRetrievalApi {
  loadDocuments(docs: DocSnippet[]): void;
  search(query: string, options?: SearchOptions): SearchResult[];
}