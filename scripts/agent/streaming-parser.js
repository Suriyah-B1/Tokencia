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
    const rules = Array.isArray(recovery.rules) ? recovery.rules : [];
    let recovered = text;

    for (const rule of rules) {
      if (typeof rule.pattern !== 'string' || typeof rule.replacement !== 'string') {
        throw new ParserError('Parser recovery rules must define pattern and replacement');
      }
      recovered = recovered.replace(new RegExp(rule.pattern, rule.flags ?? 'g'), rule.replacement);
    }

    return recovered;
  }

  parse(text) {
    try {
      return JSON.parse(text);
    } catch {
      try {
        return JSON.parse(this.applyRecovery(text));
      } catch (recoveryError) {
        throw new ParserError('Unable to parse streaming JSON', recoveryError);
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
    return extracted.values.map((value) => this.parse(value.text));
  }

  finish() {
    const text = this.buffer.trim();
    this.buffer = '';
    if (!text) {
      return [];
    }
    return [this.parse(text)];
  }
}

module.exports = {
  ParserError,
  StreamingJsonParser,
  extractCompleteValues,
};
