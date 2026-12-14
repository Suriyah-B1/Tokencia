export type AgentStatus = 'idle' | 'running' | 'waiting_approval' | 'completed' | 'failed';
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // JSON string from the LLM
}

export interface AgentMessage {
  role: MessageRole;
  content: string;
  /** Tool calls requested by the assistant */
  toolCalls?: ToolCall[]; // <--- Update this line
  /** ID of the tool call this message is responding to (for role: 'tool') */
  toolCallId?: string;
}

export interface AgentState {
  /** Unique ID for persisting and resuming the session */
  threadId: string;
  messages: AgentMessage[];
  currentStep: number;
  maxSteps: number;
  status: AgentStatus;
  /** Track context usage for budget management */
  telemetry: {
    promptTokens: number;
    completionTokens: number;
    estimatedCostUsd: number;
  };
  error?: string;
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  result: string;
  isError: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the LLM to understand the arguments */
  parameters: Record<string, unknown>;
  /** If true, the loop pauses for human confirmation before executing */
  requiresApproval?: boolean;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

export interface OrchestratorOptions {
  threadId?: string;
  maxSteps?: number;
  systemPrompt: string;
  tools: ToolDefinition[];
  /** Callback for streaming real-time updates to the UI */
  onEvent?: (event: { type: 'thought' | 'tool_start' | 'tool_end' | 'error'; data: unknown }) => void;
}

export interface OrchestratorApi {
  run(task: string): Promise<AgentState>;
  resume(threadId: string, approvedToolCallId?: string, existingState?: AgentState): Promise<AgentState>;
}