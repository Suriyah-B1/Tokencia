import { FallbackLlmRouter } from './llm-router';
import { createOrchestrator } from './orchestrator';
import type { ToolDefinition } from './types';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRetriever } from '../knowledge/retriever';
import { formatWithCitations } from '../knowledge/formatter';
import type { DocSnippet } from '../knowledge/types';

// Notice we added 'async' here because we need to load the JSON file
export async function createAgent(workspacePath: string, onEvent?: (event: { type: string; data: unknown }) => void) {
  if (!process.env.GEMINI_API_KEY || !process.env.GROQ_API_KEY) {
    throw new Error('Missing API keys. Add them to your .env file.');
  }

  // 1. Initialize the Knowledge Retriever
  const retriever = createRetriever();
  try {
    const kbPath = path.join(process.cwd(), 'data', 'knowledge-base.json');
    const rawData = await fs.readFile(kbPath, 'utf-8');
    const docs = JSON.parse(rawData) as DocSnippet[];
    retriever.loadDocuments(docs);
    console.log(`[Agent] Loaded ${docs.length} documentation snippets into RAG.`);
  } catch (error) {
    console.warn(`[Agent] Warning: Could not load knowledge-base.json. RAG is disabled.`, error);
  }

  // 2. Define the tools (added get_docs)
  const tools: ToolDefinition[] = [
    {
      name: 'read_file',
      description: 'Read the contents of a file in the workspace',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string', description: 'Relative path to the file' } },
        required: ['filePath']
      },
      execute: async (args) => {
        const fullPath = path.resolve(workspacePath, args.filePath as string);
        if (!fullPath.startsWith(workspacePath)) throw new Error('Access denied: Path outside workspace');
        return await fs.readFile(fullPath, 'utf-8');
      }
    },
    {
      name: 'write_file',
      description: 'Write content to a file in the workspace. Use this to create or edit code.',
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
        if (!fullPath.startsWith(workspacePath)) throw new Error('Access denied: Path outside workspace');
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, args.content as string, 'utf-8');
        return `Successfully wrote to ${args.filePath}. DO NOT write this file again.`;
      }
    },
    {
      // THE NEW RAG TOOL
      name: 'get_docs',
      description: 'Search official Expo and React Native documentation for how to use APIs, components, or navigation.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query, e.g., "Expo Router tabs" or "Native Modules"' }
        },
        required: ['query']
      },
      execute: async (args) => {
        const query = args.query as string;
        const results = retriever.search(query, { limit: 2, framework: 'expo' });
        return formatWithCitations(results, { maxTotalTokens: 2000 });
      }
    }
  ];

  const llmRouter = new FallbackLlmRouter([
    {
      // PRIMARY: Groq (Working perfectly, ultra-fast)
      apiKey: process.env.GROQ_API_KEY,
      model: 'openai/gpt-oss-20b',
      baseUrl: 'https://api.groq.com/openai/v1',
    },
    {
      // FALLBACK: Gemini
      apiKey: process.env.GEMINI_API_KEY,
      model: 'gemini-3.5-flash-lite', 
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    }
  ]);

  // Updated System Prompt to use RAG
  const systemPrompt = `You are an expert React Native/Expo app builder.
Your goal is to complete the user's task by writing code.

RULES:
1. If you are asked to implement a feature (like navigation, forms, or native APIs), use the get_docs tool FIRST to retrieve the correct Expo/RN syntax.
2. ALWAYS check if you need to read existing files before overwriting them.
3. When you write code, write the COMPLETE, production-ready file. Never use placeholders like "// ... rest of code".
4. STOP CONDITION: Once you have successfully executed the tools required to complete the task, do NOT call any more tools. Simply output a final text response saying "Task completed successfully."
5. DO NOT rewrite a file you just wrote unless the user explicitly asked for a change. If you wrote it successfully once, consider the task done.`;

  return createOrchestrator(llmRouter, {
    systemPrompt,
    tools,
    maxSteps: 15,
    onEvent: onEvent || ((event) => console.log(`[Agent]`, event)),
  });
}