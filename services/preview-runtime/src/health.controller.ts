import { Controller, Get, Res } from '@nestjs/common';
import { SessionStore } from './session.store';
import { config } from './config';

@Controller()
export class HealthController {
  constructor(private readonly store: SessionStore) {}

  @Get('health')
  health() {
    return { status: 'ok', uptime: process.uptime(), template: config.template };
  }

  @Get('ready')
  async ready(@Res() res: any) {
    const ok = await this.store.ping();
    res.status(ok ? 200 : 503).send({ status: ok ? 'ready' : 'not_ready' });
  }
}
