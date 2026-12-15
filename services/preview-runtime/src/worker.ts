import 'dotenv/config';
import './telemetry';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';
import { config, isProd } from './config';
import { JsonLogger } from './json-logger';
import { shutdownTelemetry } from './telemetry';

async function bootstrap() {
  process.env.E2B_API_KEY = config.e2bApiKey;

  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: isProd ? new JsonLogger() : undefined,
  });

  console.log(`preview-runtime cleanup worker started (mode=${config.cleanupMode})`);

  setupShutdown(app);
}

function setupShutdown(app: any) {
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const start = Date.now();
    console.log(`[shutdown] ${signal} received`);

    try {
      await Promise.race([
        app.close(),
        new Promise<void>((r) => setTimeout(r, config.shutdownGraceMs)),
      ]);
      console.log(`[shutdown] drained in ${Date.now() - start}ms`);
    } catch (e: any) {
      console.error(`[shutdown] close error: ${e?.message || e}`);
    }

    try {
      await Promise.race([
        shutdownTelemetry(),
        new Promise<void>((r) => setTimeout(r, 3_000)),
      ]);
    } catch {}

    console.log('[shutdown] exit');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
  });
}

bootstrap().catch((e) => {
  console.error('[bootstrap] failed:', e);
  process.exit(1);
});