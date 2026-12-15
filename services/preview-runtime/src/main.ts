import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { config } from './config';

async function bootstrap() {
  process.env.E2B_API_KEY = config.e2bApiKey;

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());

  // NOTE: we deliberately do NOT call app.enableShutdownHooks() — it registers
  // SIGTERM/SIGINT handlers that call app.close() without logging or timeout.
  // We install our own handler (setupShutdown) for full control. app.close()
  // still fires all OnModuleDestroy / OnApplicationShutdown hooks on providers.
  // SessionStore uses OnApplicationShutdown so Redis stays open until Fastify
  // has drained in-flight requests.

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

    // Race: Fastify's close() waits for in-flight requests; the timeout caps the wait.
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

    console.log('[shutdown] exit');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    // Per Node best practice: log, don't kill — a single rejected promise should not
    // take down all active sessions. Monitoring should alert on these.
    console.error('[unhandledRejection]', reason);
  });

  process.on('uncaughtException', (err) => {
    // An uncaught synchronous exception leaves the process in an undefined state.
    // Attempt graceful shutdown, then exit non-zero.
    console.error('[uncaughtException]', err);
    process.exitCode = 1;
    void shutdown('uncaughtException');
  });
}

bootstrap().catch((e) => {
  console.error('[bootstrap] failed:', e);
  process.exit(1);
});