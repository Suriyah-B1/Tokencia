import fs from 'node:fs/promises';
import path from 'node:path';
import { encodingForModel } from 'js-tiktoken';
import type { DocSnippet, DocType } from '../../src/knowledge/types';

const tokenizer = encodingForModel('gpt-4'); // Standard tokenizer for OpenAI/Claude

const DOC_SOURCES = [
  {
    url: 'https://raw.githubusercontent.com/expo/expo/main/docs/pages/router/basics/navigation.mdx',
    framework: 'expo' as const,
    platform: 'universal' as const,
    version: 'sdk-50',
    docType: 'guide' as DocType,
  },
{
    url: 'https://raw.githubusercontent.com/facebook/react-native-website/main/docs/alert.md',
    framework: 'react-native' as const,
    platform: 'universal' as const,
    version: '0.74',
    docType: 'api' as DocType,
  },
];

function chunkMarkdown(
  rawContent: string,
  source: typeof DOC_SOURCES[number]
): DocSnippet[] {
  const snippets: DocSnippet[] = [];
  const lines = rawContent.split('\n');
  
  let currentH1 = '';
  let currentH2 = '';
  let currentH3 = '';
  let currentContent: string[] = [];
  let inCodeBlock = false;
  let sectionIndex = 0;

  const flushSection = () => {
    const content = currentContent.join('\n').trim();
    // Skip tiny sections or empty headers
    if (content.length < 50 || (!currentH2 && !currentH3)) {
      currentContent = [];
      return;
    }

    const title = currentH3 || currentH2 || 'Overview';
    const breadcrumbs = [currentH1, currentH2, currentH3].filter(Boolean);
    
    snippets.push({
      id: `${source.framework}-${path.basename(source.url, '.md')}-${sectionIndex++}`,
      title,
      content,
      sourceUrl: source.url,
      framework: source.framework,
      platform: source.platform,
      docType: source.docType,
      version: source.version,
      breadcrumbs,
      tags: breadcrumbs.map(b => b.toLowerCase()),
      tokenCount: tokenizer.encode(content).length,
    });
    currentContent = [];
  };

  for (const line of lines) {
    // Toggle code block state to prevent splitting inside code
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      currentContent.push(line);
      continue;
    }

    if (!inCodeBlock) {
      if (line.startsWith('# ')) {
        flushSection();
        currentH1 = line.replace('# ', '').trim();
        currentH2 = ''; currentH3 = '';
        continue;
      }
      if (line.startsWith('## ')) {
        flushSection();
        currentH2 = line.replace('## ', '').trim();
        currentH3 = '';
        continue;
      }
      if (line.startsWith('### ')) {
        flushSection();
        currentH3 = line.replace('### ', '').trim();
        continue;
      }
    }
    
    currentContent.push(line);
  }
  flushSection();

  return snippets;
}

async function fetchWithRetry(url: string, retries = 3): Promise<string> {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (i === retries - 1) throw err;
      await new Promise(r => setTimeout(r, 1000 * (i + 1))); // Exponential backoff
    }
  }
  throw new Error('Unreachable');
}

async function run() {
  const allSnippets: DocSnippet[] = [];

  // Fetch concurrently for performance
  const results = await Promise.allSettled(
    DOC_SOURCES.map(async (source) => {
      console.log(`Fetching: ${source.url}`);
      const md = await fetchWithRetry(source.url);
      return chunkMarkdown(md, source);
    })
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      allSnippets.push(...result.value);
    } else {
      console.error(`Failed to process a doc source:`, result.reason);
    }
  }

  const outDir = path.join(process.cwd(), 'data');
  await fs.mkdir(outDir, { recursive: true });

  const outFile = path.join(outDir, 'knowledge-base.json');
  await fs.writeFile(outFile, JSON.stringify(allSnippets, null, 2));
  
  console.log(`\nSuccessfully saved ${allSnippets.length} doc snippets to ${outFile}`);
}

run().catch(console.error);