import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';
import { SessionStore } from './session.store';
import { SessionRepository } from './session.repository';
import { ReconcilerService } from './reconciler.service';
import { HealthController } from './health.controller';
import { LogsController } from './logs.controller';
import { LogsService } from './logs.service';
import { ValidationController } from './validation.controller';
import { ValidationService } from './validation.service';
import { RateLimitService } from './rate-limit.service';
import { RateLimitGuard } from './rate-limit.guard';
import { TokenBudgetService } from './token-budget.service';
import { RepairController } from './repair.controller';
import { RepairService } from './repair.service';
import { LockService } from './lock.service';
import { LLM_PROVIDER, GroqLlmProvider } from './llm-provider';
import { StartupChecksService } from './startup-checks.service';
import { DatabaseService } from './database.service';
import { ApiKeyService } from './api-key.service';
import { config } from './config';
import { AppError } from './errors';

@Catch()
export class GlobalErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();

    if (exception instanceof AppError) {
      const error: Record<string, unknown> = {
        code: exception.code,
        message: exception.message,
        retryable: exception.retryable,
      };
      if (exception.details !== undefined) error.details = exception.details;
      return res.status(exception.status).send({ error });
    }

    if (exception instanceof HttpException) {
      return res.status(exception.getStatus()).send({
        error: { code: 'HTTP_ERROR', message: exception.message, retryable: false },
      });
    }

    return res.status(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error', retryable: true },
    });
  }
}

@Module({
  controllers: [
    SessionsController,
    LogsController,
    HealthController,
    ValidationController,
    RepairController,
  ],
  providers: [
    DatabaseService,
    SessionRepository,
    ApiKeyService,
    SessionStore,
    SessionsService,
    LogsService,
    ReconcilerService,
    ValidationService,
    RepairService,
    LockService,
    StartupChecksService,
    RateLimitService,
    RateLimitGuard,
    TokenBudgetService,
    { provide: LLM_PROVIDER, useFactory: () => new GroqLlmProvider(config) },
    { provide: APP_FILTER, useClass: GlobalErrorFilter },
  ],
})
export class AppModule {}