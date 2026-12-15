import type { TscDiagnostic, ValidationSummary } from './validation.types';

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface PatchInput {
  sessionId: string;
  attempt: number;
  diagnostics: TscDiagnostic[];
  /** appDir-relative path → full file content */
  files: Record<string, string>;
  logs?: string;
}

export interface PatchProposal {
  /** appDir-relative path → full new content. Empty = no patch proposed. */
  files: Record<string, string>;
  rationale?: string;
  model?: string;
  usage?: LlmUsage;
}

export interface LlmProvider {
  readonly name: string;
  proposePatch(input: PatchInput): Promise<PatchProposal>;
}

export interface DiffEntry {
  path: string;
  existed: boolean;
  addedLines: number;
  removedLines: number;
  unified: string;
}

export interface RepairAttempt {
  attempt: number;
  diagnosticsBefore: number;
  diagnosticsAfter: number;
  valid: boolean;
  filesTouched: string[];
  diffs: DiffEntry[];
  rationale?: string;
  model?: string;
  usage?: LlmUsage;
  errorCode?: string;
  error?: string;
  durationMs: number;
}

export interface RepairResult {
  sessionId: string;
  success: boolean;
  attempts: RepairAttempt[];
  finalValidation: ValidationSummary;
  rolledBack: boolean;
  durationMs: number;
}

export interface RepairOptions {
  maxAttempts?: number;
  includeLogs?: boolean;
  rollbackOnFailure?: boolean;
}

export interface RepairSummary {
  success: boolean;
  attempts: number;
  rolledBack: boolean;
  finalValid: boolean;
  finalErrorCount: number;
  repairedAt: string;
  durationMs: number;
}