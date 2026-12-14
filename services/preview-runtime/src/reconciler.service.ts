import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Sandbox } from 'e2b';
import { SessionStore } from './session.store';
import { config } from './config';

@Injectable()
export class ReconcilerService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly logger = new Logger(ReconcilerService.name);

  constructor(private readonly store: SessionStore) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.reap().catch((e) => this.logger.warn(e.message)), 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async reap() {
    const tracked = await this.store.listTrackedSandboxes();
    for (const [sessionId, sandboxId] of Object.entries(tracked)) {
      const s = await this.store.get(sessionId);
      if (s) continue;
      try {
        const sbx = await Sandbox.connect(sandboxId, { apiKey: config.e2bApiKey });
        await sbx.kill();
        this.logger.log(`Reaped orphan sandbox ${sandboxId}`);
      } catch (e: any) {
        this.logger.warn(`Orphan kill failed for ${sandboxId}: ${e?.message || e}`);
      }
      await this.store.untrackSandbox(sessionId);
      await this.store.delete(sessionId);
    }
  }
}
