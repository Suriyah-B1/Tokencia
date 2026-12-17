import { migration001, Migration } from './001_initial';
import { migration002 } from './002_token_usage';

export type { Migration };

export const migrations: Migration[] = [migration001, migration002];

export const LATEST_VERSION = migrations[migrations.length - 1].version;