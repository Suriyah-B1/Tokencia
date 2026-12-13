import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createDependencyIndex } from './index';
import { profileSnapshot, resetProfile } from './sqlite-store';

const FILE_COUNT = 1000;
const SCALE_COUNTS = [100, 500, 1000];
const QUERY_ITERATIONS = 100;
const RSS_SAMPLE_MS = 5;
const random = seededRandom(20261213);
const REAL_REPO_NAME = 'expo/expo';
const REAL_REPO_COMMIT = '2745b4326105bd1c35b479c7de2afe7b97a4e9cc';
const REAL_REPO_URL = 'https://github.com/expo/expo.git';
const MAX_REAL_REPO_FILES = 5000;
const REAL_REPO_EXCLUSIONS = [
  '.git',
  '.expo',
  '.workspace-cache',
  'coverage',
  'logs',
  'node_modules',
  'workspaces',
];

type CorpusFile = { relativePath: string; content: string; lineCount: number };
type Percentiles = { p50: number; p95: number };
type ProfileResult = ReturnType<typeof profileSnapshot>;
type ProfileStage = keyof ProfileResult['totals'];
type ScaleProfileResult = {
  fileCount: number;
  profile: ProfileResult;
};

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(values: T[]): T {
  return values[Math.floor(random() * values.length)];
}

function createCorpus(): CorpusFile[] {
  const files: CorpusFile[] = [];
  const nativeModules = Array.from({ length: 40 }, (_, index) => `HabitModule${index}`);
  const aliases = ['@/components', '@/hooks', '@/services', '@/constants'];

  for (let index = 0; index < FILE_COUNT; index += 1) {
    const kind = index % 10;
    const extension =
      kind === 0
        ? '.swift'
        : kind === 1
          ? '.kt'
          : kind === 2
            ? '.m'
            : kind === 3
              ? '.h'
              : kind < 7
                ? '.tsx'
                : kind === 7
                  ? '.tsx'
                  : kind === 8
                    ? '.js'
                    : '.tsx';
    const folder =
      extension === '.swift' || extension === '.m' || extension === '.h'
        ? 'ios'
        : extension === '.kt'
          ? 'android'
          : index % 4 === 0
            ? 'app'
            : index % 4 === 1
              ? 'components'
              : index % 4 === 2
                ? 'hooks'
                : 'services';
    const fileName =
      extension === '.h'
        ? `Bridge${index}-Bridging-Header.h`
        : extension === '.m'
          ? `Bridge${index}.m`
          : extension === '.swift'
            ? `Native${index}.swift`
            : extension === '.kt'
              ? `Native${index}.kt`
              : `screen-${index}${extension}`;
    const relativePath = `${folder}/${fileName}`;
    const content = createFileContent(index, extension, nativeModules, aliases);
    files.push({ relativePath, content, lineCount: content.split('\n').length });
  }
  return files;
}

