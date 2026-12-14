import { describe, it, expect } from 'vitest';
import { createRetriever } from './retriever';
import { formatWithCitations } from './formatter';
import type { DocSnippet } from './types';

describe('Enterprise Knowledge Retriever', () => {
  const createDoc = (id: string, title: string, content: string, sourceUrl: string, platform: 'ios'|'android'|'universal' = 'universal'): DocSnippet => ({
    id, title, content, sourceUrl,
    framework: 'expo', platform, docType: 'guide',
    version: '1.0', breadcrumbs: [], tags: [], tokenCount: content.length / 4
  });

  const mockDocs: DocSnippet[] = [
    createDoc('1', 'Navigation Usage', 'How to use useEffect for navigation.', 'nav.md'),
    createDoc('2', 'Native Modules', 'The useNativeModule hook bridges Swift.', 'native.md'),
    createDoc('3', 'Navigation Setup', 'Install expo-router for nav.', 'nav.md'),
    createDoc('4', 'iOS Permissions', 'Request camera permissions on iOS.', 'ios.md', 'ios'),
  ];

  it('handles uninitialized index gracefully', () => {
    const retriever = createRetriever();
    expect(retriever.search('navigation')[0].snippet.id).toBe('fallback');
  });

  it('handles empty queries safely', () => {
    const retriever = createRetriever();
    retriever.loadDocuments(mockDocs);
    expect(retriever.search('   ')[0].snippet.id).toBe('fallback');
  });

  it('prevents fatal crashes on duplicate IDs', () => {
    const retriever = createRetriever();
    expect(() => retriever.loadDocuments([mockDocs[0], mockDocs[0]])).not.toThrow();
  });

  it('splits camelCase for code-aware search', () => {
    const retriever = createRetriever();
    retriever.loadDocuments(mockDocs);
    const results = retriever.search('native module');
    expect(results[0].snippet.title).toBe('Native Modules');
  });

  it('enforces source diversity (one chunk per file)', () => {
    const retriever = createRetriever();
    retriever.loadDocuments(mockDocs);
    const results = retriever.search('navigation', { limit: 3 });
    const sources = results.map(r => r.snippet.sourceUrl);
    expect(sources.length).toBe(new Set(sources).size);
  });

  it('filters by platform correctly', () => {
    const retriever = createRetriever();
    retriever.loadDocuments(mockDocs);
    
    // Search for permissions, but filter to Android. Should return fallback.
    const androidResults = retriever.search('permissions', { platform: 'android' });
    expect(androidResults[0].snippet.id).toBe('fallback');

    // Search for permissions on iOS. Should return the iOS doc.
    const iosResults = retriever.search('permissions', { platform: 'ios' });
    expect(iosResults[0].snippet.title).toBe('iOS Permissions');
  });

  it('formats citations safely, escapes XML, and respects token limits', () => {
    // Create a doc with XML-breaking characters
    const xmlDoc = createDoc('5', 'Use <View> & <Text>', 'const a = 1;', 'ui.md');
    const retriever = createRetriever();
    retriever.loadDocuments([xmlDoc]);
    
    const results = retriever.search('View');
    const formatted = formatWithCitations(results);
    
    // Ensure XML is escaped
    expect(formatted).toContain('title="Use &lt;View&gt; &amp; &lt;Text&gt;"');
    
    // Force truncation and ensure code blocks are closed
    const longDoc = createDoc('6', 'Code', '```js\nconst a = 1;\nconst b = 2;\n```', 'code.md');
    const retriever2 = createRetriever();
    retriever2.loadDocuments([longDoc]);
    const formatted2 = formatWithCitations(retriever2.search('Code'), { maxTokensPerDoc: 2 });
    
    expect(formatted2).toContain('[TRUNCATED DUE TO LENGTH]');
  });
});