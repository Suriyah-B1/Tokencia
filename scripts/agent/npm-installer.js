const { spawn } = require('node:child_process');
const path = require('node:path');

class NpmPolicyError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'NpmPolicyError';
    this.code = code;
  }
}

function isExactPackage(packageSpec) {
  const atIndex = packageSpec.lastIndexOf('@');
  return atIndex > 0 && packageSpec.slice(atIndex + 1).length > 0;
}

class NpmInstaller {
  constructor({ configStore, spawnImpl = spawn }) {
    this.configStore = configStore;
    this.spawnImpl = spawnImpl;
  }

  loadPolicy() {
    const policy = this.configStore.loadConfig('npm-policy').value;
    if (!policy || typeof policy !== 'object') {
      throw new NpmPolicyError('npm-policy.json must contain an object');
    }
    return policy;
  }

  validatePackage(packageSpec, policy) {
    const pinning = policy.pinning ?? {};
    if (pinning.requireExact === true && !isExactPackage(packageSpec)) {
      throw new NpmPolicyError(`Package must be exact: ${packageSpec}`);
    }
    if (
      Array.isArray(pinning.allowedPackages) &&
      pinning.allowedPackages.length > 0 &&
      !pinning.allowedPackages.includes(packageSpec)
    ) {
      throw new NpmPolicyError(`Package is not allowed: ${packageSpec}`);
    }
  }

  install({ cwd, packages = [] }) {
    const policy = this.loadPolicy();
    if (policy.enabled === false) {
      throw new NpmPolicyError('npm installs are disabled');
    }

    const sandbox = policy.sandbox ?? {};
    const cwdAllowlist = sandbox.cwdAllowlist;
    const resolvedCwd = path.resolve(cwd);
    const allowed = Array.isArray(cwdAllowlist)
      ? cwdAllowlist.some((allowedCwd) => resolvedCwd === path.resolve(allowedCwd))
      : resolvedCwd === path.resolve(this.configStore.projectRoot);
    if (!allowed) {
      throw new NpmPolicyError(`npm cwd is not allowed: ${resolvedCwd}`);
    }

    const blocked = policy.blocked ?? {};
    for (const packageSpec of packages) {
      if (Object.prototype.hasOwnProperty.call(blocked, packageSpec)) {
        throw new NpmPolicyError(`Package is blocked: ${packageSpec}`, 'BLOCKED');
      }
    }

    const requiresApproval = policy.requires_approval;
    if (
      Array.isArray(requiresApproval) &&
      packages.some((packageSpec) => requiresApproval.includes(packageSpec))
    ) {
      return Promise.resolve(policy.queued_response ?? { ok: true, status: 'queued' });
    }

    const autoInstall = policy.auto_install;
    const defaultDecision = policy.default;
    if (
      Array.isArray(autoInstall) &&
      packages.some((packageSpec) => !autoInstall.includes(packageSpec)) &&
      defaultDecision === 'queue_for_approval'
    ) {
      return Promise.resolve(policy.queued_response ?? { ok: true, status: 'queued' });
    }

    for (const packageSpec of packages) {
      this.validatePackage(packageSpec, policy);
    }

    const runtimeCommand = policy.install?.runtime_command ?? policy.command;
    const commandParts =
      typeof runtimeCommand === 'string' ? runtimeCommand.split(/\s+/).filter(Boolean) : [];
    const command = policy.command ?? commandParts.shift();
    const args = Array.isArray(policy.args) ? policy.args : commandParts;
    if (!command || !Array.isArray(args)) {
      throw new NpmPolicyError('npm command and args are required');
    }

    const env = {};
    const envAllowlist = sandbox.envAllowlist ?? [];
    for (const name of envAllowlist) {
      if (typeof process.env[name] === 'string') {
        env[name] = process.env[name];
      }
    }

    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(command, [...args, ...packages], {
        cwd: resolvedCwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(
            Object.assign(new Error(stderr || stdout), {
              code,
              stdout,
              stderr,
            })
          );
        }
      });

      const timeoutMs =
        sandbox.timeoutMs ?? policy.install?.timeout_ms ?? sandbox.script_timeout_ms;
      let timedOut = false;
      if (typeof timeoutMs === 'number') {
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
          reject(
            Object.assign(new Error('npm install timed out'), {
              code: 'TIMEOUT',
            })
          );
        }, timeoutMs);
        timer.unref();
        child.on('close', () => clearTimeout(timer));
      }

      child.on('close', () => {
        if (timedOut) {
          return;
        }
      });
    });
  }
}

module.exports = {
  NpmInstaller,
  NpmPolicyError,
  isExactPackage,
};
