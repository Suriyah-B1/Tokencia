import { describe, it, expect, vi } from 'vitest';
import { createOrchestrator } from './orchestrator';
import type { ToolDefinition, AgentMessage } from './types';
import { FallbackLlmRouter } from './llm-router';
import { LlmApiError } from './llm-client';

describe('Enterprise Agent Orchestrator Loop', () => {
  const createMockLlm = (responses: any[]) => {
    let callCount = 0;
    return {
      generate: vi.fn().mockImplementation(async () => {
        if (callCount >= responses.length) {
          return { content: 'Done', toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 } };
        }
        const response = responses[callCount++];
        if (response instanceof Error) throw response; // Throw if error is passed
        return response;
      })
    } as unknown as FallbackLlmRouter;
  };

  const mockTool: ToolDefinition = {
    name: 'mock_tool',
    description: 'A mock tool',
    parameters: { type: 'object', properties: {} },
    execute: vi.fn().mockResolvedValue('Mock Tool Result')
  };

  const failingTool: ToolDefinition = {
    name: 'failing_tool',
    description: 'Throws an error',
    parameters: { type: 'object', properties: {} },
    execute: vi.fn().mockRejectedValue(new Error('File permission denied'))
  };

  const dangerousTool: ToolDefinition = {
    name: 'dangerous_tool',
    description: 'Needs approval',
    parameters: { type: 'object', properties: {} },
    requiresApproval: true,
    execute: vi.fn().mockResolvedValue('Dangerous Success')
  };

  it('stops immediately if the LLM returns no tool calls', async () => {
    const llm = createMockLlm([
      { content: 'I am done.', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5 } }
    ]);
    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [], maxSteps: 5 });
    const state = await orchestrator.run('Do nothing');
    
    expect(state.status).toBe('completed');
    expect(state.currentStep).toBe(1);
  });

  it('executes a tool and feeds the result back to the LLM', async () => {
    const llm = createMockLlm([
      { content: '', toolCalls: [{ id: '1', name: 'mock_tool', arguments: '{}' }], usage: { promptTokens: 10, completionTokens: 5 } },
      { content: 'Tool finished.', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5 } }
    ]);
    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [mockTool], maxSteps: 5 });
    
    const state = await orchestrator.run('Use tool');
    expect(state.status).toBe('completed');
    const toolResultMessage = state.messages.find((m: AgentMessage) => m.role === 'tool');
    expect(toolResultMessage?.content).toBe('Mock Tool Result');
  });

  it('catches tool failures and feeds the error back to the LLM', async () => {
    const llm = createMockLlm([
      { content: '', toolCalls: [{ id: '1', name: 'failing_tool', arguments: '{}' }], usage: { promptTokens: 10, completionTokens: 5 } },
      { content: 'I saw the error.', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5 } }
    ]);
    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [failingTool], maxSteps: 5 });
    
    const state = await orchestrator.run('Use failing tool');
    expect(state.status).toBe('completed');
    const toolResultMessage = state.messages.find((m: AgentMessage) => m.role === 'tool');
    expect(toolResultMessage?.content).toContain('File permission denied'); // Error fed back safely
  });

  it('aborts if the agent gets stuck in a semantic loop', async () => {
    const loopResponse = { content: '', toolCalls: [{ id: '1', name: 'mock_tool', arguments: '{"a":1}' }], usage: { promptTokens: 10, completionTokens: 5 } };
    const llm = createMockLlm([loopResponse, loopResponse, loopResponse]);
    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [mockTool], maxSteps: 10 });
    
    const state = await orchestrator.run('Loop forever');
    expect(state.status).toBe('failed');
    expect(state.error).toContain('stuck in a loop');
  });

  it('aborts if maxSteps is exceeded without a semantic loop', async () => {
    // Generates a different argument each time to bypass semantic loop detection
    let counter = 0;
    const llm = { generate: vi.fn().mockImplementation(async () => {
      counter++;
      return { content: '', toolCalls: [{ id: String(counter), name: 'mock_tool', arguments: `{"c":${counter}}` }], usage: { promptTokens: 10, completionTokens: 5 } };
    })} as unknown as FallbackLlmRouter;

    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [mockTool], maxSteps: 2 });
    const state = await orchestrator.run('Run forever');
    
    expect(state.status).toBe('failed');
    expect(state.error).toContain('Max steps exceeded');
  });

  it('pauses for human approval if a dangerous tool is called', async () => {
    const llm = createMockLlm([
      { content: '', toolCalls: [{ id: '1', name: 'dangerous_tool', arguments: '{}' }], usage: { promptTokens: 10, completionTokens: 5 } }
    ]);
    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [dangerousTool], maxSteps: 5 });
    
    const state = await orchestrator.run('Do something dangerous');
    expect(state.status).toBe('waiting_approval');
    expect(dangerousTool.execute).not.toHaveBeenCalled(); // Proves it paused before executing
  });

  it('catches context window overflow and fails gracefully', async () => {
    const llm = createMockLlm([
      new LlmApiError(400, 'ContextWindowExceeded: The prompt is too long.')
    ]);
    const orchestrator = createOrchestrator(llm, { systemPrompt: 'Test', tools: [], maxSteps: 5 });
    
    const state = await orchestrator.run('Too much context');
    expect(state.status).toBe('failed');
    expect(state.error).toContain('Context window exceeded');
  });
});