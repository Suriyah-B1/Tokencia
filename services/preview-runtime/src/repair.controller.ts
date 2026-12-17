import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from './security';
import { RepairService } from './repair.service';
import { AppError } from './errors';
import type { RepairOptions } from './repair.types';
import { RateLimitGuard } from './rate-limit.guard';
import { RateLimit } from './rate-limit.decorator';

@UseGuards(AuthGuard, RateLimitGuard)
@Controller('sessions')
export class RepairController {
  constructor(private readonly repair: RepairService) {}

  @Post(':id/repair')
  @HttpCode(200)
  @RateLimit('repair')
  async repairSession(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
      throw new AppError('INVALID_SESSION_ID', 400, 'invalid session id');
    }

    const tenantId = req?.tenantId || 'default';
    const options: RepairOptions = {};

    if (body && typeof body === 'object') {
      if (body.maxAttempts !== undefined) {
        const n = Number(body.maxAttempts);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
          throw new AppError('INVALID_REPAIR_OPTIONS', 400, 'maxAttempts must be a positive integer');
        }
        options.maxAttempts = n;
      }

      if (body.includeLogs !== undefined) {
        if (typeof body.includeLogs !== 'boolean') {
          throw new AppError('INVALID_REPAIR_OPTIONS', 400, 'includeLogs must be boolean');
        }
        options.includeLogs = body.includeLogs;
      }

      if (body.rollbackOnFailure !== undefined) {
        if (typeof body.rollbackOnFailure !== 'boolean') {
          throw new AppError('INVALID_REPAIR_OPTIONS', 400, 'rollbackOnFailure must be boolean');
        }
        options.rollbackOnFailure = body.rollbackOnFailure;
      }
    }

    return this.repair.repair(tenantId, id, options);
  }
}