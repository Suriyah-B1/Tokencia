const { Buffer } = require('node:buffer');

class ParserError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'ParserError';
    this.cause = cause;
  }
}

function extractCompleteValues(buffer) {
  const values = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < buffer.length; index += 1) {
    const character = buffer[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{' || character === '[') {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
    } else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        values.push({
          text: buffer.slice(start, index + 1),
          end: index + 1,
        });
        start = -1;
      }
    }
  }

  return {
    values,
    remaining: values.length > 0 ? buffer.slice(values[values.length - 1].end) : buffer,
  };
}

class StreamingJsonParser {
  constructor({ configStore }) {
    this.configStore = configStore;
    this.buffer = '';
  }

  applyRecovery(text) {
    const recovery = this.configStore.loadConfig('parser-recovery').value;
    const safeRepairs = Array.isArray(recovery.safe_repairs) ? recovery.safe_repairs : [];
    let recovered = text;

    if (Array.isArray(recovery.rules)) {
      for (const rule of recovery.rules) {
        if (typeof rule.pattern !== 'string' || typeof rule.replacement !== 'string') {
          throw new ParserError('Parser recovery rules must define pattern and replacement');
        }
        recovered = recovered.replace(
          new RegExp(rule.pattern, rule.flags ?? 'g'),
          rule.replacement
        );
      }
    }

    for (const repair of safeRepairs) {
      if (repair === 'strip_utf8_bom') {
        recovered = recovered.replace(/^\uFEFF/, '');
      } else if (repair === 'ignore_markdown_fence_lines') {
        recovered = recovered
          .split(/\r?\n/)
          .filter((line) => !/^```(?:json)?\s*$/i.test(line.trim()))
          .join('\n');
      } else if (repair === 'ignore_text_outside_objects') {
        const firstObject = recovered.search(/[{[]/);
        const lastObject = recovered.match(/[}\]](?=[^}\]]*$)/);
        if (firstObject >= 0 && lastObject) {
          recovered = recovered.slice(firstObject, lastObject.index + 1);
        }
      } else if (repair === 'remove_trailing_commas_outside_strings') {
        recovered = removeTrailingCommas(recovered);
      } else if (repair === 'escape_raw_control_chars_in_strings') {
        recovered = escapeRawControlChars(recovered);
      }
    }

    return recovered;
  }

  parse(text) {
    try {
      const parsed = JSON.parse(text);
      return this.validateParsed(parsed);
    } catch {
      try {
        const parsed = JSON.parse(this.applyRecovery(text));
        return this.validateParsed(parsed);
      } catch (recoveryError) {
        throw new ParserError('Unable to parse streaming JSON', recoveryError);
      }
    }
  }

  validateParsed(parsed) {
    const recovery = this.configStore.loadConfig('parser-recovery').value;
    const safeRepairs = Array.isArray(recovery.safe_repairs) ? recovery.safe_repairs : [];
    if (safeRepairs.length === 0 && Array.isArray(recovery.rules)) {
      return parsed;
    }
    if (Array.isArray(parsed) && safeRepairs.includes('unwrap_top_level_array')) {
      return parsed.map((value) => this.validateParsed(value));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ParserError('Streaming JSON must contain an object');
    }
    const protocolLineTypes = ['plan', 'message', 'await_results', 'done'];
    if (protocolLineTypes.includes(parsed.type)) {
      return parsed;
    }
    if (parsed.type === 'tool_call') {
      if (
        typeof parsed.id !== 'string' ||
        typeof parsed.tool !== 'string' ||
        !parsed.args ||
        typeof parsed.args !== 'object' ||
        Array.isArray(parsed.args)
      ) {
        throw new ParserError('Tool call requires id, tool, and args');
      }
      this.validateToolArgs(parsed.tool, parsed.args);
      return parsed;
    }
    if (typeof parsed.type !== 'string') {
      throw new ParserError('Streaming JSON object requires a type');
    }

    const validation = recovery.validation ?? {};
    if (validation.unknown_line_type === 'ignore_and_log' && !this.hasToolSchema(parsed.type)) {
      return undefined;
    }

    this.validateToolArgs(parsed.type, parsed);
    return parsed;
  }

  hasToolSchema(toolName) {
    try {
      this.configStore.loadJson(`tools/${toolName}.json`, this.configStore.configRoot);
      return true;
    } catch {
      return false;
    }
  }

  validateToolArgs(toolName, parsed) {
    const normalizedToolName = toolName.replace(/^functions\./, '');
    let tool;
    try {
      tool = this.configStore.loadJson(
        `tools/${normalizedToolName}.json`,
        this.configStore.configRoot
      ).value;
    } catch {
      throw new ParserError(`Unknown tool: ${normalizedToolName}`);
    }
    const schema = tool.parameters;
    if (!schema || typeof schema !== 'object') {
      throw new ParserError(`Tool schema is invalid: ${normalizedToolName}`);
    }

    const args = { ...parsed };
    if (parsed.type === normalizedToolName) {
      delete args.type;
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(args, key)) {
        throw new ParserError(`Missing required field: ${key}`);
      }
    }
    if (schema.additionalProperties === false) {
      const properties = schema.properties ?? {};
      for (const key of Object.keys(args)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          throw new ParserError(`Unknown argument: ${key}`);
        }
      }
    }
  }

  push(chunk) {
    if (typeof chunk !== 'string') {
      throw new TypeError('Streaming parser chunks must be strings');
    }
    this.buffer += chunk;
    const extracted = extractCompleteValues(this.buffer);
    this.buffer = extracted.remaining;
    const values = extracted.values.flatMap((value) => {
      const stream = this.configStore.loadConfig('parser-recovery').value.stream ?? {};
      if (
        typeof stream.max_object_bytes === 'number' &&
        Buffer.byteLength(value.text, 'utf8') > stream.max_object_bytes
      ) {
        throw new ParserError(`Streaming JSON object exceeds ${stream.max_object_bytes} bytes`);
      }
      const parsed = this.parse(value.text);
      if (parsed === undefined) {
        return [];
      }
      const recovery = this.configStore.loadConfig('parser-recovery').value;
      return Array.isArray(parsed) &&
        Array.isArray(recovery.safe_repairs) &&
        recovery.safe_repairs.includes('unwrap_top_level_array')
        ? parsed.filter((value) => value !== undefined)
        : [parsed];
    });
    return values;
  }

  finish({ stopReason } = {}) {
    const text = this.buffer.trim();
    this.buffer = '';
    if (!text) {
      return [];
    }
    const recovery = this.configStore.loadConfig('parser-recovery').value;
    const truncation = recovery.truncation ?? {};
    if (
      stopReason === 'stop_reason_max_tokens' &&
      Array.isArray(truncation.detect) &&
      truncation.detect.includes('stop_reason_max_tokens')
    ) {
      return [];
    }
    const parsed = this.parse(text);
    return parsed === undefined ? [] : [parsed];
  }
}

function removeTrailingCommas(text) {
  let inString = false;
  let escaped = false;
  let output = '';

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      output += character;
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
      output += character;
    } else if (character === ',') {
      let next = index + 1;
      while (/\s/.test(text[next] ?? '')) {
        next += 1;
      }
      if (text[next] === '}' || text[next] === ']') {
        continue;
      }
      output += character;
    } else {
      output += character;
    }
  }

  return output;
}

function escapeRawControlChars(text) {
  let inString = false;
  let escaped = false;
  let output = '';

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
        output += character;
      } else if (character === '\\') {
        escaped = true;
        output += character;
      } else if (character === '"') {
        inString = false;
        output += character;
      } else if (character.charCodeAt(0) < 32) {
        output += `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
      } else {
        output += character;
      }
    } else {
      if (character === '"') {
        inString = true;
      }
      output += character;
    }
  }

  return output;
}

module.exports = {
  ParserError,
  StreamingJsonParser,
  extractCompleteValues,
};
