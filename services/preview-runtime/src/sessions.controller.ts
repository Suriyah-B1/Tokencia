import { Req, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import * as QRCode from 'qrcode';
import { SessionsService } from './sessions.service';
import { AuthGuard, signPreviewToken, verifyPreviewToken } from './security';
import { AppError } from './errors';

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
    return { sessionId: s.sessionId, status: s.status, previewUrl: s.previewUrl, expUrl: s.expUrl };
  }

  @Delete(':id')
  @HttpCode(200)
  async remove(@Param('id') id: string, @Req() req: any) {
    const tenantId = (req as any)?.tenantId || 'default';
    if (!(await this.sessions.remove(tenantId, id))) throw new NotFoundException('session not found');
    return { sessionId: id, status: 'stopped' };
  }

  private async view(s: any) {
    const token = signPreviewToken(s.sessionId);

    const expoUrl =
      s.expUrl?.startsWith('https://')
        ? s.expUrl.replace(/^https:/, 'exps:')
        : s.expUrl;

    let qrDataUrl = '';
    if (expoUrl) qrDataUrl = await QRCode.toDataURL(expoUrl, { width: 280 });

    return {
      sessionId: s.sessionId,
      status: s.status,
      previewUrl: s.previewUrl,
      expUrl: expoUrl,
      previewToken: token,
      qrDataUrl,
      error: s.error,
    };
  }
}
