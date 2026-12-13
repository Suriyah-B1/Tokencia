#!/usr/bin/env node

const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createAgentEngine } = require('./agent/engine');

const PROJECT_ROOT = path.resolve(path.dirname(module.filename), '..');
const DEFAULT_WORKSPACES_ROOT = path.join(PROJECT_ROOT, 'workspaces');
const DEFAULT_CACHE_ROOT = path.join(PROJECT_ROOT, '.workspace-cache');
const MAX_REQUEST_BYTES = 64 * 1024;
const EXCLUDED_COPY_PATHS = new Set([
  '.git',
  '.expo',
  '.workspace-cache',
  'node_modules',
  'workspaces',
]);

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

class WorkspaceConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkspaceConflictError';
  }
}

function hashLockfile(lockfilePath) {
  const lockfile = fs.readFileSync(lockfilePath);
  return crypto.createHash('sha256').update(lockfile).digest('hex').slice(0, 16);
}

function assertString(value, fieldName, pattern, maxLength) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`${fieldName} is required`);
  }

  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new ValidationError(`${fieldName} must be ${maxLength} characters or fewer`);
  }
  if (pattern && !pattern.test(normalized)) {
    throw new ValidationError(`${fieldName} has an invalid format`);
  }

  return normalized;
}

function normalizeMetadata(input) {
  const metadata = input && typeof input === 'object' ? input : {};
  const appName =
    metadata.appName ?? metadata.name ?? metadata.app?.name ?? metadata.application?.name;
  const slug = metadata.slug ?? metadata.app?.slug ?? metadata.application?.slug;
  const bundleIdentifier =
    metadata.bundleIdentifier ??
    metadata.bundleId ??
    metadata.iosBundleIdentifier ??
    metadata.app?.bundleIdentifier ??
    metadata.app?.bundleId;
  const packageIdentifier =
    metadata.packageIdentifier ??
    metadata.packageId ??
    metadata.androidPackageIdentifier ??
    metadata.app?.packageIdentifier ??
    metadata.app?.packageId;

  return {
    appName: assertString(appName, 'appName', null, 80),
    slug: assertString(slug, 'slug', /^[a-z0-9][a-z0-9-]*$/, 80),
    bundleIdentifier: assertString(
      bundleIdentifier,
      'bundleIdentifier',
      /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)+$/,
      255
    ),
    packageIdentifier: assertString(
      packageIdentifier,
      'packageIdentifier',
      /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)+$/,
      255
    ),
  };
}

