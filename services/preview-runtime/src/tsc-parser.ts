import { config } from './config';

export type DiagnosticSeverity = 'error' | 'warning';

export interface TscDiagnostic {
  file: string;        // path relative to appDir; '' for project-level diagnostics
  line: number;        // 1-based; 0 for project-level diagnostics
  column: number;      // 1-based; 0 for project-level diagnostics
  code: string;        // e.g. "TS2322"
  codeNumber: number;  // e.g. 2322
  message: string;
  severity: DiagnosticSeverity;
}

const MAX_DIAGNOSTICS = 200;
const MAX_MESSAGE_LENGTH = 1000;
const APP_PREFIX = `${config.appDir}/`;

// "src/App.tsx(12,5): error TS2322: Type 'string' is not assignable to type 'number'."
const FILE_DIAG_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.*)$/;
// "error TS5058: The specified path does not exist: 'tsconfig.json'." (no location)
const GLOBAL_DIAG_RE = /^(error|warning)\s+(TS\d+):\s+(.*)$/;

function normalizeFile(raw: string): string {
  const f = raw.trim();
  return f.startsWith(APP_PREFIX) ? f.slice(APP_PREFIX.length) : f;
}

function clampMessage(msg: string): string {
  const m = msg.trim();
  return m.length > MAX_MESSAGE_LENGTH ? `${m.slice(0, MAX_MESSAGE_LENGTH)}…` : m;
}

/** Parses `tsc --noEmit --pretty false` output into structured diagnostics. */
export function parseTscDiagnostics(raw: string): TscDiagnostic[] {
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  const out: TscDiagnostic[] = [];
  const seen = new Set<string>();

  const push = (d: TscDiagnostic) => {
    if (out.length >= MAX_DIAGNOSTICS) return;
    const key = `${d.file}:${d.line}:${d.column}:${d.code}:${d.message.slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const m = line.match(FILE_DIAG_RE);
    if (m) {
      push({
        file: normalizeFile(m[1]),
        line: Number(m[2]),
        column: Number(m[3]),
        code: m[5],
        codeNumber: Number(m[5].replace(/^TS/, '')),
        message: clampMessage(m[6]),
        severity: m[4] === 'warning' ? 'warning' : 'error',
      });
      continue;
    }

    const g = line.match(GLOBAL_DIAG_RE);
    if (g) {
      push({
        file: '',
        line: 0,
        column: 0,
        code: g[2],
        codeNumber: Number(g[2].replace(/^TS/, '')),
        message: clampMessage(g[3]),
        severity: g[1] === 'warning' ? 'warning' : 'error',
      });
    }
  }

  return out;
}