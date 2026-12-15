import type { PreviewGateMode, PreviewValidationStatus, ValidationSummary } from './validation.types';

export interface PreviewGateDecision {
  status: PreviewValidationStatus;
  allowed: boolean;
  /** human-readable explanation — always set when allowed=false; may be set when allowed=true (unverified) */
  reason?: string;
}

/** Derive the validation status shown to clients from the last persisted summary. */
export function computePreviewValidationStatus(
  summary: ValidationSummary | undefined | null,
): PreviewValidationStatus {
  if (!summary) return 'unvalidated';
  if (summary.runnerError) return 'unverified';
  if (summary.errorCount > 0) return 'invalid';
  if (!summary.valid) return 'unverified';
  return 'valid';
}

/**
 * Gate policy:
 *  - hybrid (default): block on real type errors; allow (with status flag) when unvalidated
 *    or when the runner failed.
 *  - strict: block invalid AND unvalidated; still allow when the runner failed — an infra
 *    failure is not the user's fault.
 *  - permissive: never block; always report status.
 */
export function evaluatePreviewGate(
  summary: ValidationSummary | undefined | null,
  mode: PreviewGateMode,
): PreviewGateDecision {
  const status = computePreviewValidationStatus(summary);

  switch (status) {
    case 'valid':
      return { status, allowed: true };

    case 'unverified':
      return {
        status,
        allowed: true,
        reason: 'validation could not complete (runner error); preview allowed with warning',
      };

    case 'invalid': {
      if (mode === 'permissive') return { status, allowed: true };
      const count = summary!.errorCount;
      return {
        status,
        allowed: false,
        reason: `project has ${count} type error${count === 1 ? '' : 's'}`,
      };
    }

    case 'unvalidated':
      if (mode === 'strict') {
        return {
          status,
          allowed: false,
          reason: 'project has not been validated yet; call POST /sessions/:id/validate first',
        };
      }
      return { status, allowed: true };
  }
}