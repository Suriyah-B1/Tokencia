// Shared types for the validation pipeline. Leaf module — imports nothing from the app
// so that session.store.ts, validation.service.ts and the controller can reference these
// without creating import cycles.

export type DiagnosticSeverity = 'error' | 'warning';

export interface TscDiagnostic {
  /** Path relative to the app dir (config.appDir prefix stripped). '' for project-level diagnostics. */
  file: string;
  /** 1-based line. 0 for project-level diagnostics. */
  line: number;
  /** 1-based column. 0 for project-level diagnostics. */
  column: number;
  /** e.g. "TS2322" */
  code: string;
  /** e.g. 2322 */
  codeNumber: number;
  message: string;
  severity: DiagnosticSeverity;
}

/** Compact, persistable snapshot of the last validation run for a session. */
export interface ValidationSummary {
  valid: boolean;
  exitCode: number;
  errorCount: number;
  warningCount: number;
  /** true when the runner itself failed (non-zero exit, no parseable tsc diagnostics) */
  runnerError: boolean;
  /** stdout/stderr was capped during this run */
  truncated: boolean;
  /** Up to MAX_PERSISTED_DIAGNOSTICS entries (see validation.service.ts) */
  diagnostics: TscDiagnostic[];
  /** true when diagnostics were capped for storage */
  diagnosticsTruncated: boolean;
  /** ISO 8601 */
  validatedAt: string;
  durationMs: number;
}

export type PreviewValidationStatus = 'valid' | 'invalid' | 'unverified' | 'unvalidated';
export type PreviewGateMode = 'hybrid' | 'strict' | 'permissive';