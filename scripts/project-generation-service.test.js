const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  ValidationError,
  WorkspaceConflictError,
  createServer,
  generateWorkspace,
  normalizeRequest,
} = require('./project-generation-service');

function createStarter(root) {
  fs.mkdirSync(path.join(root, 'app'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'app.json'),
    JSON.stringify({
      expo: {
        name: 'Starter',
        slug: 'starter',
        ios: {},
        android: {},
      },
    })
  );
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'starter', version: '1.0.0' })
  );
  fs.writeFileSync(
    path.join(root, 'package-lock.json'),
    JSON.stringify({
      name: 'starter',
      lockfileVersion: 3,
      packages: { '': { name: 'starter' } },
    })
  );
  fs.writeFileSync(path.join(root, 'node_modules', 'marker.txt'), 'cached');
  fs.writeFileSync(path.join(root, 'app', 'index.js'), 'starter');
}

function createTestDirectories() {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'project-generation-service-'));
  const starterRoot = path.join(temporaryRoot, 'starter');
  const workspacesRoot = path.join(starterRoot, 'workspaces');
  const cacheRoot = path.join(starterRoot, '.workspace-cache');
  createStarter(starterRoot);
  return { temporaryRoot, starterRoot, workspacesRoot, cacheRoot };
}

test('normalizes endpoint metadata', () => {
  const request = normalizeRequest({
    sessionId: 'session-123',
    metadata: {
      appName: 'My App',
      slug: 'my-app',
      bundleIdentifier: 'com.example.myapp',
      packageIdentifier: 'com.example.myapp',
    },
  });

  assert.equal(request.sessionId, 'session-123');
  assert.equal(request.metadata.slug, 'my-app');
});

test('rejects invalid session IDs and metadata', () => {
  assert.throws(
    () =>
      normalizeRequest({
        sessionId: '../escape',
        metadata: {
          appName: 'My App',
          slug: 'my-app',
          bundleIdentifier: 'com.example.myapp',
          packageIdentifier: 'com.example.myapp',
        },
      }),
    ValidationError
  );
});

test('creates isolated workspaces with dynamic metadata and cached dependencies', () => {
  const { temporaryRoot, starterRoot, workspacesRoot, cacheRoot } = createTestDirectories();

  try {
    const first = generateWorkspace({
      sessionId: 'session-a',
      metadata: {
        appName: 'First App',
        slug: 'first-app',
        bundleIdentifier: 'com.example.first',
        packageIdentifier: 'com.example.first',
      },
      starterRoot,
      workspacesRoot,
      cacheRoot,
    });
    const second = generateWorkspace({
      sessionId: 'session-b',
      metadata: {
        appName: 'Second App',
        slug: 'second-app',
        bundleIdentifier: 'com.example.second',
        packageIdentifier: 'com.example.second',
      },
      starterRoot,
      workspacesRoot,
      cacheRoot,
    });

    assert.notEqual(first.workspacePath, second.workspacePath);
    assert.equal(fs.existsSync(path.join(first.workspacePath, 'app', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(first.workspacePath, 'node_modules')), true);

    const appConfig = JSON.parse(
      fs.readFileSync(path.join(first.workspacePath, 'app.json'), 'utf8')
    );
    assert.equal(appConfig.expo.name, 'First App');
    assert.equal(appConfig.expo.slug, 'first-app');
    assert.equal(appConfig.expo.scheme, 'first-app');
    assert.equal(appConfig.expo.ios.bundleIdentifier, 'com.example.first');
    assert.equal(appConfig.expo.android.package, 'com.example.first');

    const packageConfig = JSON.parse(
      fs.readFileSync(path.join(first.workspacePath, 'package.json'), 'utf8')
    );
    assert.equal(packageConfig.name, 'first-app');
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('returns an existing matching workspace and rejects conflicting metadata', () => {
  const { temporaryRoot, starterRoot, workspacesRoot, cacheRoot } = createTestDirectories();
  const metadata = {
    appName: 'My App',
    slug: 'my-app',
    bundleIdentifier: 'com.example.myapp',
    packageIdentifier: 'com.example.myapp',
  };

  try {
    const first = generateWorkspace({
      sessionId: 'session-a',
      metadata,
      starterRoot,
      workspacesRoot,
      cacheRoot,
    });
    const repeated = generateWorkspace({
      sessionId: 'session-a',
      metadata,
      starterRoot,
      workspacesRoot,
      cacheRoot,
    });

    assert.equal(repeated.workspacePath, first.workspacePath);
    assert.throws(
      () =>
        generateWorkspace({
          sessionId: 'session-a',
          metadata: { ...metadata, appName: 'Different App' },
          starterRoot,
          workspacesRoot,
          cacheRoot,
        }),
      WorkspaceConflictError
    );
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('serves workspace generation through the HTTP endpoint', async () => {
  const { temporaryRoot, starterRoot, workspacesRoot, cacheRoot } = createTestDirectories();
  const server = createServer({ starterRoot, workspacesRoot, cacheRoot });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const response = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          hostname: '127.0.0.1',
          port: address.port,
          path: '/api/workspaces',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            body += chunk;
          });
          response.on('end', () => {
            resolve({
              statusCode: response.statusCode,
              body: JSON.parse(body),
            });
          });
        }
      );
      request.on('error', reject);
      request.end(
        JSON.stringify({
          sessionId: 'api-session',
          appName: 'API App',
          slug: 'api-app',
          bundleIdentifier: 'com.example.api',
          packageIdentifier: 'com.example.api',
        })
      );
    });

    assert.equal(response.statusCode, 201);
    assert.equal(response.body.ready, true);
    assert.equal(response.body.workspaceId, 'api-session');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
