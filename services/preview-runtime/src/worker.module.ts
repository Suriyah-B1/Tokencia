import { Module } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { SessionRepository } from './session.repository';
import { SessionStore } from './session.store';
import { CleanupProcessor } from './cleanup.processor';
import { CleanupWorker } from './cleanup.worker';

@Module({
  providers: [
    DatabaseService,
    SessionRepository,
    SessionStore,
    CleanupProcessor,
    CleanupWorker,
  ],
})
export class WorkerModule {}