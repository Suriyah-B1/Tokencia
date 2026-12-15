require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const { Sandbox } = require('e2b');

(async () => {
  const sbx = await Sandbox.create(process.env.E2B_TEMPLATE || 'expo-preview-v1', {
    apiKey: process.env.E2B_API_KEY,
  });
  console.log('sandbox:', sbx.sandboxId);

  const cmds = [
    ['node', 'node --version'],
    ['pnpm', 'pnpm --version 2>&1 || echo MISSING'],
    ['ls /home/user', 'ls -la /home/user 2>&1'],
    ['ls appDir', 'ls -la /home/user/app 2>&1 || echo MISSING'],
    ['tsconfig exists', 'test -f /home/user/app/tsconfig.json && echo YES || echo NO'],
    ['package.json exists', 'test -f /home/user/app/package.json && echo YES || echo NO'],
    ['tsc local', 'cd /home/user/app 2>/dev/null && pnpm exec tsc --version 2>&1 || echo "NO LOCAL TSC"'],
    ['tsc bin file', 'ls /home/user/app/node_modules/.bin/tsc 2>&1 || echo MISSING'],
    ['tsconfig head', 'cat /home/user/app/tsconfig.json 2>&1 | head -30'],
  ];
  for (const [label, cmd] of cmds) {
    try {
      const r = await sbx.commands.run(cmd, { timeoutMs: 20000 });
      console.log(`\n--- ${label} [exit=${r.exitCode}] ---`);
      if (r.stdout) console.log(r.stdout.trim());
      if (r.stderr) console.log('STDERR:', r.stderr.trim());
    } catch (e) {
      console.log(`\n--- ${label} [ERR] ---\n${String(e)}`);
    }
  }
  await sbx.kill();
})().catch(e => { console.error(e); process.exit(1); });