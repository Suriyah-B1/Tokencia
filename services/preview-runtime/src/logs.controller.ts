import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from './security';
import { LogsService } from './logs.service';
import { AppError } from './errors';
import { RateLimitGuard } from './rate-limit.guard';

@UseGuards(AuthGuard, RateLimitGuard)
@Controller('sessions')
export class LogsController {
  constructor(private readonly logs: LogsService) {}

  @Get(':id/logs')
  async getLogs(
    @Param('id') id: string,
    @Query('tail') tail?: string,
    @Query('sinceLine') sinceLine?: string,
    @Req() req?: any
  ) {
    if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
      throw new AppError('INVALID_SESSION_ID', 400, 'invalid session id');
    }
    const tenantId = req?.tenantId || 'default';
    return this.logs.getLogs(tenantId, id, tail, sinceLine);
  }
}