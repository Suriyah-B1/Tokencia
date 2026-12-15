import { SessionsController } from './sessions.controller';
import { signPreviewToken } from './security';
import { config } from './config';
import type { SessionRecord } from './session.store';
import type { ValidationSummary } from './validation.types';

const SID = '11111111-1111-4111-8111-111111111111';
const PREVIEW = 'https://x.on.expo.app';

const makeSummary = (p: Partial<ValidationSummary> = {}): ValidationSummary => ({
  valid: true, exitCode: 0, errorCount: 0, warningCount: 0, runnerError: false,
  truncated: false, diagnostics: [], diagnosticsTruncated: false,
  validatedAt: '2026-01-01T00:00:00.000Z', durationMs: 100,
  ...p,
});

const makeSession = (p: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId: SID,
  tenantId: 't1',
  previewUrl: PREVIEW,
  status: 'ready',
  createdAt: 0,
  sandboxId: 'sbx-1',
  expUrl: PREVIEW,
  ...p,
});

describe('SessionsController preview gate', () => {
  let sessions: { getStatus: jest.Mock; create: jest.Mock; remove: jest.Mock };
  let ctrl: SessionsController;
  const originalMode = config.previewGateMode;

  beforeEach(() => {
    sessions = { getStatus: jest.fn(), create: jest.fn(), remove: jest.fn() };
    ctrl = new SessionsController(sessions as any);
    config.previewGateMode = 'hybrid';
  });

  afterEach(() => {
    config.previewGateMode = originalMode;
  });

  const tok = () => signPreviewToken(SID);
  const req = { tenantId: 't1' };

  describe('GET /sessions/:id/preview', () => {
    it('returns preview URL when validation is clean', async () => {
      sessions.getStatus.mockResolvedValue(makeSession({ lastValidation: makeSummary() }));
      const r = await ctrl.preview(SID, tok(), req);
      expect(r).toMatchObject({ sessionId: SID, previewUrl: PREVIEW, validationStatus: 'valid' });
    });

    it('409 PREVIEW_BLOCKED when session has type errors (hybrid)', async () => {
      sessions.getStatus.mockResolvedValue(makeSession({
        lastValidation: makeSummary({ valid: false, exitCode: 2, errorCount: 1 }),
      }));
      await expect(ctrl.preview(SID, tok(), req)).rejects.toMatchObject({
        code: 'PREVIEW_BLOCKED',
        status: 409,
        details: { validationStatus: 'invalid' },
      });
    });

    it('allows preview when never validated (hybrid)', async () => {
      sessions.getStatus.mockResolvedValue(makeSession());
      const r = await ctrl.preview(SID, tok(), req);
      expect(r.validationStatus).toBe('unvalidated');
    });

    it('allows preview on runner error (infra failure)', async () => {
      sessions.getStatus.mockResolvedValue(makeSession({
        lastValidation: makeSummary({ valid: false, exitCode: 1, runnerError: true }),
      }));
      const r = await ctrl.preview(SID, tok(), req);
      expect(r.validationStatus).toBe('unverified');
    });

    it('strict mode blocks unvalidated sessions', async () => {
      config.previewGateMode = 'strict';
      sessions.getStatus.mockResolvedValue(makeSession());
      await expect(ctrl.preview(SID, tok(), req)).rejects.toMatchObject({ code: 'PREVIEW_BLOCKED' });
    });

    it('permissive mode allows invalid sessions', async () => {
      config.previewGateMode = 'permissive';
      sessions.getStatus.mockResolvedValue(makeSession({
        lastValidation: makeSummary({ valid: false, exitCode: 2, errorCount: 3 }),
      }));
      const r = await ctrl.preview(SID, tok(), req);
      expect(r.validationStatus).toBe('invalid');
      expect(r.previewUrl).toBe(PREVIEW);
    });
  });

  describe('session view', () => {
    const view = (s: SessionRecord) => (ctrl as any).view(s);

    it('hides preview surfaces when blocked', async () => {
      const v = await view(makeSession({
        lastValidation: makeSummary({ valid: false, exitCode: 2, errorCount: 2 }),
      }));
      expect(v.previewAvailable).toBe(false);
      expect(v.validationStatus).toBe('invalid');
      expect(v.previewUrl).toBeNull();
      expect(v.previewToken).toBeNull();
      expect(v.qrDataUrl).toBe('');
      expect(v.expUrl).toBeUndefined();
    });

    it('returns preview surfaces when valid', async () => {
      const v = await view(makeSession({ lastValidation: makeSummary() }));
      expect(v.previewAvailable).toBe(true);
      expect(v.validationStatus).toBe('valid');
      expect(v.previewUrl).toBe(PREVIEW);
      expect(typeof v.previewToken).toBe('string');
      expect(v.qrDataUrl.startsWith('data:image/png')).toBe(true);
    });

    it('allows unvalidated sessions in hybrid and exposes null validation', async () => {
      const v = await view(makeSession());
      expect(v.previewAvailable).toBe(true);
      expect(v.validationStatus).toBe('unvalidated');
      expect(v.validation).toBeNull();
    });
  });
});