import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { discoverSourceShards, runScan } from '../src/scan.js';
import { CheckpointError, CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';

const fixturePath = new URL('./fixtures/radashi-mutation.json', import.meta.url);

let tempRoot: string;
let repoDir: string;
let otherRepoDir: string;
let statePath: string;
let logPath: string;
let fixtureText: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-scan-'));
  repoDir = join(tempRoot, 'repo');
  otherRepoDir = join(tempRoot, 'other-repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(otherRepoDir, 'src'), { recursive: true });
  fixtureText = await readFile(fixturePath, 'utf8');
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function createIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: { write: (chunk: string | Uint8Array) => { stdout += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr += String(chunk); return true; } },
    },
    output: () => ({ stdout, stderr }),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function installFakeStryker(
  targetRepo: string,
  options: { failOnMutate?: string } = {},
): Promise<string> {
  const binDir = join(targetRepo, 'node_modules', '.bin');
  const binPath = join(binDir, 'stryker');
  const countPath = join(targetRepo, '.stryker-calls.log');
  await mkdir(binDir, { recursive: true });

  const fixtureTemplate = JSON.parse(fixtureText) as {
    schemaVersion: string;
    files: Record<string, unknown>;
  };
  const baseFileEntry = Object.values(fixtureTemplate.files)[0];

  const script = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const mutateIdx = args.indexOf('--mutate');
const target = mutateIdx >= 0 ? args[mutateIdx + 1] : '';
appendFileSync(${JSON.stringify(countPath)}, target + '\\n', 'utf8');
if (${JSON.stringify(options.failOnMutate ?? '')} && target === ${JSON.stringify(options.failOnMutate ?? '')}) {
  process.stderr.write('simulated stryker failure for ' + target + '\\n');
  process.exit(2);
}
const report = {
  schemaVersion: '1.0',
  files: { [target]: ${JSON.stringify(baseFileEntry)} },
};
mkdirSync('reports/mutation', { recursive: true });
writeFileSync('reports/mutation/mutation.json', JSON.stringify(report), 'utf8');
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return countPath;
}

it('prints help and exits 0 without touching checkpoint or log files', async () => {
  const { io, output } = createIo();
  const code = await runCli(['--help'], io);
  expect(code).toBe(0);
  expect(output().stdout).toContain('Usage: npm start -- [options]');
  expect(output().stdout).toContain('--repo');
  expect(output().stdout).toContain('--mutate');
  expect(output().stdout).toContain('--max-shards');
  expect(output().stderr).toBe('');
  expect(await exists(statePath)).toBe(false);
  expect(await exists(logPath)).toBe(false);
});

it.each([
  [['--unknown'], 'Unknown flag'],
  [['--repo'], 'Missing value'],
  [['--max-shards', '0'], 'positive integer'],
  [['--max-shards', '-2'], 'positive integer'],
  [['--max-shards', 'abc'], 'positive integer'],
  [['--repo', '/tmp/a', '--repo', '/tmp/b'], 'Duplicate option'],
  [['extra-arg'], 'Unexpected positional argument'],
] as const)('rejects invalid CLI flags %j before writes', async (argv, expected) => {
  const { io, output } = createIo();
  const code = await runCli([...argv], io);
  expect(code).toBe(2);
  expect(output().stderr).toContain(expected);
  expect(await exists(statePath)).toBe(false);
  expect(await exists(logPath)).toBe(false);
});

it('rejects repo-escaping, non-src, excluded, glob, and symlink-alias --mutate paths before writes', async () => {
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  await expect(runScan({
    repoPath: join(tempRoot, 'missing-repo'),
    store,
    logger,
  })).rejects.toThrow();

  await writeFile(join(repoDir, 'package.json'), '{"name":"fake"}\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'a.test.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'a.spec.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'a.test-d.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'index.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'types.d.ts'), 'export type T = number;\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'notes.md'), '# notes\n', 'utf8');
  await mkdir(join(repoDir, 'other'), { recursive: true });
  await writeFile(join(repoDir, 'other', 'file.ts'), 'export const o = 1;\n', 'utf8');
  await writeFile(join(tempRoot, 'outside.ts'), 'export const x = 1;\n', 'utf8');
  await symlink(join(tempRoot, 'outside.ts'), join(repoDir, 'src', 'escape.ts'));
  await symlink(join(repoDir, 'package.json'), join(repoDir, 'src', 'pkg-alias.ts'));
  await symlink(join(repoDir, 'src', 'index.ts'), join(repoDir, 'src', 'index-alias.ts'));

  const invalidTargets = [
    'package.json',
    'other/file.ts',
    'src',
    'src/a.test.ts',
    'src/a.spec.ts',
    'src/a.test-d.ts',
    'src/index.ts',
    'src/types.d.ts',
    'src/notes.md',
    'src/*.ts',
    'src/{a,b}.ts',
    '../outside.ts',
    './src/a.ts',
    'src/escape.ts',
    'src/pkg-alias.ts',
    'src/index-alias.ts',
  ];

  for (const mutate of invalidTargets) {
    await expect(runScan({ repoPath: repoDir, mutate, store, logger })).rejects.toThrow();
  }

  expect(await exists(statePath)).toBe(false);
  expect(await exists(logPath)).toBe(false);
});

