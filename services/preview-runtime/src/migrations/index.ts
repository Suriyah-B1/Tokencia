import { migration001, Migration } from './001_initial';

export type { Migration };

export const migrations: Migration[] = [migration001];

export const LATEST_VERSION = migrations[migrations.length - 1].version;