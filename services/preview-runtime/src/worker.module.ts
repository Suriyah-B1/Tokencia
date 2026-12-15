import { Module } from '@nestjs/common';
import { SessionStore } from './session.store';
import { CleanupProcessor } from './cleanup.processor';
import { CleanupWorker } from './cleanup.worker';

@Module({
  providers: [SessionStore, CleanupProcessor, CleanupWorker],
})
export class WorkerModule {}