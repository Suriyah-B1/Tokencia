import { LlmClient, LlmConfig, LlmResponse, LlmApiError } from './llm-client';
import type { AgentMessage, ToolDefinition } from './types';

export class FallbackLlmRouter {
  private clients: LlmClient[];

  constructor(configs: LlmConfig[]) {
    if (configs.length === 0) throw new Error('At least one LLM config is required.');
    this.clients = configs.map(config => new LlmClient(config));
  }

  async generate(
    messages: AgentMessage[],
    tools: ToolDefinition[],
    abortSignal?: AbortSignal
  ): Promise<LlmResponse> {
    let lastError: Error | null = null;

    for (let i = 0; i < this.clients.length; i++) {
      const client = this.clients[i];
      try {
        return await client.generate(messages, tools, abortSignal);
      } catch (error: any) {
        lastError = error;

        // If context is exceeded, fallback won't help (the prompt is just too big)
        if (error.message.includes('ContextWindowExceeded')) {
          throw error;
        }

        // ENTERPRISE FIX: If Gemini rejects the schema (400), fallback to OpenAI
        if (error instanceof LlmApiError && error.status === 400) {
          console.warn(`[LLM Router] Provider ${i + 1} rejected the schema/request (400). Falling back...`);
        } else {
          // Network errors, timeouts, 500s, 429s
          console.warn(`[LLM Router] Provider ${i + 1} failed (${error.message}). Falling back...`);
        }
        
        if (i === this.clients.length - 1) {
          throw new Error(`All LLM providers failed. Last error: ${lastError?.message || 'Unknown'}`);
        }
      }
    }
    throw lastError || new Error('Unknown LLM error');
  }
}