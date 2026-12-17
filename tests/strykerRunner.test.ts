import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runStryker } from '../src/stryker/runner.js';
import { StrykerError, type StrykerExec, type StrykerExecOptions } from '../src/stryker/types.js';

const fixturePath = new URL('./fixtures/radashi-mutation.json', import.meta.url);
const targetFile = 'src/array/alphabetical.ts';
let repoPath: string;
let reportText: string;

beforeEach(async () => {
  repoPath = await mkdtemp(join(tmpdir(), 'nightshift-stryker-'));
  reportText = await readFile(fixturePath, 'utf8');
});

afterEach(async () => {
  await rm(repoPath, { recursive: true, force: true });
});

async function installLocalBinary(): Promise<string> {
  const binary = join(repoPath, 'node_modules', '.bin', 'stryker');
  await mkdir(join(repoPath, 'node_modules', '.bin'), { recursive: true });
  await writeFile(binary, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(binary, 0o755);
  return binary;
}

async function writeFreshReport(cwd: string): Promise<void> {
  const path = join(cwd, 'reports', 'mutation', 'mutation.json');
  await mkdir(join(cwd, 'reports', 'mutation'), { recursive: true });
  await writeFile(path, reportText, 'utf8');
  const future = new Date(Date.now() + 1_000);
  await utimes(path, future, future);
}

async function expectStrykerError(operation: Promise<unknown>, code: string): Promise<void> {
  let thrown: unknown;
  try {
    await operation;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(StrykerError);
  expect(thrown).toMatchObject({ code });
}

function freshReportExec(calls: Array<{
  command: string;
  args: string[];
  options: StrykerExecOptions;
}>): StrykerExec {
  return async (command, args, options) => {
    calls.push({ command, args, options });
    await writeFreshReport(options.cwd);
    return { stdout: '', stderr: '', code: 0 };
  };
}

it('runs a single-file incremental mutation with an argv array and local binary', async () => {
  const binary = await installLocalBinary();
  const calls: Array<{ command: string; args: string[]; options: StrykerExecOptions }> = [];
  const result = await runStryker({ repoPath, mutate: targetFile, exec: freshReportExec(calls) });

  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    command: binary,
    args: [
      'run', '--testRunner', 'vitest', '--appendPlugins', '@stryker-mutator/vitest-runner',
      '--reporters', 'json', '--incremental', '--mutate', targetFile,
    ],
    options: { cwd: repoPath, shell: false },
  });
  expect(result.command).toBe(resolve(repoPath, 'node_modules', '.bin', 'stryker'));
  expect(result.statusCounts).toMatchObject({ total: 12, killed: 10, survived: 2 });
});

it('runs a forced scoped line range with configured concurrency', async () => {
  const binary = await installLocalBinary();
  const calls: Array<{ command: string; args: string[]; options: StrykerExecOptions }> = [];
  await runStryker({
    repoPath,
    mutate: targetFile,
    lineRange: { start: 13, end: 16 },
    force: true,
    concurrency: 2,
    exec: freshReportExec(calls),
  });

  expect(calls).toEqual([{
    command: binary,
    args: [
      'run', '--testRunner', 'vitest', '--appendPlugins', '@stryker-mutator/vitest-runner',
      '--reporters', 'json', '--incremental', '--force',
      '--concurrency', '2', '--mutate', `${targetFile}:13-16`,
    ],
    options: { cwd: repoPath, shell: false },
  }]);
});

it('executes a real temporary local binary that produces a fresh report', async () => {
  const binary = join(repoPath, 'node_modules', '.bin', 'stryker');
  await mkdir(join(repoPath, 'node_modules', '.bin'), { recursive: true });
  const executable = `#!/usr/bin/env node\nconst { mkdirSync, writeFileSync } = require('node:fs');\n` +
    `mkdirSync('reports/mutation', { recursive: true });\n` +
    `writeFileSync('reports/mutation/mutation.json', ${JSON.stringify(reportText)}, 'utf8');\n`;
  await writeFile(binary, executable, 'utf8');
  await chmod(binary, 0o755);

  const result = await runStryker({ repoPath, mutate: targetFile });
  expect(result.command).toBe(binary);
  expect(result.statusCounts).toMatchObject({ total: 12, killed: 10, survived: 2 });
  expect(await readFile(join(repoPath, 'reports', 'mutation', 'mutation.json'), 'utf8')).toBe(reportText);
});

it.each([
  ['absolute path', '/tmp/target.ts'],
  ['parent traversal', '../target.ts'],
  ['backslash path', 'src\\target.ts'],
  ['empty path', ''],
] as const)('rejects invalid target path (%s)', async (_name, mutate) => {
  await expectStrykerError(runStryker({ repoPath, mutate }), 'INVALID_TARGET');
});

it('rejects invalid and duplicated line ranges', async () => {
  await expectStrykerError(runStryker({ repoPath, mutate: targetFile, lineRange: { start: 0, end: 3 } }), 'INVALID_TARGET');
  await expectStrykerError(runStryker({ repoPath, mutate: `${targetFile}:9-4` }), 'INVALID_TARGET');
  await expectStrykerError(runStryker({
    repoPath,
    mutate: `${targetFile}:9-12`,
    lineRange: { start: 9, end: 12 },
  }), 'INVALID_TARGET');
});

it('reports a missing local Stryker binary as PROCESS_FAILED', async () => {
  await expectStrykerError(runStryker({ repoPath, mutate: targetFile }), 'PROCESS_FAILED');
});

it('reports non-zero exit codes and timeouts as PROCESS_FAILED', async () => {
  await installLocalBinary();
  await expectStrykerError(runStryker({
    repoPath,
    mutate: targetFile,
    exec: async () => ({ stdout: '', stderr: 'stryker failed', code: 2 }),
  }), 'PROCESS_FAILED');

  const timedOut = Object.assign(new Error('execution timed out'), { code: 'ETIMEDOUT' });
  await expectStrykerError(runStryker({
    repoPath,
    mutate: targetFile,
    exec: async () => { throw timedOut; },
  }), 'PROCESS_FAILED');
});

it('reports a missing mutation report as MISSING_STALE_OUTPUT', async () => {
  await installLocalBinary();
  await expectStrykerError(runStryker({
    repoPath,
    mutate: targetFile,
    exec: async () => ({ stdout: '', stderr: '', code: 0 }),
  }), 'MISSING_STALE_OUTPUT');
});

it('rejects a pre-existing report that the current run did not refresh', async () => {
  await installLocalBinary();
  const path = join(repoPath, 'reports', 'mutation', 'mutation.json');
  await mkdir(join(repoPath, 'reports', 'mutation'), { recursive: true });
  await writeFile(path, reportText, 'utf8');
  const oldBytes = await readFile(path);
  await expectStrykerError(runStryker({
    repoPath,
    mutate: targetFile,
    exec: async () => ({ stdout: '', stderr: '', code: 0 }),
  }), 'MISSING_STALE_OUTPUT');
  expect(await readFile(path)).toEqual(oldBytes);
});
