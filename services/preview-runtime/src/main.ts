import 'dotenv/config';
// Telemetry MUST be imported before any library that will be auto-instrumented
// (Fastify, ioredis, http/fetch). Its top-level code registers the OTel SDK.
import './telemetry';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { config, isProd } from './config';
import { validateConfig } from './config.validator';
import { JsonLogger } from './json-logger';
import { requestIdHook } from './request-id';
import { shutdownTelemetry } from './telemetry';

async function bootstrap() {
  // Fail-fast: validate all required env BEFORE constructing any service.
  // Missing REDIS_URL (or other required keys in prod) must crash at boot,
  // not on the first request that touches LockService / RateLimitService.

  process.env.E2B_API_KEY = config.e2bApiKey;

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    {
      // Structured JSON logs in prod; Nest's pretty logger in dev.
      logger: isProd ? new JsonLogger() : undefined,
    },
  );

  // Install x-request-id echo + generation on the underlying Fastify instance.
  const fastify = app.getHttpAdapter().getInstance() as any;
  fastify.addHook('onRequest', requestIdHook);

  await app.listen(config.port, '0.0.0.0');
  console.log(`preview-runtime listening on http://localhost:${config.port}`);

  setupShutdown(app);
}

function setupShutdown(app: NestFastifyApplication) {
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      console.warn(`[shutdown] ${signal} received again — already shutting down`);
      return;
    }
    shuttingDown = true;
    const start = Date.now();
    console.log(
      `[shutdown] ${signal} received; draining in-flight requests (grace ${config.shutdownGraceMs}ms)`,
    );

    const closePromise = app
      .close()
      .then(() => {
        console.log(`[shutdown] drained in ${Date.now() - start}ms`);
      })
      .catch((e: any) => {
        console.error(`[shutdown] app.close() threw: ${e?.message || e}`);
      });

    const timeoutPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        console.error(
          `[shutdown] grace period ${config.shutdownGraceMs}ms exceeded; forcing exit`,
        );
        resolve();
      }, config.shutdownGraceMs);
    });

    await Promise.race([closePromise, timeoutPromise]);

    // Flush telemetry (spans/metrics). Best-effort with a 3s cap so a hung
    // collector cannot prevent shutdown.
    try {
      await Promise.race([
        shutdownTelemetry(),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    } catch (e: any) {
      console.error(`[shutdown] telemetry flush error: ${e?.message || e}`);
    }

    console.log('[shutdown] exit');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
  });

  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
    process.exitCode = 1;
    void shutdown('uncaughtException');
  });
}

bootstrap().catch((e) => {
  console.error('[bootstrap] failed:', e);
  process.exit(1);
});