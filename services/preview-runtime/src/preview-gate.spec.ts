import { computePreviewValidationStatus, evaluatePreviewGate } from './preview-gate';
import type { ValidationSummary } from './validation.types';

const base: ValidationSummary = {
  valid: true, exitCode: 0, errorCount: 0, warningCount: 0, runnerError: false,
  truncated: false, diagnostics: [], diagnosticsTruncated: false,
  validatedAt: '2026-01-01T00:00:00.000Z', durationMs: 10,
};

describe('preview-gate', () => {
  describe('computePreviewValidationStatus', () => {
    it('unvalidated when no summary', () => {
      expect(computePreviewValidationStatus(undefined)).toBe('unvalidated');
      expect(computePreviewValidationStatus(null)).toBe('unvalidated');
    });
    it('valid', () => expect(computePreviewValidationStatus(base)).toBe('valid'));
    it('unverified when runnerError', () =>
      expect(computePreviewValidationStatus({ ...base, valid: false, exitCode: 1, runnerError: true })).toBe('unverified'));
    it('invalid when errors', () =>
      expect(computePreviewValidationStatus({ ...base, valid: false, exitCode: 2, errorCount: 3 })).toBe('invalid'));
    it('unverified when non-zero exit without parsed errors', () =>
      expect(computePreviewValidationStatus({ ...base, valid: false, exitCode: 2, errorCount: 0, runnerError: false })).toBe('unverified'));
    it('valid wins over warnings', () =>
      expect(computePreviewValidationStatus({ ...base, warningCount: 2 })).toBe('valid'));
  });

  describe('evaluatePreviewGate', () => {
    const invalid = { ...base, valid: false, exitCode: 2, errorCount: 2 };
    const unverified = { ...base, valid: false, exitCode: 1, runnerError: true };

    it('hybrid allows valid', () => {
      expect(evaluatePreviewGate(base, 'hybrid')).toEqual({ status: 'valid', allowed: true });
    });
    it('hybrid blocks invalid', () => {
      const d = evaluatePreviewGate(invalid, 'hybrid');
      expect(d).toMatchObject({ status: 'invalid', allowed: false });
      expect(d.reason).toMatch(/2 type errors/);
    });
    it('hybrid allows unvalidated', () => {
      expect(evaluatePreviewGate(undefined, 'hybrid')).toEqual({ status: 'unvalidated', allowed: true });
    });
    it('hybrid allows unverified', () => {
      expect(evaluatePreviewGate(unverified, 'hybrid')).toMatchObject({ status: 'unverified', allowed: true });
    });
    it('strict blocks unvalidated', () => {
      expect(evaluatePreviewGate(undefined, 'strict')).toMatchObject({ status: 'unvalidated', allowed: false });
    });
    it('strict blocks invalid', () => {
      expect(evaluatePreviewGate(invalid, 'strict')).toMatchObject({ status: 'invalid', allowed: false });
    });
    it('strict still allows unverified (infra failure is not the user\u2019s fault)', () => {
      expect(evaluatePreviewGate(unverified, 'strict')).toMatchObject({ status: 'unverified', allowed: true });
    });
    it('permissive allows invalid', () => {
      expect(evaluatePreviewGate(invalid, 'permissive')).toMatchObject({ status: 'invalid', allowed: true });
    });
    it('single error gets singular reason', () => {
      const d = evaluatePreviewGate({ ...base, valid: false, exitCode: 2, errorCount: 1 }, 'hybrid');
      expect(d.reason).toMatch(/1 type error$/);
    });
  });
});