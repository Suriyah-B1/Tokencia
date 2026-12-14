import type { ToolCall, ToolDefinition, ToolResult } from './types';

// Prevent hangs from infinite loops or bad network calls inside tools
const TOOL_TIMEOUT_MS = 30000; 

export async function executeToolCalls(
  toolCalls: ToolCall[],
  availableTools: ToolDefinition[]
): Promise<ToolResult[]> {
  // O(1) lookup for tools
  const toolMap = new Map(availableTools.map((t) => [t.name, t]));

  const executionPromises = toolCalls.map(async (call) => {
    const tool = toolMap.get(call.name);

    // Edge Case 1: LLM hallucinates a tool
    if (!tool) {
      return {
        toolCallId: call.id,
        name: call.name,
        result: `Error: Tool "${call.name}" does not exist. Available tools: ${Array.from(toolMap.keys()).join(', ')}`,
        isError: true,
      };
    }

    let parsedArgs: Record<string, unknown> = {};
    try {
      // Edge Case 2: Malformed JSON arguments (e.g., LLM adds trailing commas)
      parsedArgs = typeof call.arguments === 'string' 
        ? JSON.parse(call.arguments) 
        : call.arguments;
    } catch (err) {
      return {
        toolCallId: call.id,
        name: call.name,
        result: `Error: Failed to parse arguments. Ensure you return valid JSON. Raw arguments: ${JSON.stringify(call.arguments)}`,
        isError: true,
      };
    }

    try {
      // Edge Case 3: Tool hangs forever
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Tool execution timed out after ${TOOL_TIMEOUT_MS}ms`)), TOOL_TIMEOUT_MS)
      );

      // Execute the tool safely
      const execPromise = tool.execute(parsedArgs);
      const result = await Promise.race([execPromise, timeoutPromise]);

      return {
        toolCallId: call.id,
        name: call.name,
        result: String(result),
        isError: false,
      };
    } catch (error) {
      // Edge Case 4: Tool crashes internally
      return {
        toolCallId: call.id,
        name: call.name,
        result: `Error executing tool: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  });

  // Execute all tool calls in parallel (e.g., if LLM asks to read 3 files at once)
  const results = await Promise.all(executionPromises);
  return results;
}