function normalizeRequest(body) {
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }

  const sessionId = assertString(
    body.sessionId,
    'sessionId',
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/,
    128
  );
  const metadata = normalizeMetadata(body.metadata ?? body.app ?? body);

  return { sessionId, metadata };
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function ensureCache({ starterRoot = PROJECT_ROOT, cacheRoot = DEFAULT_CACHE_ROOT } = {}) {
  const lockfilePath = path.join(starterRoot, 'package-lock.json');
  const packageJsonPath = path.join(starterRoot, 'package.json');
  const rootNodeModules = path.join(starterRoot, 'node_modules');

  if (!fs.existsSync(lockfilePath) || !fs.existsSync(packageJsonPath)) {
    throw new Error('Starter repository must contain package.json and package-lock.json');
  }

  const cacheKey = hashLockfile(lockfilePath);
  const cacheBase = path.join(cacheRoot, cacheKey);
  const manifestPath = path.join(cacheBase, '.cache.json');
  const cacheNodeModules = path.join(cacheBase, 'node_modules');

  if (fs.existsSync(cacheBase)) {
    try {
      const manifest = readJson(manifestPath);
      if (manifest.lockfileHash === cacheKey && fs.existsSync(cacheNodeModules)) {
        return { cacheKey, cacheBase, cacheNodeModules };
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }

  fs.rmSync(cacheBase, { recursive: true, force: true });
  fs.mkdirSync(cacheBase, { recursive: true });
  fs.copyFileSync(packageJsonPath, path.join(cacheBase, 'package.json'));
  fs.copyFileSync(lockfilePath, path.join(cacheBase, 'package-lock.json'));

  if (fs.existsSync(rootNodeModules)) {
    fs.symlinkSync(rootNodeModules, cacheNodeModules, 'junction');
  } else {
    const npmResult = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], {
      cwd: cacheBase,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (npmResult.status !== 0) {
      fs.rmSync(cacheBase, { recursive: true, force: true });
      throw new Error(
        `Unable to prepare dependency cache: ${npmResult.stderr || npmResult.stdout}`
      );
    }
  }

  writeJson(manifestPath, {
    lockfileHash: cacheKey,
    createdAt: new Date().toISOString(),
  });

  return { cacheKey, cacheBase, cacheNodeModules };
}

function copyStarter(starterRoot, destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(starterRoot)) {
    if (EXCLUDED_COPY_PATHS.has(entry)) {
      continue;
    }
    fs.cpSync(path.join(starterRoot, entry), path.join(destination, entry), {
      recursive: true,
      force: false,
    });
  }
}

function applyMetadata(workspacePath, metadata) {
  const appJsonPath = path.join(workspacePath, 'app.json');
  const packageJsonPath = path.join(workspacePath, 'package.json');
  const packageLockPath = path.join(workspacePath, 'package-lock.json');

  const appConfig = readJson(appJsonPath);
  appConfig.expo.name = metadata.appName;
  appConfig.expo.slug = metadata.slug;
  appConfig.expo.scheme = metadata.slug;
  appConfig.expo.ios = {
    ...(appConfig.expo.ios ?? {}),
    bundleIdentifier: metadata.bundleIdentifier,
  };
  appConfig.expo.android = {
    ...(appConfig.expo.android ?? {}),
    package: metadata.packageIdentifier,
  };
  writeJson(appJsonPath, appConfig);

  const packageConfig = readJson(packageJsonPath);
  packageConfig.name = metadata.slug;
  writeJson(packageJsonPath, packageConfig);

  if (fs.existsSync(packageLockPath)) {
    const packageLock = readJson(packageLockPath);
    packageLock.name = metadata.slug;
    if (packageLock.packages?.['']) {
      packageLock.packages[''].name = metadata.slug;
    }
    writeJson(packageLockPath, packageLock);
  }
}

function readWorkspaceManifest(workspacePath) {
  const manifestPath = path.join(workspacePath, '.workspace.json');
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  return readJson(manifestPath);
}

function metadataMatches(left, right) {
  return (
    left.appName === right.appName &&
    left.slug === right.slug &&
    left.bundleIdentifier === right.bundleIdentifier &&
    left.packageIdentifier === right.packageIdentifier
  );
}

function generateWorkspace({
  sessionId,
  metadata,
  starterRoot = PROJECT_ROOT,
  workspacesRoot = DEFAULT_WORKSPACES_ROOT,
  cacheRoot = DEFAULT_CACHE_ROOT,
}) {
  const normalizedSessionId = assertString(
    sessionId,
    'sessionId',
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/,
    128
  );
  const normalizedMetadata = normalizeMetadata(metadata);
  const cache = ensureCache({ starterRoot, cacheRoot });
  const workspacePath = path.join(workspacesRoot, normalizedSessionId);
  const temporaryPath = path.join(workspacesRoot, `.${normalizedSessionId}.${randomUUID()}.tmp`);

  fs.mkdirSync(workspacesRoot, { recursive: true });

  if (fs.existsSync(workspacePath)) {
    const existing = readWorkspaceManifest(workspacePath);
    if (
      existing &&
      existing.cacheKey === cache.cacheKey &&
      metadataMatches(existing.metadata, normalizedMetadata)
    ) {
      return {
        workspaceId: normalizedSessionId,
        workspacePath,
        cacheKey: cache.cacheKey,
        metadata: normalizedMetadata,
      };
    }
    throw new WorkspaceConflictError(
      `Workspace ${normalizedSessionId} already exists with different metadata`
    );
  }

  try {
    copyStarter(starterRoot, temporaryPath);
    applyMetadata(temporaryPath, normalizedMetadata);
    fs.symlinkSync(cache.cacheNodeModules, path.join(temporaryPath, 'node_modules'), 'junction');
    writeJson(path.join(temporaryPath, '.workspace.json'), {
      workspaceId: normalizedSessionId,
      cacheKey: cache.cacheKey,
      metadata: normalizedMetadata,
      createdAt: new Date().toISOString(),
    });
    fs.renameSync(temporaryPath, workspacePath);
  } catch (error) {
    fs.rmSync(temporaryPath, { recursive: true, force: true });
    if (error?.code === 'EEXIST' || error?.code === 'EPERM') {
      const existing = readWorkspaceManifest(workspacePath);
      if (
        existing &&
        existing.cacheKey === cache.cacheKey &&
        metadataMatches(existing.metadata, normalizedMetadata)
      ) {
        return {
          workspaceId: normalizedSessionId,
          workspacePath,
          cacheKey: cache.cacheKey,
          metadata: normalizedMetadata,
        };
      }
    }
    throw error;
  }

  return {
    workspaceId: normalizedSessionId,
    workspacePath,
    cacheKey: cache.cacheKey,
    metadata: normalizedMetadata,
  };
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
        reject(new ValidationError('Request body exceeds 64 KB'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new ValidationError('Request body must be valid JSON'));
      }
    });
  });
}

