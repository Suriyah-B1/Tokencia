# Agent configuration

The runtime reads these files on every use. Editing a file hot-reloads it without a
redeploy. JSON files must contain a JSON object. The system prompt is raw Markdown.

## `prompts/system.md`

Purpose: the exact system prompt sent to the LLM.

Schema: raw UTF-8 Markdown text. An empty file is valid and sends an empty system
prompt.

## `config/tools/*.json`

Purpose: tool schemas and descriptions included in the exact LLM package.

Schema:

```json
{
  "name": "string",
  "description": "string",
  "inputSchema": {
    "type": "object"
  }
}
```

The runtime loads every `.json` file in this directory in filename order.

## `config/retrieval.json`

Purpose: retrieval heuristics and weights.

Schema:

```json
{
  "weights": {},
  "heuristics": []
}
```

The runtime passes this object through unchanged to the LLM package.

## `config/validation.json`

Purpose: path allow/deny rules, blocked operations, and limits.

Schema:

```json
{
  "allowedPaths": ["string glob"],
  "allowedOperations": ["string"],
  "blockedOperations": ["string"],
  "limits": {
    "maxFileSizeBytes": 0,
    "maxFiles": 0
  }
}
```

An empty object denies all operations because no allow-list is present.

## `config/diff-strategy.json`

Purpose: conflict handling and partial-edit strategy.

Schema:

```json
{
  "strategies": {
    "strategy-name": {
      "mode": "replace|findReplace|append|prepend",
      "conflictPolicy": "abort|overwrite|preserve"
    }
  },
  "partialEdit": {
    "requireContext": false,
    "maxEdits": 0
  }
}
```

## `config/npm-policy.json`

Purpose: npm install policy, pinning, sandbox, and command rules.

Schema:

```json
{
  "enabled": false,
  "command": "npm",
  "args": [],
  "pinning": {
    "requireExact": false,
    "allowedPackages": [],
    "allowedRegistries": []
  },
  "sandbox": {
    "timeoutMs": 0,
    "envAllowlist": [],
    "cwdAllowlist": []
  }
}
```

## `config/retry.json`

Purpose: ordering and retry logic.

Schema:

```json
{
  "order": [],
  "maxAttempts": 0,
  "backoffMs": 0,
  "retryOn": []
}
```

The runtime passes this object to the request package and uses its fields for
generic retry execution where applicable.

## `config/parser-recovery.json`

Purpose: malformed streaming JSON recovery rules.

Schema:

```json
{
  "rules": [
    {
      "pattern": "regular expression",
      "replacement": "string",
      "flags": "g"
    }
  ]
}
```

Rules are applied in array order. No recovery rule is built into source.

## `config/context-budget.json`

Purpose: context truncation and budget rules.

Schema:

```json
{
  "maxTokens": 0,
  "reserveTokens": 0,
  "truncation": {
    "strategy": "string",
    "keep": []
  }
}
```

The runtime passes this object unchanged to the exact LLM package.
