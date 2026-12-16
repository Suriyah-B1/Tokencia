import 'dotenv/config';
import { config } from './config';
import { DatabaseService } from './database.service';
import { ApiKeyService } from './api-key.service';

const USAGE = `
Usage:
  pnpm keys create --tenant <tenant-id> --name <name> [--created-by <who>] [--notes <text>]
  pnpm keys list [--tenant <tenant-id>]
  pnpm keys revoke --prefix <tks_...> | --id <uuid>

Examples:
  pnpm keys create --tenant demo --name "dev machine"
  pnpm keys list --tenant demo
  pnpm keys revoke --prefix tks_a1b2c3d4e5f67890
`;

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = 'true';
      }
    }
  }
  return flags;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') {
    console.log(USAGE.trim());
    process.exit(0);
  }

  if (!config.databaseUrl) {
    console.error('DATABASE_URL is required for key management');
    process.exit(1);
  }

  const db = new DatabaseService();
  const svc = new ApiKeyService(db);
  const flags = parseFlags(rest);

  try {
    if (cmd === 'create') {
      const tenantId = flags.tenant;
      const name = flags.name;
      if (!tenantId || !name) {
        console.error('Missing --tenant or --name');
        console.error(USAGE.trim());
        process.exit(1);
      }
      const result = await svc.createKey({
        tenantId,
        name,
        createdBy: flags['created-by'],
        notes: flags.notes,
      });
      console.log('');
      console.log('API key created — save it now. It will not be shown again.');
      console.log('');
      console.log(`  id:        ${result.id}`);
      console.log(`  prefix:    ${result.prefix}`);
      console.log(`  tenant:    ${tenantId}`);
      console.log(`  name:      ${name}`);
      console.log('');
      console.log(`  full key:  ${result.fullKey}`);
      console.log('');
      console.log(`Use it as:  x-api-key: ${result.fullKey}`);
      console.log('');
    } else if (cmd === 'list') {
      const keys = await svc.listKeys(flags.tenant);
      if (keys.length === 0) {
        console.log('No keys.');
        return;
      }
      for (const k of keys) {
        const status = k.revoked_at ? 'REVOKED' : 'active';
        const lastUsed = k.last_used_at ? String(k.last_used_at) : 'never';
        console.log(
          `${k.key_prefix}  tenant=${k.tenant_id}  name="${k.name}"  ${status}  lastUsed=${lastUsed}`,
        );
      }
    } else if (cmd === 'revoke') {
      if (!flags.prefix && !flags.id) {
        console.error('Missing --prefix or --id');
        process.exit(1);
      }
      const ok = await svc.revokeKey({
        prefix: flags.prefix,
        id: flags.id,
      });
      if (!ok) {
        console.error('No matching active key found');
        process.exit(1);
      }
      console.log('Key revoked');
    } else {
      console.error(`Unknown command: ${cmd}`);
      console.error(USAGE.trim());
      process.exit(1);
    }
  } finally {
    await db.onApplicationShutdown();
  }
}

main().catch((e) => {
  console.error(`[keys] failed: ${e?.message || e}`);
  process.exit(1);
});