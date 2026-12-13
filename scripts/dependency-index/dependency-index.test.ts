import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createDependencyIndex } from './index';

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('dependency index', () => {
  it('indexes imports, routes, native bridges, FTS symbols, and impact edges', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    await index.indexProject();

    expect(index.getDependencies('app/index.tsx')).toEqual(
      expect.arrayContaining([
        { path: 'components/Button.tsx', type: 'imports' },
        { path: 'node_modules/react-native/index.js', type: 'imports' },
        {
          path: 'android/app/src/main/java/com/example/HabitModule.kt',
          type: 'native_bridge',
        },
      ])
    );
    expect(index.getDependencies('app/details.tsx')).toEqual(
      expect.arrayContaining([{ path: 'components/Button.tsx', type: 'imports' }])
    );
    expect(index.getDependents('components/Button.tsx')).toEqual(
      expect.arrayContaining([{ path: 'app/index.tsx', type: 'importedBy' }])
    );
    expect(index.getDependents('android/app/src/main/java/com/example/HabitModule.kt')).toEqual(
      expect.arrayContaining([{ path: 'app/index.tsx', type: 'native_bridge' }])
    );
    expect(index.getDependencies('ios/HabitModule.swift')).toEqual(
      expect.arrayContaining([
        {
          path: 'ios/HabitModule-Bridging-Header.h',
          type: 'objc_bridge',
        },
      ])
    );
    expect(index.getDependents('ios/HabitModule-Bridging-Header.h')).toEqual(
      expect.arrayContaining([
        {
          path: 'ios/HabitModule.swift',
          type: 'objc_bridge',
        },
      ])
    );

    const impact = index.impactAnalysis('components/Button.tsx');
    expect(impact.transitiveDependents).toEqual(
      expect.arrayContaining([{ path: 'app/index.tsx', type: 'importedBy' }])
    );
    expect(impact.affectedFiles).toContain('app/index.tsx');

    expect(index.searchSymbols('Button')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'components/Button.tsx', symbol: 'Button' }),
      ])
    );
    expect(index.searchSymbols('HabitModule')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'android/app/src/main/java/com/example/HabitModule.kt',
          symbol: 'HabitModule',
        }),
      ])
    );
    expect(index.getFile('app/index.tsx')?.symbols).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'route', name: '/' })])
    );

    await index.close();
  });

  it('reparses changed files and patches edges incrementally', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    await index.indexProject();

    const buttonPath = path.join(root, 'components', 'Button.tsx');
    const original = fs.readFileSync(buttonPath, 'utf8');
    expect(await index.syncFile('components/Button.tsx')).toBe(false);

    fs.writeFileSync(
      buttonPath,
      `${original}\nexport function NewButton() { return null; }\n`,
      'utf8'
    );
    expect(await index.syncFile('components/Button.tsx')).toBe(true);
    expect(index.searchSymbols('NewButton')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'components/Button.tsx', symbol: 'NewButton' }),
      ])
    );

    await index.removeFile('components/Button.tsx');
    expect(index.getDependents('components/Button.tsx')).toEqual([]);
    await index.close();
  });

  it('watches changed files and reports watcher errors', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    const watcher = await index.watch();
    const buttonPath = path.join(root, 'components', 'Button.tsx');
    fs.appendFileSync(buttonPath, '\nexport function WatchedButton() { return null; }\n', 'utf8');

    await waitFor(() => index.searchSymbols('WatchedButton').length > 0);
    expect(index.getWatchError()).toBeUndefined();
    await watcher.close();
    await index.close();
  });

  it('keeps malformed source in the index after a parse failure', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    const malformedPath = path.join(root, 'app', 'malformed.tsx');
    writeFile(malformedPath, 'export function Broken(');

    expect(await index.syncFile('app/malformed.tsx')).toBe(true);
    expect(index.getFile('app/malformed.tsx')).toBeDefined();
    await index.close();
  });

  it('deletes a file and its graph edges', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    await index.indexProject();

    await index.removeFile('components/Button.tsx');

    expect(index.getFile('components/Button.tsx')).toBeUndefined();
    expect(index.getDependents('components/Button.tsx')).toEqual([]);
    expect(index.getDependencies('app/index.tsx')).not.toEqual(
      expect.arrayContaining([{ path: 'components/Button.tsx', type: 'imports' }])
    );
    await index.close();
  });

  it('resyncs a renamed file and updates import edges', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    await index.indexProject();

    const oldPath = path.join(root, 'components', 'Button.tsx');
    const newPath = path.join(root, 'components', 'Primary.tsx');
    fs.renameSync(oldPath, newPath);
    await index.removeFile('components/Button.tsx');
    expect(await index.syncFile('components/Primary.tsx')).toBe(true);

    const appPath = path.join(root, 'app', 'index.tsx');
    fs.writeFileSync(
      appPath,
      fs.readFileSync(appPath, 'utf8').replace('@/components/Button', '@/components/Primary'),
      'utf8'
    );
    expect(await index.syncFile('app/index.tsx')).toBe(true);

    expect(index.getFile('components/Button.tsx')).toBeUndefined();
    expect(index.getFile('components/Primary.tsx')).toBeDefined();
    expect(index.getDependencies('app/index.tsx')).toEqual(
      expect.arrayContaining([{ path: 'components/Primary.tsx', type: 'imports' }])
    );
    await index.close();
  });

  it('resyncs only when the file hash changes', async () => {
    const root = createSampleExpoApp();
    const index = await createDependencyIndex({ root, dbPath: ':memory:' });
    await index.indexProject();
    const buttonPath = path.join(root, 'components', 'Button.tsx');

    expect(await index.syncFile('components/Button.tsx')).toBe(false);
    fs.appendFileSync(buttonPath, '\nexport function ResyncedButton() { return null; }\n', 'utf8');
    expect(await index.syncFile('components/Button.tsx')).toBe(true);
    expect(await index.syncFile('components/Button.tsx')).toBe(false);
    expect(index.searchSymbols('ResyncedButton')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'components/Button.tsx', symbol: 'ResyncedButton' }),
      ])
    );
    await index.close();
  });
});

