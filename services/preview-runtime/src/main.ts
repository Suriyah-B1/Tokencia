import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { config } from './config';

async function bootstrap() {
  process.env.E2B_API_KEY = config.e2bApiKey;

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());
  app.enableShutdownHooks();

  await app.listen(config.port, '0.0.0.0');
  console.log(`preview-runtime listening on http://localhost:${config.port}`);
}
bootstrap();
