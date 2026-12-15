import type { PreviewGateMode, PreviewValidationStatus, ValidationSummary } from './validation.types';
import { previewGateDecisions } from './observability';

export interface PreviewGateDecision {
  status: PreviewValidationStatus;
  allowed: boolean;
  reason?: string;
}

export function computePreviewValidationStatus(
  summary: ValidationSummary | undefined | null,
): PreviewValidationStatus {
  if (!summary) return 'unvalidated';
  if (summary.runnerError) return 'unverified';
  if (summary.errorCount > 0) return 'invalid';
  if (!summary.valid) return 'unverified';
  return 'valid';
}

export function evaluatePreviewGate(
  summary: ValidationSummary | undefined | null,
  mode: PreviewGateMode,
): PreviewGateDecision {
  const decision = evaluatePreviewGateInner(summary, mode);
  previewGateDecisions.add(1, {
    status: decision.status,
    allowed: decision.allowed ? 'true' : 'false',
  });
  return decision;
}

function evaluatePreviewGateInner(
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