import { Req, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import * as QRCode from 'qrcode';
import { SessionsService } from './sessions.service';
import { AuthGuard, signPreviewToken, verifyPreviewToken } from './security';
import { AppError } from './errors';
import { config } from './config';
import { evaluatePreviewGate } from './preview-gate';
import type { SessionRecord } from './session.store';

@UseGuards(AuthGuard)
@Controller('sessions')
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Post()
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
    if (!gate.allowed) {
      throw new AppError(
        'PREVIEW_BLOCKED',
        409,
        gate.reason || 'preview is blocked until type errors are fixed',
        false,
        { validationStatus: gate.status, validation: s.lastValidation ?? null }
      );
    }

    return {
      sessionId: s.sessionId,
      status: s.status,
      previewUrl: s.previewUrl,
      expUrl: s.expUrl,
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

    let previewUrl: string | null = s.previewUrl || '';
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
      error: s.error,
    };
  }
}