import { Injectable, Logger } from '@nestjs/common';
import { Sandbox } from 'e2b';
import { SessionStore } from './session.store';
import { config } from './config';
import type { CleanupResult } from './cleanup.types';

const GONE_RE = /not found|404|already|expired|paused|killed|does not exist/i;

@Injectable()
export class CleanupProcessor {
  private readonly logger = new Logger(CleanupProcessor.name);

  constructor(private readonly store: SessionStore) {}

  async reconcile(): Promise<CleanupResult> {
    const started = Date.now();
    const tracked = await this.store.listTrackedSandboxes();
    const entries = Object.entries(tracked);

    let killed = 0;
    let untracked = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const [sessionId, sandboxId] of entries) {
      try {
        const session = await this.store.get(sessionId);
        const orphan = !session || session.status === 'stopped';

        if (!orphan) {
          skipped++;
          continue;
        }

        let killOk = true;
        try {
          const sbx = await Sandbox.connect(sandboxId, { apiKey: config.e2bApiKey });
          await sbx.kill();
          killed++;
        } catch (e: any) {
          const msg = String(e?.message || e);
          if (GONE_RE.test(msg)) {
            // Sandbox already dead — still untrack it below.
          } else {
            killOk = false;
            errors.push(`[${sessionId}] kill failed: ${msg.slice(0, 200)}`);
            this.logger.warn(`[${sessionId}] kill failed: ${msg}`);
          }
        }

        if (!killOk) continue;

        await this.store.untrackSandbox(sessionId);
        untracked++;
      } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 200);
        errors.push(`[${sessionId}] ${msg}`);
        this.logger.warn(`[${sessionId}] reconcile error: ${msg}`);
      }
    }

    // Purge expired session rows from Postgres (durable store).
    let expiredPurged = 0;
    try {
      expiredPurged = await this.store.purgeExpired();
    } catch (e: any) {
      const msg = String(e?.message || e).slice(0, 200);
      errors.push(`purgeExpired: ${msg}`);
      this.logger.warn(`purgeExpired failed: ${msg}`);
    }

    const durationMs = Date.now() - started;
    this.logger.log(
      `cleanup: checked=${entries.length} killed=${killed} untracked=${untracked} ` +
        `skipped=${skipped} expiredPurged=${expiredPurged} errors=${errors.length} ${durationMs}ms`,
    );

    return {
      checked: entries.length,
      killed,
      untracked,
      skipped,
      expiredPurged,
      errors,
      durationMs,
    };
  }
}