function createServer(options = {}) {
  ensureCache({
    starterRoot: options.starterRoot,
    cacheRoot: options.cacheRoot,
  });

  const agentEngine =
    options.agentEngine ??
    createAgentEngine({
      projectRoot: PROJECT_ROOT,
    });

  return http.createServer(async (request, response) => {
    const pathname = request.url?.split('?')[0];
    if (request.method === 'GET' && pathname?.startsWith('/admin/debug/llm')) {
      agentEngine.debugView.handle(request, response);
      return;
    }

    if (request.method !== 'POST' || pathname !== '/api/workspaces') {
      sendJson(response, 404, { error: 'Not found' });
      return;
    }

    try {
      const body = await readRequestBody(request);
      const requestData = normalizeRequest(body);
      const workspace = generateWorkspace({
        ...requestData,
        starterRoot: options.starterRoot,
        workspacesRoot: options.workspacesRoot,
        cacheRoot: options.cacheRoot,
      });
      sendJson(response, 201, {
        ready: true,
        ...workspace,
      });
    } catch (error) {
      if (error instanceof ValidationError) {
        sendJson(response, 400, { error: error.message });
      } else if (error instanceof WorkspaceConflictError) {
        sendJson(response, 409, { error: error.message });
      } else {
        sendJson(response, 500, {
          error: 'Workspace generation failed',
          details: error?.message ?? 'Unknown error',
        });
      }
    }
  });
}

function parseCliArguments(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) {
      continue;
    }
    const key = argument.slice(2);
    const value = argv[index + 1];
    if (value && !value.startsWith('--')) {
      args[key] = value;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function runCli(argv) {
  const command = argv[2];
  const args = parseCliArguments(argv.slice(3));

  if (command === 'prepare') {
    const cache = ensureCache();
    process.stdout.write(`${cache.cacheKey}\n`);
    return;
  }

  if (command === 'generate') {
    const workspace = generateWorkspace({
      sessionId: args['session-id'],
      metadata: {
        appName: args['app-name'],
        slug: args.slug,
        bundleIdentifier: args['bundle-id'],
        packageIdentifier: args['package-id'],
      },
    });
    process.stdout.write(`${JSON.stringify(workspace)}\n`);
    return;
  }

  if (command === 'serve') {
    const port = Number(args.port ?? process.env.PORT ?? 3001);
    const server = createServer();
    server.listen(port, () => {
      process.stdout.write(`Project generation service listening on ${port}\n`);
    });
    return;
  }

  throw new ValidationError('Usage: project-generation-service.js <prepare|generate|serve>');
}

if (require.main === module) {
  try {
    runCli(process.argv);
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  ValidationError,
  WorkspaceConflictError,
  applyMetadata,
  createServer,
  ensureCache,
  generateWorkspace,
  normalizeMetadata,
  normalizeRequest,
};
