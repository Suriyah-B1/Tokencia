import MiniSearch from 'minisearch';
import type { 
  DocSnippet, 
  KnowledgeRetrievalApi, 
  SearchOptions, 
  SearchResult 
} from './types';

// Dynamic fallback that matches the interface perfectly
const createFallbackDoc = (): DocSnippet => ({
  id: 'fallback',
  title: 'Standard Expo/React Native Patterns',
  content: 'No specific documentation found in the index. Use standard Expo/RN patterns (e.g., Expo Router for navigation, Native Modules for bridging).',
  sourceUrl: 'system',
  framework: 'expo',
  platform: 'universal',
  docType: 'guide',
  version: 'latest',
  breadcrumbs: ['System', 'Fallback'],
  tags: ['fallback'],
  tokenCount: 35, 
});

export function createRetriever(): KnowledgeRetrievalApi {
  let isLoaded = false;

  const miniSearch = new MiniSearch<DocSnippet>({
    fields: ['title', 'content', 'tags', 'breadcrumbs'],
    storeFields: ['id', 'title', 'content', 'sourceUrl', 'framework', 'platform', 'docType', 'version', 'breadcrumbs', 'tags', 'tokenCount'],
    searchOptions: {
      boost: { title: 3, tags: 2, breadcrumbs: 1.5, content: 1 },
      fuzzy: 0.2,
      prefix: true,
    },
    // ENTERPRISE FIX: Custom tokenizer for code (splits camelCase and snake_case)
    tokenize: (text) => text.split(/[\s\-_]+|(?=[A-Z])/).filter(Boolean),
  });

  return {
    loadDocuments(docs: DocSnippet[]): void {
      if (!docs || docs.length === 0) return;

      // ENTERPRISE FIX: Deduplicate by ID to prevent MiniSearch fatal crashes
      const uniqueDocs = new Map<string, DocSnippet>();
      for (const doc of docs) {
        if (!uniqueDocs.has(doc.id)) {
          uniqueDocs.set(doc.id, doc);
        }
      }

      miniSearch.removeAll();
      miniSearch.addAll(Array.from(uniqueDocs.values()));
      isLoaded = true;
    },

    search(query: string, options: SearchOptions = {}): SearchResult[] {
      // ENTERPRISE FIX: Handle uninitialized index
      if (!isLoaded) {
        return [{ snippet: createFallbackDoc(), score: 0 }];
      }

      if (!query || !query.trim()) {
        return [{ snippet: createFallbackDoc(), score: 0 }];
      }

      const limit = options.limit ?? 3;
      
      const results = miniSearch.search(query, {
        filter: (result) => {
          if (options.framework && result.framework !== options.framework) return false;
          if (
            options.platform && 
            options.platform !== 'universal' && 
            result.platform !== 'universal' && 
            result.platform !== options.platform
          ) return false;
          if (options.version && result.version !== options.version) return false;
          return true;
        }
      });

      if (results.length === 0) {
        return [{ snippet: createFallbackDoc(), score: 0 }];
      }

      // ENTERPRISE FIX: Ensure diversity (Prevent multiple chunks from the exact same file swallowing the context)
      const seenSources = new Set<string>();
      const diverseResults: SearchResult[] = [];

      for (const r of results) {
        // Using sourceUrl as the unique identifier for the file
        if (!seenSources.has(r.sourceUrl)) {
          seenSources.add(r.sourceUrl);
          diverseResults.push({
            snippet: r as unknown as DocSnippet,
            score: r.score,
          });
        }
        
        if (diverseResults.length >= limit) break;
      }

      return diverseResults;
    },
  };
}