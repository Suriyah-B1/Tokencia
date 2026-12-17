import { Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from './security';
import { ValidationService } from './validation.service';
import { AppError } from './errors';
import { RateLimitGuard } from './rate-limit.guard';

@UseGuards(AuthGuard, RateLimitGuard)
@Controller('sessions')
export class ValidationController {
  constructor(private readonly validation: ValidationService) {}

  @Post(':id/validate')
  @HttpCode(200)
  async validate(@Param('id') id: string, @Req() req: any) {
    if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
      throw new AppError('INVALID_SESSION_ID', 400, 'invalid session id');
    }
    const tenantId = req?.tenantId || 'default';
    return this.validation.validate(tenantId, id);
  }
}