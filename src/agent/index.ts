import { packContext } from '../budget/packer';
import { FallbackLlmRouter } from './llm-router';
import { createOrchestrator } from './orchestrator';
import type { ToolDefinition } from './types';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRetriever } from '../knowledge/retriever';
import { formatWithCitations } from '../knowledge/formatter';
import type { DocSnippet } from '../knowledge/types';
import { createDependencyIndex } from '../../scripts/dependency-index/index';
import { rankFiles } from '../selector/ranker';
import { createSkillRegistry } from '../skills/registry';
import type { Skill } from '../skills/types';

export async function createAgent(workspacePath: string, onEvent?: (event: { type: string; data: unknown }) => void) {
  if (!process.env.GEMINI_API_KEY || !process.env.GROQ_API_KEY) {
    throw new Error('Missing API keys. Add them to your .env file.');
  }

  // 1. Initialize RAG (Knowledge Retrieval)
  const retriever = createRetriever();
  try {
    const kbPath = path.join(process.cwd(), 'data', 'knowledge-base.json');
    const rawData = await fs.readFile(kbPath, 'utf-8');
    const docs = JSON.parse(rawData) as DocSnippet[];
    retriever.loadDocuments(docs);
  } catch (error) {
    console.warn(`[Agent] Could not load knowledge-base.json.`);
  }

  // 2. Initialize Codebase Indexer & Selector (Module 3)
  // We spin up a fast in-memory SQLite database for this specific workspace
  console.log(`[Agent] Building codebase index for ${workspacePath}...`);
  const indexer = await createDependencyIndex({ root: workspacePath, dbPath: ':memory:' });
  await indexer.indexProject();
  console.log(`[Agent] Codebase index ready.`);

  // 3. Initialize Skills Registry
  // In production, you would load these from a JSON file. Here are a few examples:
  const defaultSkills: Skill[] = [
    {
      id: 'nav-expo', version: '1.0', name: 'Expo Router Navigation',
      description: 'Standard way to navigate between screens',
      tags: ['navigation', 'router', 'link'],
      content: `import { useRouter } from 'expo-router';\nconst router = useRouter();\nrouter.push('/profile');`
    },
    {
      id: 'safe-area', version: '1.0', name: 'Safe Area Handling',
      description: 'Wrap screens to avoid notches',
      tags: ['ui', 'layout', 'safe', 'area'],
      content: `import { SafeAreaView } from 'react-native-safe-area-context';\n<SafeAreaView style={{ flex: 1 }}>...</SafeAreaView>`
    }
  ];
  const skillRegistry = createSkillRegistry(defaultSkills);

  // 4. Define the Tools
  const tools: ToolDefinition[] = [
    {
      name: 'read_file',
      description: 'Read the contents of a single specific file.',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string', description: 'Relative path to the file' } },
        required: ['filePath']
      },
      execute: async (args) => {
        const fullPath = path.resolve(workspacePath, args.filePath as string);
        if (!fullPath.startsWith(workspacePath)) throw new Error('Access denied');
        return await fs.readFile(fullPath, 'utf-8');
      }
    },
    {
      name: 'write_file',
      description: 'Write or overwrite content to a file in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Relative path to the file' },
          content: { type: 'string', description: 'The full content to write' }
        },
        required: ['filePath', 'content']
      },
      execute: async (args) => {
        const fullPath = path.resolve(workspacePath, args.filePath as string);
        if (!fullPath.startsWith(workspacePath)) throw new Error('Access denied');
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, args.content as string, 'utf-8');
        return `Successfully wrote to ${args.filePath}. DO NOT write this file again.`;
      }
    },
    {
      name: 'search_codebase',
      description: 'Search the entire codebase to find relevant files. Use this when you need to find where a component is used or how a feature is implemented.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What you are looking for, e.g., "login logic" or "navbar"' }
        },
        required: ['query']
      },
      execute: async (args) => {
        const query = args.query as string;
        const ranked = rankFiles(indexer, { task: query, maxFiles: 6 });

        if (ranked.length === 0) return 'No matching files found.';

        // Cap each file to ~1500 tokens (~6000 chars) before budgeting
        const MAX_CHARS_PER_FILE = 6000;
        const contentByPath = new Map<string, string>();

        await Promise.all(
          ranked.map(async (file) => {
            try {
              const fullPath = path.resolve(workspacePath, file.path);
              if (!fullPath.startsWith(workspacePath)) return;
              let content = await fs.readFile(fullPath, 'utf-8');
              if (content.length > MAX_CHARS_PER_FILE) {
                content = content.slice(0, MAX_CHARS_PER_FILE) + '\n...[truncated]';
              }
              contentByPath.set(file.path, content);
            } catch {
              // Skip unreadable files
            }
          })
        );

        const readableRanked = ranked.filter((f) => contentByPath.has(f.path));
        if (readableRanked.length === 0) return 'No readable matching files found.';

        // Route through Token Budget Manager
        const budgeted = packContext(
          readableRanked,
          (filePath) => contentByPath.get(filePath) ?? '',
          { maxTokens: 6000, charsPerToken: 4 }
        );

        return (
          budgeted.formattedContext ||
          'No relevant file content fit within the token budget.'
        );
      }
    },
    {
      name: 'get_docs',
      description: 'Search official Expo/React Native documentation.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      },
      execute: async (args) => {
        const results = retriever.search(args.query as string, { limit: 2 });
        return formatWithCitations(results, { maxTotalTokens: 2000 });
      }
    },
    {
      name: 'get_skills',
      description: 'Get standard best-practice code snippets for common features (auth, navigation, safe areas).',
      parameters: {
        type: 'object',
        properties: { task: { type: 'string', description: 'The feature you are building' } },
        required: ['task']
      },
      execute: async (args) => {
        const skills = skillRegistry.getSkillsForTask(args.task as string, 2);
        if (skills.length === 0) return "No specific skills found. Use standard patterns.";
        return skillRegistry.injectSkills(skills);
      }
    }
  ];

  const llmRouter = new FallbackLlmRouter([
    {
      apiKey: process.env.GROQ_API_KEY,
      model: 'openai/gpt-oss-20b',
      baseUrl: 'https://api.groq.com/openai/v1',
    },
    {
      apiKey: process.env.GEMINI_API_KEY,
      model: 'gemini-3.5-flash-lite',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    }
  ]);

  const systemPrompt = `You are an expert React Native/Expo app builder.
Your goal is to complete the user's task by writing code.

RULES:
1. If you don't know how to implement a feature, use get_docs or get_skills FIRST to look up the correct syntax.
2. If you need to modify an existing feature, use search_codebase to find the relevant files before you write.
3. ALWAYS check if you need to read existing files before overwriting them.
4. When you write code, write the COMPLETE, production-ready file. Never use placeholders.
5. STOP CONDITION: Once you have successfully executed the tools required to complete the task, do NOT call any more tools. Simply output a final text response saying "Task completed successfully."
6. DO NOT rewrite a file you just wrote unless the user explicitly asked for a change.`;

  return createOrchestrator(llmRouter, {
    systemPrompt,
    tools,
    maxSteps: 15,
    onEvent: onEvent || ((event) => console.log(`[Agent]`, event)),
  });
}