const { spawn } = require('node:child_process');
const path = require('node:path');

class NpmPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NpmPolicyError';
  }
}

function isExactPackage(packageSpec) {
  const atIndex = packageSpec.lastIndexOf('@');
  return atIndex > 0 && packageSpec.slice(atIndex + 1).length > 0;
}

class NpmInstaller {
  constructor({ configStore }) {
    this.configStore = configStore;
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
    if (policy.enabled !== true) {
      throw new NpmPolicyError('npm installs are disabled');
    }
    if (typeof policy.command !== 'string' || !Array.isArray(policy.args)) {
      throw new NpmPolicyError('npm command and args are required');
    }

    const sandbox = policy.sandbox ?? {};
    const cwdAllowlist = sandbox.cwdAllowlist;
    if (!Array.isArray(cwdAllowlist) || cwdAllowlist.length === 0) {
      throw new NpmPolicyError('npm sandbox cwdAllowlist is required');
    }
    const resolvedCwd = path.resolve(cwd);
    if (!cwdAllowlist.some((allowed) => resolvedCwd === path.resolve(allowed))) {
      throw new NpmPolicyError(`npm cwd is not allowed: ${resolvedCwd}`);
    }

    for (const packageSpec of packages) {
      this.validatePackage(packageSpec, policy);
    }

    const env = {};
    const envAllowlist = sandbox.envAllowlist ?? [];
    for (const name of envAllowlist) {
      if (typeof process.env[name] === 'string') {
        env[name] = process.env[name];
      }
    }

    return new Promise((resolve, reject) => {
      const child = spawn(policy.command, [...policy.args, ...packages], {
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

      if (typeof sandbox.timeoutMs === 'number') {
        setTimeout(() => child.kill(), sandbox.timeoutMs).unref();
      }
    });
  }
}

module.exports = {
  NpmInstaller,
  NpmPolicyError,
  isExactPackage,
};
