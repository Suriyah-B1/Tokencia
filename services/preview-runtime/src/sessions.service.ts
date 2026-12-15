import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Sandbox } from 'e2b';
import { SessionRecord, SessionStore } from './session.store';
import { config } from './config';
import { AppError } from './errors';
import { validateFiles } from './security';

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);
  private sandboxes = new Map<string, Sandbox>();

  constructor(private readonly store: SessionStore) {}

  async create(tenantId: string, files?: Record<string, string>, idempotencyKey?: string): Promise<SessionRecord> {
    if (idempotencyKey) {
      const existingId = await this.store.getIdempotency(tenantId, idempotencyKey);
      if (existingId) {
        const existing = await this.store.get(existingId);
        if (existing) return existing;
      }
    }

    if (files) validateFiles(files);

    const active = await this.store.countTenantSessions(tenantId);
    if (active >= config.maxSessionsPerTenant) {
      throw new AppError('QUOTA_EXCEEDED', 429, `Max ${config.maxSessionsPerTenant} concurrent sessions per tenant`);
    }

    const session: SessionRecord = {
      sessionId: randomUUID(),
      tenantId,
      previewUrl: '',
      status: 'starting',
      createdAt: Date.now(),
      idempotencyKey,
    };
    await this.store.set(session);
    await this.store.addTenantSession(tenantId, session.sessionId);
    if (idempotencyKey) await this.store.saveIdempotency(tenantId, idempotencyKey, session.sessionId);

    void this.provision(session.sessionId, files).catch(async (err) => {
      const msg = this.redact(String(err?.message || err)).slice(0, 1200);
      this.logger.error(`[${session.sessionId}] provision failed: ${msg}`);
      const cur = await this.store.get(session.sessionId);
      if (cur) {
        cur.status = 'failed';
        cur.error = msg;
        await this.store.set(cur);
      }
    });
    return session;
  }

  private redact(text: string): string {
    return text
      .replace(new RegExp(config.expoToken, 'g'), '[REDACTED_EXPO_TOKEN]')
      .replace(new RegExp(config.e2bApiKey, 'g'), '[REDACTED_E2B_KEY]');
  }

  private async provision(sessionId: string, files?: Record<string, string>) {
    this.logger.log(`[${sessionId}] creating sandbox from ${config.template}`);
    const sbx = await Sandbox.create(config.template, { apiKey: config.e2bApiKey, timeoutMs: 1800_000 });
    this.sandboxes.set(sessionId, sbx);

    const update = async (patch: Partial<SessionRecord>) => {
      const cur = await this.store.get(sessionId);
      if (cur) await this.store.set({ ...cur, ...patch });
    };
    await update({ sandboxId: sbx.sandboxId });
    await this.store.trackSandbox(sessionId, sbx.sandboxId);

    const run = async (cmd: string, timeoutMs = 120_000) => {
      const res = await sbx.commands.run(cmd, { timeoutMs });
      if (res.exitCode !== 0) {
        throw new Error(`command failed (${res.exitCode}): ${cmd}\n${res.stderr || res.stdout}`);
      }
      return res;
    };

    // Always scaffold a known-good TypeScript Expo app first, regardless of whether
    // caller-supplied files are present. The scaffold provides an SDK-aligned
    // package.json, tsconfig.json, and typescript — all required for validation.
    this.logger.log(`[${sessionId}] scaffolding expo app (blank-typescript)`);
    await run(
      `cd /home/user && rm -rf app && npx --yes create-expo-app@latest app --template blank-typescript --no-install`,
      300_000
    );

    // Overlay caller/AI files onto the scaffold, but never replace package.json —
    // the scaffold's dependency set is version-aligned with the Expo SDK.
    if (files && Object.keys(files).length > 0) {
      for (const [path, content] of Object.entries(files)) {
        if (path === 'package.json') continue;
        await sbx.files.write(`${config.appDir}/${path}`, content);
      }
    }

    this.logger.log(`[${sessionId}] installing dependencies`);
    await run(`cd ${config.appDir} && pnpm install --no-frozen-lockfile`, 300_000);

    // Install web preview dependencies so the same tunnel URL serves an
    // iframe-embeddable web app in a browser. expo install resolves
    // SDK-compatible versions of react-native-web, react-dom, and
    // @expo/metro-runtime automatically.
    this.logger.log(`[${sessionId}] installing web preview deps`);
    const webInstallStart = Date.now();
    await run(
      `cd ${config.appDir} && npx --yes expo install react-native-web react-dom @expo/metro-runtime`,
      300_000
    );
    this.logger.log(`[${sessionId}] web preview deps installed in ${Date.now() - webInstallStart}ms`);

    // Defense against silent failure: expo install can exit 0 even when a package
    // is not added (version mismatch warnings). If react-native-web is missing,
    // the tunnel URL will serve a "not supported" page — fail provision so the
    // caller gets a clear error rather than a broken iframe.
    const verify = await sbx.commands.run(
      `grep -q '"react-native-web"' ${config.appDir}/package.json && echo OK || echo MISSING`,
      { timeoutMs: 5_000 }
    );
    if (!(verify.stdout || '').includes('OK')) {
      throw new Error('expo install completed but react-native-web is missing from package.json');
    }

    this.logger.log(`[${sessionId}] starting expo tunnel`);
    await sbx.commands.run(
      `bash -lc 'export EXPO_NO_TELEMETRY=1 EXPO_TOKEN="${config.expoToken}"; cd ${config.appDir} && npx expo start --tunnel --port 8081 < /dev/null > /tmp/expo.log 2>&1'`,
      { background: true }
    );

    let expUrl = '';
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      const out = await sbx.commands.run('cat /tmp/expo.log 2>/dev/null || true', { timeoutMs: 10_000 });
      const log = this.redact((out.stdout || '').replace(/\x1b\[[0-9;]*m/g, ''));
      const m = log.match(/(?:exp:\/\/|exps:\/\/|https:\/\/[^\s'"]+\.on\.expo\.app)[^\s'"]*/);
      if (m) {
        expUrl = m[0].trim();
        break;
      }
      if (/CommandError|authentication failed|invalid.*token/i.test(log)) {
        throw new Error(`Expo tunnel error. Log tail:\n${log.slice(-1000)}`);
      }
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (!expUrl) {
      const tail = this.redact((await sbx.commands.run('tail -n 50 /tmp/expo.log || true', { timeoutMs: 10_000 })).stdout || '');
      throw new Error(`Expo tunnel URL not found. Log tail:\n${tail}`);
    }

    this.logger.log(`[${sessionId}] ready: ${expUrl}`);
    await update({ status: 'ready', expUrl, previewUrl: expUrl });
  }

  async getStatus(tenantId: string, id: string) {
    const s = await this.store.get(id);
    if (!s || s.tenantId !== tenantId) return null;
    return s;
  }

  async remove(tenantId: string, id: string) {
    const s = await this.store.get(id);
    if (!s || s.tenantId !== tenantId) return false;
    try {
      const sbx = this.sandboxes.get(id);
      if (sbx) await sbx.kill();
      else if (s.sandboxId) {
        const re = await Sandbox.connect(s.sandboxId, { apiKey: config.e2bApiKey });
        await re.kill();
      }
    } catch (e: any) {
      this.logger.warn(`sandbox kill failed: ${e?.message}`);
    }
    this.sandboxes.delete(id);
    await this.store.untrackSandbox(id);
    await this.store.removeTenantSession(tenantId, id);
    await this.store.delete(id);
    return true;
  }
}