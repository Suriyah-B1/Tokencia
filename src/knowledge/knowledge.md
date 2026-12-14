# Enterprise Knowledge Retrieval Layer

## Overview
This module provides searchable, cited documentation for Expo and React Native APIs. It is designed for high-performance context injection into LLM prompts.

## Architecture
1. **Ingestion (`scripts/knowledge/ingest.ts`)**: 
   - Fetches raw Markdown from official GitHub repos.
   - Chunks by headers without breaking code blocks.
   - Calculates exact token counts using `tiktoken`.
   - Outputs to `data/knowledge-base.json`.
2. **Retriever (`src/knowledge/retriever.ts`)**:
   - Uses BM25 (MiniSearch) with fuzzy matching and prefix matching.
   - Custom tokenizer splits camelCase (e.g., `useEffect` -> `use`, `Effect`).
   - Filters by framework, platform (iOS/Android), and version.
   - Enforces "Source Diversity" to prevent multiple chunks from one file swallowing the context.
3. **Formatter (`src/knowledge/formatter.ts`)**:
   - Escapes XML entities to prevent prompt injection and broken tags.
   - Truncates content safely, ensuring unclosed code blocks are closed.
   - Wraps context in `<documentation>` and `<doc>` tags for LLM clarity.

## Usage
```typescript
import { createRetriever } from './retriever';
import { formatWithCitations } from './formatter';

const retriever = createRetriever();
retriever.loadDocuments(jsonData);

const results = retriever.search('how to use native modules', { platform: 'ios' });
const promptContext = formatWithCitations(results, { maxTotalTokens: 2000 });