function createSampleExpoApp(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-index-'));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, 'app'), { recursive: true });
  fs.mkdirSync(path.join(root, 'components'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ios'), { recursive: true });
  fs.mkdirSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'example'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(root, 'node_modules', 'react-native'), { recursive: true });

  writeFile(
    path.join(root, 'app', 'index.tsx'),
    `
import { Button } from '@/components/Button';
import { NativeModules } from 'react-native';

const habitModule = NativeModules.HabitModule;

export default function Home() {
  return <Button />;
}
`
  );
  writeFile(
    path.join(root, 'app', 'details.tsx'),
    `
import { Button } from '../components/Button';
export function Details() { return <Button />; }
`
  );
  writeFile(
    path.join(root, 'components', 'Button.tsx'),
    `
export function Button() { return null; }
`
  );
  writeFile(
    path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'example', 'HabitModule.kt'),
    `
@ReactModule(name = "HabitModule")
class HabitModule : ReactContextBaseJavaModule()
`
  );
  writeFile(
    path.join(root, 'ios', 'HabitModule.swift'),
    `
import React
@objc(HabitModule)
class HabitModule: NSObject, RCTBridgeModule {}
`
  );
  writeFile(
    path.join(root, 'ios', 'HabitModule-Bridging-Header.h'),
    `
#import "React/RCTBridgeModule.h"
@interface HabitModule : NSObject
@end
`
  );
  writeFile(
    path.join(root, 'node_modules', 'react-native', 'package.json'),
    JSON.stringify({ name: 'react-native', main: 'index.js' })
  );
  writeFile(path.join(root, 'node_modules', 'react-native', 'index.js'), 'module.exports = {};');
  writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['./*'],
        },
      },
    })
  );
  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'sample-expo',
      dependencies: {
        'react-native': '0.85.3',
      },
    })
  );
  return root;
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for dependency index watcher');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