it('discovers source shards deterministically while excluding tests, specs, types, and index files', async () => {
  await mkdir(join(repoDir, 'src', 'nested'), { recursive: true });
  await mkdir(join(repoDir, 'other'), { recursive: true });
  await writeFile(join(repoDir, 'src', 'z.ts'), 'export const z = 1;\n');
  await writeFile(join(repoDir, 'src', 'a.mts'), 'export const a = 1;\n');
  await writeFile(join(repoDir, 'src', 'nested', 'b.tsx'), 'export const b = 1;\n');
  await writeFile(join(repoDir, 'src', 'index.ts'), 'export {};\n');
  await writeFile(join(repoDir, 'src', 'nested', 'index.mts'), 'export {};\n');
  await writeFile(join(repoDir, 'src', 'a.test.ts'), 'export {};\n');
  await writeFile(join(repoDir, 'src', 'a.spec.ts'), 'export {};\n');
  await writeFile(join(repoDir, 'src', 'a.test-d.ts'), 'export {};\n');
  await writeFile(join(repoDir, 'src', 'types.d.ts'), 'export type X = string;\n');
  await writeFile(join(repoDir, 'other', 'ignored.ts'), 'export const o = 1;\n');

  expect(await discoverSourceShards(repoDir)).toEqual([
    'src/a.mts',
    'src/nested/b.tsx',
    'src/z.ts',
  ]);
});

it('respects --max-shards and --mutate single source file', async () => {
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const a = 1;\n');
  await writeFile(join(repoDir, 'src', 'beta.ts'), 'export const b = 2;\n');
  const countPath = await installFakeStryker(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  const limited = await runScan({ repoPath: repoDir, maxShards: 1, store, logger });
  expect(limited.targets).toEqual(['src/alpha.ts']);
  expect(limited.scanned).toEqual(['src/alpha.ts']);

  const scoped = await runScan({ repoPath: repoDir, mutate: 'src/beta.ts', store, logger });
  expect(scoped.targets).toEqual(['src/beta.ts']);
  expect(scoped.scanned).toEqual(['src/beta.ts']);

  const calls = (await readFile(countPath, 'utf8')).trim().split('\n');
  expect(calls).toEqual(['src/alpha.ts', 'src/beta.ts']);
});

it('persists clusters/counts, logs scan-only status, and reuses SCANNED shards with zero repeat scans', async () => {
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const a = 1;\n');
  const countPath = await installFakeStryker(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  const first = await runScan({ repoPath: repoDir, store, logger });
  expect(first.scanned).toEqual(['src/alpha.ts']);
  expect(first.reused).toEqual([]);

  const saved = await store.load();
  expect(saved?.shards['src/alpha.ts']?.state).toBe('SCANNED');
  expect(saved?.shards['src/alpha.ts']?.clusters).toHaveLength(1);
  expect(saved?.shards['src/alpha.ts']?.statusCounts).toMatchObject({
    total: 12,
    killed: 10,
    survived: 2,
    actionable: 2,
  });

  const second = await runScan({ repoPath: repoDir, store, logger });
  expect(second.scanned).toEqual([]);
  expect(second.reused).toEqual(['src/alpha.ts']);

  const calls = (await readFile(countPath, 'utf8')).trim().split('\n');
  expect(calls).toHaveLength(1);

  const logText = await readFile(logPath, 'utf8');
  expect(logText).toContain('not verified');
  expect(logText).toContain('Reusing saved scan for SCANNED shard');
});

it('prevents a different repo from silently reusing an existing checkpoint', async () => {
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const a = 1;\n');
  await writeFile(join(otherRepoDir, 'src', 'alpha.ts'), 'export const a = 2;\n');
  await installFakeStryker(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  await runScan({ repoPath: repoDir, store, logger });

  await expect(runScan({
    repoPath: otherRepoDir,
    store,
    logger,
  })).rejects.toSatisfy((error: unknown) =>
    error instanceof CheckpointError && error.code === 'REPO_MISMATCH',
  );
});

it('preserves completed shards and leaves failed shard retryable on runner error', async () => {
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const a = 1;\n');
  await writeFile(join(repoDir, 'src', 'beta.ts'), 'export const b = 2;\n');
  await installFakeStryker(repoDir, { failOnMutate: 'src/beta.ts' });
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  await expect(runScan({ repoPath: repoDir, store, logger })).rejects.toThrow(
    /simulated stryker failure for src\/beta\.ts/,
  );

  const mid = await store.load();
  expect(mid?.shards['src/alpha.ts']?.state).toBe('SCANNED');
  expect(mid?.shards['src/beta.ts']?.state).toBe('PENDING');

  const countPath = await installFakeStryker(repoDir);
  const resumed = await runScan({ repoPath: repoDir, store, logger });
  expect(resumed.reused).toEqual(['src/alpha.ts']);
  expect(resumed.scanned).toEqual(['src/beta.ts']);

  const calls = (await readFile(countPath, 'utf8')).trim().split('\n');
  expect(calls).toEqual(['src/alpha.ts', 'src/beta.ts', 'src/beta.ts']);
});
