import crypto from 'node:crypto';
import { FallbackLlmRouter } from './llm-router';
import { executeToolCalls } from './executor';
import type { AgentState, OrchestratorOptions, OrchestratorApi, AgentMessage, ToolCall } from './types';

export function createOrchestrator(
  llm: FallbackLlmRouter,
  options: OrchestratorOptions
): OrchestratorApi {
  const maxSteps = options.maxSteps ?? 15;

  return {
    async run(task: string): Promise<AgentState> {
      const state: AgentState = {
        threadId: options.threadId ?? crypto.randomUUID(),
        messages: [
          { role: 'system', content: options.systemPrompt },
          { role: 'user', content: task }
        ],
        currentStep: 0,
        maxSteps,
        status: 'running',
        telemetry: { promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0 }
      };

      return this.resume(state.threadId, undefined, state);
    },

    async resume(threadId: string, approvedToolCallId?: string, existingState?: AgentState): Promise<AgentState> {
      let state = existingState;
      
      // ENTERPRISE FIX 1: True State Persistence (In production, fetch from Redis/Postgres here)
      if (!state) {
        throw new Error(`State persistence not implemented. Cannot resume thread ${threadId}.`);
      }

      // ENTERPRISE FIX 2: Actually execute the approved tool
      if (state.status === 'waiting_approval' && approvedToolCallId) {
        const lastMessage = state.messages[state.messages.length - 1];
        const pendingTool = lastMessage.toolCalls?.find(t => t.id === approvedToolCallId);
        
        if (pendingTool) {
          const tool = options.tools.find(t => t.name === pendingTool.name);
          if (tool) {
            options.onEvent?.({ type: 'tool_start', data: pendingTool });
            const [result] = await executeToolCalls([pendingTool], options.tools);
            
            state.messages.push({
              role: 'tool',
              content: result.result,
              toolCallId: result.toolCallId,
            });
            options.onEvent?.({ type: 'tool_end', data: result });
          }
        }
        state.status = 'running';
      }

      // ENTERPRISE FIX 3: Semantic Loop Detection
      const callHistory = new Map<string, number>();

      while (state.currentStep < state.maxSteps && state.status === 'running') {
        state.currentStep++;
        options.onEvent?.({ type: 'thought', data: `Step ${state.currentStep}: Thinking...` });

        try {
          const response = await llm.generate(state.messages, options.tools);
          
          state.telemetry.promptTokens += response.usage.promptTokens;
          state.telemetry.completionTokens += response.usage.completionTokens;

          const assistantMessage: AgentMessage = {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
          };
          state.messages.push(assistantMessage);

          if (response.toolCalls.length === 0) {
            state.status = 'completed';
            break;
          }


          // ENTERPRISE FIX 4: Check for exact duplicate tool calls OR repeated file modifications
          for (const call of response.toolCalls) {
            let signature = `${call.name}:${call.arguments}`;
            
            // If it's a file operation, track the file path, not the whole content
            if (call.name === 'write_file' || call.name === 'read_file') {
              try {
                const args = JSON.parse(call.arguments);
                signature = `${call.name}:${args.filePath}`;
              } catch (e) {
                // Ignore JSON parse errors here, the executor will catch them later
              }
            }

            const count = (callHistory.get(signature) || 0) + 1;
            callHistory.set(signature, count);
            
            // If the AI tries to edit the same file 3 times in a row, abort.
            if (count > 2) {
              state.status = 'failed';
              state.error = `Agent got stuck in a loop trying to modify "${signature}". Aborting to save tokens.`;
              return state;
            }
          }

          // ENTERPRISE FIX 5: Mixed Approvals (Run safe tools, pause dangerous ones)
          const safeTools: ToolCall[] = [];
          const dangerousTools: ToolCall[] = [];

          for (const call of response.toolCalls) {
            const toolDef = options.tools.find(t => t.name === call.name);
            if (toolDef?.requiresApproval) dangerousTools.push(call);
            else safeTools.push(call);
          }

          if (safeTools.length > 0) {
            options.onEvent?.({ type: 'tool_start', data: safeTools });
            const safeResults = await executeToolCalls(safeTools, options.tools);
            for (const result of safeResults) {
              state.messages.push({ role: 'tool', content: result.result, toolCallId: result.toolCallId });
            }
            options.onEvent?.({ type: 'tool_end', data: safeResults });
          }

          if (dangerousTools.length > 0) {
            state.status = 'waiting_approval';
            options.onEvent?.({ type: 'tool_start', data: 'Waiting for human approval for dangerous tools...' });
            break; // Pause loop, wait for resume()
          }

        } catch (error: any) {
          // ENTERPRISE FIX 6: Handle Context Window Overflow
          if (error.message.includes('ContextWindowExceeded') || error.message.includes('400')) {
             state.status = 'failed';
             state.error = 'Context window exceeded. History compaction required (not yet implemented).';
          } else {
             state.status = 'failed';
             state.error = error.message;
          }
          options.onEvent?.({ type: 'error', data: state.error });
          break;
        }
      }

      if (state.currentStep >= state.maxSteps && state.status === 'running') {
        state.status = 'failed';
        state.error = 'Max steps exceeded.';
      }

      return state;
    }
  };
}