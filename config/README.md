# Agent Configuration

The runtime reads these files on every use. Editing a file hot-reloads it without a redeploy. 
JSON files must contain a valid JSON object. The system prompt is raw Markdown.

## `prompts/system.md`
Purpose: The exact system prompt sent to the LLM.
Schema: Raw UTF-8 Markdown text.

## `config/tools/*.json`
Purpose: Tool schemas and descriptions.
Schema:
{
  "name": "string (matches filename)",
  "description": "string",
  "parameters": { "type": "object", "properties": {}, "required": [] },
  "x-runtime": { "kind": "read|write|exec", "parallel_safe": boolean, "idempotent": boolean }
}
*Note: The runtime loads every `.json` file in this directory in filename order. The LLM request packager must map `parameters` to the provider's tool spec.*

## `config/retrieval.json`
Purpose: File retrieval heuristics, scoring weights, and token limits.
Schema: See file. Expects deep nesting for `limits`, `always_include`, `weights`, `keyword`, `import_graph`, `file_tree`, etc.

## `config/validation.json`
Purpose: Path allow/deny rules, blocked operations, secret redaction, and limits.
Schema: See file. Expects `path_rules`, `allowed_write`, `read_only`, `blocked`, `content_rules` (regex arrays), and `size_limits`.

## `config/diff-strategy.json`
Purpose: Virtual filesystem transaction handling, conflict resolution, and partial-edit strategy.
Schema: See file. Expects `transaction`, `concurrency` (hash checks), `edit_file` match orders, `apply_diff` fuzz limits, and `conflicts` mappings.

## `config/npm-policy.json`
Purpose: Dependency install policy, auto-install vs approval queues, sandbox rules, and command mappings.
Schema: See file. Expects `decision_order`, `auto_install`, `requires_approval`, `blocked`, `install`, `vetting`, `sandbox`, and `queued_response`.

## `config/retry.json`
Purpose: Execution ordering, LLM transport retries, tool retries, and loop detection.
Schema: See file. Expects `execution`, `llm_transport` (backoff configs), `tool_retries`, `model_repair`, and `loop_detection`.

## `config/parser-recovery.json`
Purpose: NDJSON streaming parser recovery, truncation handling, and malformed JSON rules.
Schema: See file. Expects `stream` (boundary settings), `safe_repairs`, `forbidden_repairs`, `validation`, `truncation` (continuation prompts), and `malformed`.

## `config/context-budget.json`
Purpose: Token allocation, compaction triggers, and context drop order.
Schema: See file. Expects `window_tokens`, `allocation` (per section budgets), `drop_order` (step-by-step truncation logic), and `large_items`.