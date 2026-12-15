import { config } from './config';

export type ErrorType = 'metro' | 'typescript' | 'runtime' | 'expo' | 'syntax' | 'unknown';
export type ErrorSeverity = 'error' | 'warning';

export interface StructuredError {
  type: ErrorType;
  severity: ErrorSeverity;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  raw: string;
}

const MAX_LINE_LENGTH = 4000;
const MAX_ERRORS = 50;
const APP_PREFIX = `${config.appDir}/`;

/** Strips ANSI CSI, OSC, and unsafe control characters. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/** Redacts service secrets and common token formats before returning logs. */
export function redactSecrets(text: string): string {
  const secrets = [config.e2bApiKey, config.expoToken].filter(Boolean);
  let out = text;
  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/e2b_[A-Za-z0-9_-]{12,}/g, '[REDACTED_E2B_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/(EXPO_TOKEN=)[^\s'"]+/g, '$1[REDACTED]');
}

function normalizePath(file?: string): string | undefined {
  if (!file) return undefined;
  return file.startsWith(APP_PREFIX) ? file.slice(APP_PREFIX.length) : file;
}

function capLine(line: string): string {
  return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}?[truncated]` : line;
}

/** Parses single-line and multi-line Metro/Babel/TS/RN errors. */
export function parseLogErrors(rawLog: string): StructuredError[] {
  const clean = redactSecrets(stripAnsi(rawLog));
  const lines = clean.split(/\r?\n/);
  const errors: StructuredError[] = [];
  const seen = new Set<string>();

  const push = (err: StructuredError) => {
    if (errors.length >= MAX_ERRORS) return;
    const key = `${err.type}:${err.file || ''}:${err.line || ''}:${err.message.slice(0, 160)}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push(err);
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = capLine(lines[i]);
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // 1) File:line:col ? TS/Babel/Metro syntax or type error
    const fileMatch = trimmed.match(/^(.+?\.(?:tsx?|jsx?|json|mjs|cjs)):(\d+):(\d+)\s*[-?:]?\s*(.*)$/);
    if (fileMatch) {
      push({
        type: /TS\d+|TypeScript|tsc/i.test(trimmed) ? 'typescript' : 'metro',
        severity: 'error',
        message: fileMatch[4] || trimmed,
        file: normalizePath(fileMatch[1]),
        line: Number(fileMatch[2]),
        column: Number(fileMatch[3]),
        raw,
      });
      continue;
    }

    // 2) Metro module resolution errors (multi-line block)
    const resolveMatch = trimmed.match(/Unable to resolve module (.+?) from ([^\s:]+):?/);
    if (resolveMatch) {
      const next = lines[i + 1]?.trim() || '';
      const detail =
        next && !/^.+?\.(?:tsx?|jsx?|json):\d+:\d+/.test(next) && !/^(?:Error|ERROR):/.test(next)
          ? next
          : '';
      push({
        type: 'metro',
        severity: 'error',
        message: `${trimmed}${detail ? ` — ${detail}` : ''}`.slice(0, 1000),
        file: normalizePath(resolveMatch[2]),
        raw,
      });
      continue;
    }

    // 3) Explicit SyntaxError / Runtime stack headers
    const syntaxMatch = trimmed.match(/^(?:SyntaxError|BabelError|TransformError):\s*(.*)$/i);
    if (syntaxMatch) {
      push({ type: 'syntax', severity: 'error', message: syntaxMatch[1] || trimmed, raw });
      continue;
    }

    const runtimeMatch = trimmed.match(/^(?:TypeError|ReferenceError|RangeError|Error|ERROR):\s*(.*)$/);
    if (runtimeMatch) {
      push({ type: 'runtime', severity: 'error', message: runtimeMatch[1] || trimmed, raw });
      continue;
    }

    // 4) Expo CLI / CommandError
    if (/^CommandError:/i.test(trimmed)) {
      push({ type: 'expo', severity: 'error', message: trimmed.slice(0, 1000), raw });
      continue;
    }

    // 5) Warnings
    if (/^(?:WARN|Warning)\b/i.test(trimmed)) {
      push({ type: 'unknown', severity: 'warning', message: trimmed.slice(0, 1000), raw });
    }
  }

  return errors;
}
