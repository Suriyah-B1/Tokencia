import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Sandbox } from 'e2b';
import { SessionStore } from './session.store';
import { config } from './config';

const GONE_RE = /not found|404|already|expired|paused|killed|does not exist/i;

@Injectable()
export class ReconcilerService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly logger = new Logger(ReconcilerService.name);

  constructor(private readonly store: SessionStore) {}

  onModuleInit() {
    if (config.cleanupMode !== 'reconciler') {
      this.logger.log(
        `cleanupMode='${config.cleanupMode}' — in-process reconciler disabled ` +
        `(BullMQ worker process handles cleanup)`,
      );
      return;
    }

    const intervalMs = config.cleanupIntervalSeconds * 1000;
    this.timer = setInterval(
      () => void this.reap().catch((e) => this.logger.warn(e?.message || e)),
      intervalMs,
    );
    this.logger.log(`reconciler started (interval=${config.cleanupIntervalSeconds}s)`);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.logger.log('reconciler stopped');
    }
  }

  private async reap() {
    const tracked = await this.store.listTrackedSandboxes();
    for (const [sessionId, sandboxId] of Object.entries(tracked)) {
      let session: any;
      try {
        session = await this.store.get(sessionId);
      } catch (e: any) {
        this.logger.warn(`[${sessionId}] store.get failed during reap: ${e?.message || e}`);
        continue;
      }

      const orphan = !session || session.status === 'stopped';
      if (!orphan) continue;

      try {
        const sbx = await Sandbox.connect(sandboxId, { apiKey: config.e2bApiKey });
        await sbx.kill();
        this.logger.log(`Reaped orphan sandbox ${sandboxId} (session ${sessionId})`);
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (GONE_RE.test(msg)) {
          this.logger.debug(`Orphan sandbox ${sandboxId} already gone: ${msg}`);
        } else {
          this.logger.warn(`Orphan kill failed for ${sandboxId}: ${msg}`);
          continue;
        }
      }

      try {
        await this.store.untrackSandbox(sessionId);
        await this.store.delete(sessionId);
      } catch (e: any) {
        this.logger.warn(`[${sessionId}] untrack/delete failed: ${e?.message || e}`);
      }
    }
  }
}