import type { AgentMessage, ToolCall, ToolDefinition } from './types';

export interface LlmConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  maxRetries?: number;
}

export interface LlmResponse {
  content: string;
  toolCalls: ToolCall[];
  usage: { promptTokens: number; completionTokens: number };
}

// ENTERPRISE FIX: Custom Error class to hold HTTP status codes
export class LlmApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'LlmApiError';
  }
}

export class LlmClient {
  private config: Required<LlmConfig>;

  constructor(config: LlmConfig) {
    this.config = {
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      maxRetries: 3,
      ...config,
    };
  }

  async generate(
    messages: AgentMessage[],
    tools: ToolDefinition[],
    abortSignal?: AbortSignal
  ): Promise<LlmResponse> {
    const formattedMessages = this.formatMessages(messages);
    const formattedTools = tools.length > 0 ? tools.map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters }
    })) : undefined;

    let attempt = 0;
    
    while (attempt < this.config.maxRetries) {
      try {
        const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify({
            model: this.config.model,
            messages: formattedMessages,
            tools: formattedTools,
          }),
          signal: abortSignal,
        });

        if (response.status === 429) {
          attempt++;
          const delay = Math.pow(2, attempt) * 1000 + Math.random() * 1000;
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        if (!response.ok) {
          const errorBody = await response.text();
          if (response.status === 400 && errorBody.includes('context_length_exceeded')) {
            throw new LlmApiError(400, 'ContextWindowExceeded: The prompt is too long.');
          }
          // Throw a structured error so the router can catch it
          throw new LlmApiError(response.status, `LLM API Error ${response.status}: ${errorBody}`);
        }

        const data = await response.json();
        const choice = data.choices[0];

        const toolCalls: ToolCall[] = (choice.message.tool_calls || []).map((tc: any) => ({
          id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        }));

        return {
          content: choice.message.content || '',
          toolCalls,
          usage: {
            promptTokens: data.usage?.prompt_tokens || 0,
            completionTokens: data.usage?.completion_tokens || 0,
          },
        };

      } catch (error) {
        attempt++;
        if (attempt >= this.config.maxRetries || abortSignal?.aborted || error instanceof LlmApiError) {
          throw error;
        }
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
      }
    }
    throw new Error('Max retries exceeded.');
  }

  private formatMessages(messages: AgentMessage[]) {
    return messages.map(m => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments }
          }))
        };
      }
      return { role: m.role, content: m.content };
    });
  }
}