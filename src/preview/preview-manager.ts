import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

interface PreviewSession {
  userId: string;
  port: number;
  url: string;
  process: ChildProcess;
  workspacePath: string;
}

export class PreviewManager {
  private sessions = new Map<string, PreviewSession>();
  private nextPort = 8101;

  async startPreview(userId: string, workspacePath: string): Promise<string> {
    await this.ensureWorkspaceDependencies(workspacePath);

    const existing = this.sessions.get(userId);
    if (existing && existing.process.exitCode === null) {
      return existing.url;
    }

    const port = this.allocatePort();
    const url = `http://localhost:${port}`;

    console.log(`[Preview] Starting Expo Web for ${userId} on ${url}...`);

    await this.killProcessesOnPort(port);

    const projectRoot = path.resolve(workspacePath);
    const child = spawn(
      `npx expo start "${projectRoot}" --web --port ${port} --clear`,
      [],
      {
        cwd: workspacePath,
        shell: true,
        env: {
          ...process.env,
          BROWSER: 'none',
          EXPO_NO_TELEMETRY: '1',
          EXPO_NO_METRO_WORKSPACE_ROOT: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let outputLog = '';
    child.stdout?.on('data', (data) => {
      const msg = data.toString();
      outputLog += msg;
      console.log(`[Preview ${userId}]:`, msg.trim());
    });

    child.stderr?.on('data', (data) => {
      const msg = data.toString();
      outputLog += msg;
      console.error(`[Preview Error ${userId}]:`, msg.trim());
    });

    this.sessions.set(userId, { userId, port, url, process: child, workspacePath });

    await this.waitUntilReady(port, child, () => outputLog, 60_000);
    return url;
  }

  private async ensureWorkspaceDependencies(workspacePath: string): Promise<void> {
    const workspaceNodeModules = path.join(workspacePath, 'node_modules');
    const rootNodeModules = path.resolve(process.cwd(), 'node_modules');

    try {
      const stat = await fs.lstat(workspaceNodeModules);

      if (stat.isDirectory()) {
        return;
      }

      if (stat.isSymbolicLink()) {
        const [actualTarget, expectedTarget] = await Promise.all([
          fs.realpath(workspaceNodeModules),
          fs.realpath(rootNodeModules),
        ]);

        if (path.resolve(actualTarget) === path.resolve(expectedTarget)) {
          return;
        }
      }

      await fs.rm(workspaceNodeModules, { recursive: true, force: true });
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }

    await fs.symlink(rootNodeModules, workspaceNodeModules, 'junction');
  }

  private async killProcessesOnPort(port: number): Promise<void> {
    if (process.platform !== 'win32') {
      return;
    }

    const output = await new Promise<string>((resolve, reject) => {
      const netstat = spawn('netstat', ['-ano'], {
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';

      netstat.stdout?.on('data', (data) => {
        stdout += data.toString();
      });
      netstat.stderr?.on('data', (data) => {
        stderr += data.toString();
      });
      netstat.on('error', reject);
      netstat.on('close', (code) => {
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`netstat exited with code ${code}: ${stderr}`));
        }
      });
    });

    const pids = new Set(
      output
        .split(/\r?\n/)
        .filter((line) => line.includes(`:${port}`) && line.includes('LISTENING'))
        .map((line) => line.trim().split(/\s+/).pop())
        .filter((pid): pid is string => Boolean(pid))
    );

    await Promise.all(
      [...pids].map(
        (pid) =>
          new Promise<void>((resolve, reject) => {
            const taskkill = spawn(
              'taskkill',
              ['/pid', pid, '/T', '/F'],
              { shell: true, stdio: 'ignore' }
            );
            taskkill.on('error', reject);
            taskkill.on('close', (code) => {
              if (code === 0) {
                resolve();
              } else {
                reject(new Error(`taskkill exited with code ${code} for PID ${pid}`));
              }
            });
          })
      )
    );
  }

  private allocatePort(): number {
    const usedPorts = new Set(Array.from(this.sessions.values()).map((s) => s.port));
    while (usedPorts.has(this.nextPort)) {
      this.nextPort++;
    }
    const port = this.nextPort;
    this.nextPort++;
    return port;
  }

  private async waitUntilReady(
    port: number,
    child: ChildProcess,
    getLogs: () => string,
    timeoutMs: number
  ): Promise<void> {
    const statusUrl = `http://127.0.0.1:${port}/status`;
    const rootUrl = `http://127.0.0.1:${port}`;

    const start = Date.now();
    let lastError = '';

    while (Date.now() - start < timeoutMs) {
      if (child.exitCode !== null) {
        throw new Error(`Expo exited early (code ${child.exitCode}). Output:\n${getLogs()}`);
      }

      try {
        const res = await fetch(rootUrl, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const html = await res.text();
          const scriptMatch = html.match(/<script[^>]+src=["']([^"']+)["']/i);

          if (scriptMatch) {
            const bundleUrl = new URL(scriptMatch[1], rootUrl).toString();
            const bundleRes = await fetch(bundleUrl, {
              signal: AbortSignal.timeout(5000),
            });

            if (bundleRes.ok) {
              console.log(`[Preview] Web bundle confirmed on 127.0.0.1:${port}`);
              return;
            }

            lastError = `Bundle request returned ${bundleRes.status}`;
          } else {
            lastError = 'Metro HTML did not contain a script URL';
          }
        }
      } catch (err: any) {
        lastError = err?.message || String(err);
      }

      try {
        const res = await fetch(statusUrl, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const text = await res.text();
          if (!text.includes('packager-status:running')) {
            lastError = 'Metro status is not running';
          }
        }
      } catch (err: any) {
        lastError = err?.message || String(err);
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    throw new Error(
      `Preview not ready at 127.0.0.1:${port} within ${timeoutMs}ms. Last error: ${lastError}\nLogs:\n${getLogs()}`
    );
  }

  stopPreview(userId: string): void {
    const session = this.sessions.get(userId);
    if (!session) return;

    console.log(`[Preview] Stopping preview for ${userId}...`);
    const pid = session.process.pid;

    if (pid) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: true });
      } else {
        session.process.kill('SIGKILL');
      }
    }
    this.sessions.delete(userId);
  }

  stopAll(): void {
    for (const userId of Array.from(this.sessions.keys())) {
      this.stopPreview(userId);
    }
  }
}