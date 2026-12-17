import { Req, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import * as QRCode from 'qrcode';
import { SessionsService } from './sessions.service';
import { AuthGuard, signPreviewToken, verifyPreviewToken } from './security';
import { AppError } from './errors';
import { config } from './config';
import { evaluatePreviewGate } from './preview-gate';
import type { SessionRecord } from './session.store';
import { RateLimitGuard } from './rate-limit.guard';
import { RateLimit } from './rate-limit.decorator';

type WebPreviewReason = 'validation_blocked' | 'no_preview_url' | 'non_https_url' | null;

interface WebPreviewState {
  available: boolean;
  url: string | null;
  reason: WebPreviewReason;
}

@UseGuards(AuthGuard, RateLimitGuard)
@Controller('sessions')
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Post()
  @RateLimit('session_create')
  async create(@Body() body: { files?: Record<string, string>; idempotencyKey?: string }, @Query() _q: any, @Req() req: any) {
    const tenantId = (req as any)?.tenantId || 'default';
    const s = await this.sessions.create(tenantId, body?.files, body?.idempotencyKey);
    return this.view(s);
  }

  @Get(':id/status')
  async status(@Param('id') id: string, @Req() req: any) {
    const tenantId = (req as any)?.tenantId || 'default';
    const s = await this.sessions.getStatus(tenantId, id);
    if (!s) throw new NotFoundException('session not found');
    return this.view(s);
  }

  @Get(':id/preview')
  async preview(@Param('id') id: string, @Query('token') token: string, @Req() req: any) {
    const tenantId = (req as any)?.tenantId || 'default';
    verifyPreviewToken(id, token);
    const s = await this.sessions.getStatus(tenantId, id);
    if (!s) throw new NotFoundException('session not found');

    const gate = evaluatePreviewGate(s.lastValidation, config.previewGateMode);
    const web = this.computeWebPreview(s.previewUrl, gate.allowed);

    if (!gate.allowed) {
      throw new AppError(
        'PREVIEW_BLOCKED',
        409,
        gate.reason || 'preview is blocked until type errors are fixed',
        false,
        {
          validationStatus: gate.status,
          validation: s.lastValidation ?? null,
          webPreviewAvailable: web.available,
          webPreviewUrl: web.url,
          webPreviewReason: web.reason,
        }
      );
    }

    return {
      sessionId: s.sessionId,
      status: s.status,
      previewUrl: this.trimUrl(s.previewUrl),
      expUrl: s.expUrl,
      webPreviewAvailable: web.available,
      webPreviewUrl: web.url,
      webPreviewReason: web.reason,
      validationStatus: gate.status,
    };
  }

  @Delete(':id')
  @HttpCode(200)
  async remove(@Param('id') id: string, @Req() req: any) {
    const tenantId = (req as any)?.tenantId || 'default';
    if (!(await this.sessions.remove(tenantId, id))) throw new NotFoundException('session not found');
    return { sessionId: id, status: 'stopped' };
  }

  private async view(s: SessionRecord) {
    const gate = evaluatePreviewGate(s.lastValidation, config.previewGateMode);

    const rawPreviewUrl = this.trimUrl(s.previewUrl);
    const web = this.computeWebPreview(s.previewUrl, gate.allowed);

    let previewUrl: string | null = rawPreviewUrl;
    let expUrl: string | undefined = s.expUrl;
    let previewToken: string | null = signPreviewToken(s.sessionId);
    let qrDataUrl = '';

    if (expUrl?.startsWith('https://')) expUrl = expUrl.replace(/^https:/, 'exps:');

    if (!gate.allowed) {
      // Preview surfaces are withheld until the gate passes.
      previewUrl = null;
      expUrl = undefined;
      previewToken = null;
    } else if (expUrl) {
      qrDataUrl = await QRCode.toDataURL(expUrl, { width: 280 });
    }

    return {
      sessionId: s.sessionId,
      status: s.status,
      previewAvailable: gate.allowed,
      validationStatus: gate.status,
      validation: s.lastValidation ?? null,
      lastRepair: s.lastRepair ?? null,
      previewUrl,
      expUrl,
      previewToken,
      qrDataUrl,
      webPreviewAvailable: web.available,
      webPreviewUrl: web.url,
      webPreviewReason: web.reason,
      error: s.error,
    };
  }

  private trimUrl(url: unknown): string {
    return typeof url === 'string' ? url.trim() : '';
  }

  /**
   * Compute the web-preview state for the given raw previewUrl and gate decision.
   * - iframe-safe URLs must be https:// (exp://, exps://, http:// are excluded)
   * - blocked when the validation gate is closed, even if the URL is https
   * - `reason` is null when available; otherwise explains why it's not
   */
  private computeWebPreview(rawUrl: unknown, gateAllowed: boolean): WebPreviewState {
    const url = this.trimUrl(rawUrl);
    if (!gateAllowed) {
      return { available: false, url: null, reason: 'validation_blocked' };
    }
    if (!url) {
      return { available: false, url: null, reason: 'no_preview_url' };
    }
    if (!url.startsWith('https://')) {
      return { available: false, url: null, reason: 'non_https_url' };
    }
    return { available: true, url, reason: null };
  }
}