function createFileContent(
  index: number,
  extension: string,
  nativeModules: string[],
  aliases: string[]
) {
  const importCount =
    index % 10 === 0 ? 8 + Math.floor(random() * 5) : 1 + Math.floor(random() * 4);
  const imports = Array.from({ length: importCount }, (_, offset) => {
    const target = (index + offset * 37 + 1) % FILE_COUNT;
    const pattern = (index + offset) % 3;
    if (pattern === 0) {
      return `import { Screen${target} } from './screen-${target}';`;
    }
    if (pattern === 1) {
      return `import { Screen${target} } from '${pick(aliases)}/screen-${target}';`;
    }
    return `import { NativeModules } from 'react-native';`;
  });

  if (extension === '.swift') {
    const moduleName = nativeModules[index % nativeModules.length];
    return [
      'import React',
      `@objc(${moduleName})`,
      `class ${moduleName}: NSObject, RCTBridgeModule {}`,
      '',
    ].join('\n');
  }
  if (extension === '.kt') {
    const moduleName = nativeModules[index % nativeModules.length];
    return [
      `@ReactModule(name = "${moduleName}")`,
      `class ${moduleName} : ReactContextBaseJavaModule()`,
      '',
    ].join('\n');
  }
  if (extension === '.m') {
    const moduleName = nativeModules[index % nativeModules.length];
    return [
      '#import "React/RCTBridgeModule.h"',
      `@interface ${moduleName} : NSObject`,
      '@end',
      '',
    ].join('\n');
  }
  if (extension === '.h') {
    const moduleName = nativeModules[index % nativeModules.length];
    return [
      '#import "React/RCTBridgeModule.h"',
      `@interface ${moduleName} : NSObject`,
      '@end',
      '',
    ].join('\n');
  }

  const sizeTier = index % 10;
  const extraLines =
    sizeTier < 2
      ? ['const value = 1;', 'export const small = value;']
      : sizeTier < 8
        ? [
            'const value = 1;',
            'export function medium() {',
            '  return value;',
            '}',
            'export const extra = medium();',
          ]
        : [
            'const value = 1;',
            'export function large() {',
            '  return value;',
            '}',
            'export const first = large();',
            'export const second = large();',
            'export const third = large();',
            'export const fourth = large();',
          ];
  const nativeLine =
    index % 10 === 0
      ? `const native = NativeModules.${nativeModules[index % 4]};`
      : index % 10 === 5
        ? `const native = requireNativeModule('${nativeModules[index % 4]}');`
        : '';
  return [
    ...imports,
    '',
    nativeLine,
    `export function Screen${index}() { return null; }`,
    ...extraLines,
    '',
  ]
    .filter(Boolean)
    .join('\n');
}

function writeCorpus(root: string, files: CorpusFile[], fileCount: number) {
  for (const file of files.slice(0, fileCount)) {
    const fullPath = path.join(root, file.relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, file.content, 'utf8');
  }
}

function percentile(values: number[], percentileValue: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil((percentileValue / 100) * sorted.length) - 1];
}

async function measure<T>(operation: () => T | Promise<T>) {
  const start = performance.now();
  const value = await operation();
  return { value, ms: Number((performance.now() - start).toFixed(3)) };
}

async function measureQueries(
  dependencyIndex: Awaited<ReturnType<typeof createDependencyIndex>>,
  corpus: CorpusFile[],
  fileCount: number
) {
  const sourceFiles = corpus
    .slice(0, fileCount)
    .filter((file) => /\.(?:tsx?|jsx?|mjs)$/.test(file.relativePath));
  const targetPaths = sourceFiles.slice(0, 10).map((file) => file.relativePath);
  const symbolNames = sourceFiles
    .slice(0, 10)
    .map((file) => path.basename(file.relativePath).replace(/\.[^.]+$/, ''));
  const workloads = [
    (target: number) => dependencyIndex.getDependents(targetPaths[target]),
    (target: number) => dependencyIndex.impactAnalysis(targetPaths[target]),
    (target: number) => dependencyIndex.searchSymbols(symbolNames[target]),
  ];
  const results: Percentiles[] = [];
  for (const workload of workloads) {
    const timings: number[] = [];
    for (let iteration = 0; iteration < QUERY_ITERATIONS; iteration += 1) {
      const target = iteration % 10;
      const operation = () => workload(target);
      timings.push((await measure(operation as () => unknown)).ms);
    }
    results.push({
      p50: percentile(timings, 50),
      p95: percentile(timings, 95),
    });
  }
  return results;
}

function startRssSampler() {
  let peakRss = process.memoryUsage().rss;
  const interval = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, RSS_SAMPLE_MS);
  interval.unref();
  return {
    stop() {
      clearInterval(interval);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
      return peakRss;
    },
  };
}

async function runScale(corpus: CorpusFile[], fileCount: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-index-benchmark-'));
  writeCorpus(root, corpus, fileCount);
  const sampler = startRssSampler();
  resetProfile();
  const dependencyIndex = await createDependencyIndex({ root, dbPath: ':memory:' });
  const initial = await measure(() => dependencyIndex.indexProject());
  const peakRssBytes = sampler.stop();
  const queryPercentiles = await measureQueries(dependencyIndex, corpus, fileCount);
  const loc = corpus.slice(0, fileCount).reduce((total, file) => total + file.lineCount, 0);
  const profile = profileSnapshot();
  await dependencyIndex.close();
  fs.rmSync(root, { recursive: true, force: true });
  return {
    fileCount,
    loc,
    initialIndexMs: initial.ms,
    peakRssMb: Number((peakRssBytes / 1024 / 1024).toFixed(2)),
    queryPercentiles,
    profile,
  };
}

function runGit(args: string[], operation: string) {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: 100 * 1024 * 1024, // Add this line (100 MB)
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${operation} failed (status ${result.status ?? 'unknown'}): ${
        result.stderr || result.stdout || result.error?.message || 'unknown error'
      }`
    );
  }
  return result.stdout;
}

function isSupportedSource(filePath: string) {
  return [
    '.js',
    '.jsx',
    '.mjs',
    '.ts',
    '.tsx',
    '.swift',
    '.kt',
    '.kts',
    '.m',
    '.mm',
    '.h',
  ].includes(path.extname(filePath).toLowerCase());
}

function isExcludedSource(filePath: string) {
  const segments = filePath.replace(/\\/g, '/').split('/');
  return segments.some((segment) => REAL_REPO_EXCLUSIONS.includes(segment));
}

function countRealRepo(repoRoot: string) {
  const listed = runGit(['-C', repoRoot, 'ls-files', '-z'], 'ls-files');
  const files = listed
    .split('\0')
    .filter(Boolean)
    .filter((filePath) => isSupportedSource(filePath) && !isExcludedSource(filePath));
  let loc = 0;
  for (const filePath of files) {
    const content = fs.readFileSync(path.join(repoRoot, filePath), 'utf8');
    loc += content.split(/\r?\n/).length;
  }
  return { fileCount: files.length, loc };
}

async function runRealRepoTask() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-index-real-repo-'));
  const repoRoot = path.join(tempRoot, 'expo');
  try {
    runGit(
      ['clone', '--no-checkout', '--filter=blob:none', '--depth', '1', REAL_REPO_URL, repoRoot],
      'clone'
    );
    runGit(['-C', repoRoot, 'checkout', '--detach', REAL_REPO_COMMIT], 'checkout');
    const realRepo = countRealRepo(repoRoot);
    if (realRepo.fileCount > MAX_REAL_REPO_FILES) {
      const fallback = await runScale(createCorpus(), 1000);
      return {
        label: 'real-repo task 1',
        repoName: REAL_REPO_NAME,
        commit: REAL_REPO_COMMIT,
        realRepo,
        exclusionsApplied: REAL_REPO_EXCLUSIONS,
        mode: 'synthetic-fallback',
        cap: MAX_REAL_REPO_FILES,
        fallback,
      };
    }

    const sampler = startRssSampler();
    resetProfile();
    const dependencyIndex = await createDependencyIndex({ root: repoRoot, dbPath: ':memory:' });
    const initial = await measure(() => dependencyIndex.indexProject());
    const peakRssBytes = sampler.stop();
    await dependencyIndex.close();
    return {
      label: 'real-repo task 1',
      repoName: REAL_REPO_NAME,
      commit: REAL_REPO_COMMIT,
      realRepo,
      exclusionsApplied: REAL_REPO_EXCLUSIONS,
      mode: 'real-repo',
      cap: MAX_REAL_REPO_FILES,
      fullIndexMs: initial.ms,
      peakRssMb: Number((peakRssBytes / 1024 / 1024).toFixed(2)),
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--real-repo')) {
    const result = await runRealRepoTask();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const scaleArgIndex = process.argv.indexOf('--scale');
  if (scaleArgIndex >= 0) {
    const fileCount = Number(process.argv[scaleArgIndex + 1]);
    const result = await runScale(createCorpus(), fileCount);
    if (process.env.DEPENDENCY_INDEX_PROFILE === '1') {
      printTask3ProfileTable(result);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  function printTask3ProfileTable(result: ScaleProfileResult) {
    const rows = [
      'parse',
      'extract',
      'resolve',
      'edgeInsert',
      'ftsInsert',
      'fsRead',
      'hashCompute',
      'hashInit',
      'existingHashRead',
      'crossLanguageRecompute',
      'queryCompile',
      'parserInit',
      'languageInit',
      'queryMatches',
      'queryCaptures',
    ].map((stage) => {
      const typedStage = stage as keyof ProfileResult['totals'];
      const total = result.profile.totals[typedStage] ?? 0;
      const count =
        typedStage === 'queryCompile'
          ? Object.entries(result.profile.patternCounts)
              .filter(([key]) => key.startsWith('queryCompile:'))
              .reduce((sum, [, count]) => sum + count, 0)
          : (result.profile.counts[typedStage] ?? 0);
      return { stage, total, perFile: total / result.fileCount, count };
    });

    const patternRows = Object.keys(result.profile.patternTotals)
      .sort()
      .map((key) => {
        const separator = key.indexOf(':');
        const stage = key.slice(0, separator);
        const pattern = key.slice(separator + 1);
        return {
          stage: `${stage} ${pattern}`,
          total: result.profile.patternTotals[key],
          perFile: result.profile.patternTotals[key] / result.fileCount,
          count: result.profile.patternCounts[key],
        };
      });

    process.stdout.write(`stage\ttotal ms @${result.fileCount}\tms/file\tcall count\n`);
    for (const row of [...rows, ...patternRows]) {
      process.stdout.write(
        `${row.stage}\t${row.total.toFixed(3)}\t${row.perFile.toFixed(3)}\t${row.count}\n`
      );
    }
    process.stdout.write(`complexity\t${JSON.stringify(result.profile.complexity)}\n`);
    process.stdout.write(`transactions @${result.fileCount}\t${result.profile.transactionCount}\n`);
  }

  const scaleResults: ScaleProfileResult[] = [];
  for (const fileCount of SCALE_COUNTS) {
    const child = spawnSync(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['--yes', 'vite-node', __filename, '--scale', String(fileCount)],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: process.platform === 'win32',
        windowsHide: true,
        env: {
          ...process.env,
          DEPENDENCY_INDEX_PROFILE: '1',
        },
      }
    );
    if (child.status !== 0) {
      throw new Error(`Benchmark scale ${fileCount} failed: ${child.stderr || child.stdout}`);
    }
    const jsonLine = child.stdout.trim().split(/\r?\n/).at(-1);
    scaleResults.push(JSON.parse(jsonLine ?? '{}') as ScaleProfileResult);
  }
  printProfileTable(scaleResults);
  process.stdout.write(
    `${JSON.stringify({
      label: 'synthetic 1000-file scale validation',
      repoName: 'Synthetic Expo app (deterministic 1000-file scale validation)',
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      rssSampleMs: RSS_SAMPLE_MS,
      queryIterations: QUERY_ITERATIONS,
      scaleResults,
    })}\n`
  );
}

function printProfileTable(scaleResults: ScaleProfileResult[]) {
  const stages: ProfileStage[] = ['parse', 'extract', 'resolve', 'edgeInsert', 'ftsInsert'];
  const rows: Array<{ stage: string; values: Array<{ total: number; perFile: number }> }> =
    stages.map((stage) => {
      const values = scaleResults.map((result) => {
        const total = result.profile.totals[stage] ?? 0;
        return {
          total,
          perFile: total / result.fileCount,
        };
      });
      return { stage, values };
    });
  const allStages = scaleResults.map((result) => {
    const total = Object.values(result.profile.totals).reduce(
      (sum: number, value) => sum + Number(value),
      0
    );
    return { total, perFile: total / result.fileCount };
  });
  rows.push({ stage: 'total (all stages)', values: allStages });

  process.stdout.write(
    `${[
      'stage',
      'total ms @100',
      'ms/file @100',
      'total ms @500',
      'ms/file @500',
      'total ms @1000',
      'ms/file @1000',
    ].join('\t')}\n`
  );
  for (const row of rows) {
    process.stdout.write(
      `${[
        row.stage,
        ...row.values.flatMap((value) => [value.total.toFixed(3), value.perFile.toFixed(3)]),
      ].join('\t')}\n`
    );
  }
  process.stdout.write(
    `transactions @100/500/1000\t${scaleResults
      .map((result) => result.profile.transactionCount)
      .join('/')}\n`
  );
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
