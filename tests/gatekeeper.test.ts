import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runGatekeeper, type QualityCheckResult } from '../src/crew/gatekeeper.js';
import { createShardWorktree, removeShardWorktree, type ShardWorktreeHandle } from '../src/git/worktree.js';
import type { MutantCluster, StrykerExec } from '../src/stryker/types.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let worktree: ShardWorktreeHandle;

const baseSource = 'export const alpha = (x: number) => (x > 0 ? x + 1 : 0);\n';
const baseTest = [
  'import { expect, it } from "vitest";',
  'it("works", () => {',
  '  expect(1).toBe(1);',
  '});',
  '',
].join('\n');

const baselineCluster: MutantCluster = {
  filePath: 'src/alpha.ts',
  startLine: 1,
  endLine: 1,
  mutants: [
    {
      id: 'baseline-1',
      filePath: 'src/alpha.ts',
      mutatorName: 'ConditionalExpression',
      original: 'x > 0',
      replacement: 'true',
      status: 'Survived',
      statusReason: undefined,
      location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
    },
    {
      id: 'baseline-2',
      filePath: 'src/alpha.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'x + 1',
      replacement: 'x - 1',
      status: 'Survived',
      statusReason: undefined,
      location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
    },
  ],
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function installDummyStrykerBin(worktreePath: string): Promise<void> {
  const binPath = join(worktreePath, 'node_modules', '.bin', 'stryker');
  await mkdir(join(worktreePath, 'node_modules', '.bin'), { recursive: true });
  await writeFile(binPath, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(binPath, 0o755);
}

function makeStrykerExec(mutants: Array<Record<string, unknown>>): StrykerExec {
  return async (_cmd, _args, options) => {
    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      schemaVersion: '1.0',
      files: {
        'src/alpha.ts': {
          source: baseSource,
          mutants,
        },
      },
    }), 'utf8');
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-gatekeeper-'));
  repoDir = join(tempRoot, 'repo');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'alpha.ts'), baseSource, 'utf8');
  await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), baseTest, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);

  worktree = await createShardWorktree(repoDir, 'src/alpha.ts');
  await installDummyStrykerBin(worktree.worktreePath);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeShardWorktree(repoDir, worktree.worktreePath, worktree.branchName).catch(() => undefined);
  await rm(tempRoot, { recursive: true, force: true });
});

it('passes all gates when targeted mutants are Killed even with changed IDs and unrelated mutants', async () => {
  await writeFile(
    join(worktree.worktreePath, 'tests', 'alpha.test.ts'),
    baseTest + 'it("kills both", () => { expect(Number("2")).toBe(2); });\n',
    'utf8',
  );

  const result = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeStrykerExec([
      {
        id: 'new-99',
        mutatorName: 'ConditionalExpression',
        replacement: 'true',
        status: 'Killed',
        location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
      },
      {
        id: 'new-100',
        mutatorName: 'ArithmeticOperator',
        replacement: 'x - 1',
        status: 'Killed',
        location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
      },
      {
        id: 'unrelated-1',
        mutatorName: 'BlockStatement',
        replacement: '{}',
        status: 'Survived',
        location: { start: { line: 1, column: 36 }, end: { line: 1, column: 57 } },
      },
    ]),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(result.passed).toBe(true);
  if (!result.passed) return;
  expect(result.killedMutants).toEqual(['new-99', 'new-100']);
  expect(result.evidence.diffHash).toBe(result.diffHash);
  expect(result.evidence.mutation.killedMutants).toEqual(['new-99', 'new-100']);
});

it('rejects unexpected files, weakened tests, and suppressions', async () => {
  // Unexpected extra test file
  await writeFile(join(worktree.worktreePath, 'tests', 'other.test.ts'), 'export {};\n', 'utf8');
  const unexpected = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
  });
  expect(unexpected).toMatchObject({ passed: false, code: 'UNSAFE_PATCH' });
  await rm(join(worktree.worktreePath, 'tests', 'other.test.ts'));

  // Weakened existing assertion
  await writeFile(
    join(worktree.worktreePath, 'tests', 'alpha.test.ts'),
    baseTest.replace('expect(1).toBe(1);', '// removed'),
    'utf8',
  );
  const weakened = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
  });
  expect(weakened).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

  // Suppression marker
  await writeFile(
    join(worktree.worktreePath, 'tests', 'alpha.test.ts'),
    baseTest + '// NOSONAR\nit.skip("x", () => {});\n',
    'utf8',
  );
  const suppressed = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
  });
  expect(suppressed).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });
});

it('rejects partial kills, missing/ambiguous mutants, and Vitest failures or timeouts', async () => {
  await writeFile(join(worktree.worktreePath, 'tests', 'alpha.test.ts'), baseTest + '// add\n', 'utf8');

  // Vitest timeout
  const timedOut = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
  });
  expect(timedOut).toMatchObject({ passed: false, code: 'VITEST_FAILED' });

  // Partial kill (1 Killed, 1 Survived)
  const partial = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeStrykerExec([
      {
        id: 'k1', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
        location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
      },
      {
        id: 's2', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Survived',
        location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
      },
    ]),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });
  expect(partial).toMatchObject({ passed: false, code: 'PARTIAL_KILL' });

  // Ambiguous duplicate mutant match
  const ambiguous = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeStrykerExec([
      {
        id: 'k1a', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
        location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
      },
      {
        id: 'k1b', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
        location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
      },
    ]),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });
  expect(ambiguous).toMatchObject({ passed: false, code: 'AMBIGUOUS_MUTANT' });
});

it('rejects mid-run diff changes and absent or failing quality checks', async () => {
  await writeFile(join(worktree.worktreePath, 'tests', 'alpha.test.ts'), baseTest + '// v1\n', 'utf8');

  // Diff changed during Vitest
  const diffChanged = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async (wtPath) => {
      await writeFile(join(wtPath, 'tests', 'alpha.test.ts'), baseTest + '// tampered\n', 'utf8');
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    },
  });
  expect(diffChanged).toMatchObject({ passed: false, code: 'DIFF_CHANGED' });

  const passingStryker = makeStrykerExec([
    {
      id: 'k1', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
      location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
    },
    {
      id: 'k2', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Killed',
      location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
    },
  ]);

  // Absent quality check -> QUALITY_UNAVAILABLE
  const absentQuality = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: passingStryker,
  });
  expect(absentQuality).toMatchObject({ passed: false, code: 'QUALITY_UNAVAILABLE' });

  // Quality check reports newIssues > 0 -> QUALITY_FAILED
  const failedQuality = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: passingStryker,
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 1, diffHash, summary: '1 new smell' }),
  });
  expect(failedQuality).toMatchObject({ passed: false, code: 'QUALITY_FAILED' });

  // Missing diffHash, stale diffHash, and null/malformed QualityCheckResult
  const missingHash = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: passingStryker,
    runQualityCheck: async () => ({ passed: true, newIssues: 0 } as unknown as QualityCheckResult),
  });
  expect(missingHash).toMatchObject({ passed: false, code: 'QUALITY_FAILED' });

  const staleHash = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: passingStryker,
    runQualityCheck: async () => ({ passed: true, newIssues: 0, diffHash: 'stale-hash' }),
  });
  expect(staleHash).toMatchObject({ passed: false, code: 'DIFF_CHANGED' });

  const nullQuality = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: passingStryker,
    runQualityCheck: async () => null as unknown as QualityCheckResult,
  });
  expect(nullQuality).toMatchObject({ passed: false, code: 'QUALITY_FAILED' });

  // Thrown error returns bounded feedback (<= 2000 chars)
  const thrownQuality = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: passingStryker,
    runQualityCheck: async () => { throw new Error('E'.repeat(3000)); },
  });
  expect(thrownQuality).toMatchObject({ passed: false, code: 'QUALITY_UNAVAILABLE' });
  if (!thrownQuality.passed) {
    expect(thrownQuality.feedback.length).toBeLessThanOrEqual(2000);
  }
});

it('rejects empty target clusters before running any gates', async () => {
  const runTests = vi.fn();
  const runStrykerFn = vi.fn();
  const runQualityCheck = vi.fn();

  const result = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: { filePath: 'src/alpha.ts', startLine: 1, endLine: 1, mutants: [] },
    runTests,
    runStrykerFn,
    runQualityCheck,
  });

  expect(result).toMatchObject({ passed: false, code: 'MISSING_MUTANT' });
  expect(runTests).not.toHaveBeenCalled();
  expect(runStrykerFn).not.toHaveBeenCalled();
  expect(runQualityCheck).not.toHaveBeenCalled();
});

it('enforces AST additive test preservation for multiline matchers, early returns, skip variants, and legitimate additions', async () => {
  // Set up a repo with a describe block and multiline matcher in HEAD
  const describeRepo = join(tempRoot, 'describe-repo');
  await mkdir(join(describeRepo, 'src'), { recursive: true });
  await mkdir(join(describeRepo, 'tests'), { recursive: true });
  await git(describeRepo, ['init', '-b', 'main']);
  await git(describeRepo, ['config', 'user.name', 'Test User']);
  await git(describeRepo, ['config', 'user.email', 'test@example.com']);
  const initialTest = [
    'import { describe, expect, it } from "vitest";',
    'describe("alpha", () => {',
    '  it("checks object", () => {',
    '    expect({ a: 1 }).toEqual({',
    '      a: 1,',
    '    });',
    '  });',
    '});',
    '',
  ].join('\n');
  await writeFile(join(describeRepo, '.gitignore'), 'node_modules/\n', 'utf8');
  await writeFile(join(describeRepo, 'src', 'alpha.ts'), baseSource, 'utf8');
  await writeFile(join(describeRepo, 'tests', 'alpha.test.ts'), initialTest, 'utf8');
  await git(describeRepo, ['add', '.']);
  await git(describeRepo, ['commit', '-m', 'init']);

  const wt = await createShardWorktree(describeRepo, 'src/alpha.ts');
  await installDummyStrykerBin(wt.worktreePath);

  const passingStryker = makeStrykerExec([
    {
      id: 'k1', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
      location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
    },
    {
      id: 'k2', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Killed',
      location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
    },
  ]);

  try {
    // 1. Deleting multiline matcher -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      initialTest.replace('    expect({ a: 1 }).toEqual({\n      a: 1,\n    });\n', ''),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 2. Adding early return to existing test -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      initialTest.replace('it("checks object", () => {', 'it("checks object", () => {\n    return;'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 3. Bracket-access skip variant -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      initialTest.replace(/\n\}\);\n$/, '\n  it["skip"]("sneaky", () => {});\n});\n'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 4. Legitimate additive test inside describe + new import -> passes
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      'import { alpha } from "../src/alpha";\n' +
      initialTest.replace(/\n\}\);\n$/, '\n  it("kills survivors", () => { expect(alpha(1)).toBe(2); });\n});\n'),
      'utf8',
    );
    const legit = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/alpha.test.ts',
      cluster: baselineCluster,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: passingStryker,
      runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
    });
    expect(legit.passed).toBe(true);
  } finally {
    await removeShardWorktree(describeRepo, wt.worktreePath, wt.branchName).catch(() => undefined);
  }
});

it('exercises default runPnpmTest subprocess success, failure, and timeout via controlled fake pnpm', async () => {
  await writeFile(
    join(worktree.worktreePath, 'tests', 'alpha.test.ts'),
    baseTest + 'it("new", () => { expect(Number("2")).toBe(2); });\n',
    'utf8',
  );

  const fakeBinDir = join(tempRoot, 'fake-bin');
  await mkdir(fakeBinDir, { recursive: true });
  const pnpmBin = join(fakeBinDir, 'pnpm');
  vi.stubEnv('PATH', `${fakeBinDir}:${process.env.PATH ?? ''}`);

  const passingStryker = makeStrykerExec([
    {
      id: 'k1', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
      location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
    },
    {
      id: 'k2', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Killed',
      location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
    },
  ]);

  // 1. Subprocess success
  await writeFile(pnpmBin, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(pnpmBin, 0o755);
  const ok = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    strykerExec: passingStryker,
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });
  expect(ok.passed).toBe(true);

  // 2. Subprocess failure
  await writeFile(pnpmBin, '#!/usr/bin/env node\nprocess.stderr.write("test failed");\nprocess.exit(1);\n', 'utf8');
  await chmod(pnpmBin, 0o755);
  const failRes = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
  });
  expect(failRes).toMatchObject({ passed: false, code: 'VITEST_FAILED' });

  // 3. Subprocess timeout
  await writeFile(pnpmBin, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', 'utf8');
  await chmod(pnpmBin, 0o755);
  const timeoutRes = await runGatekeeper({
    worktree,
    expectedTestPath: 'tests/alpha.test.ts',
    cluster: baselineCluster,
    testTimeoutMs: 120,
  });
  expect(timeoutRes).toMatchObject({ passed: false, code: 'VITEST_FAILED' });
  if (!timeoutRes.passed) {
    expect(timeoutRes.reason).toContain('timed out');
  }
});

it('preserves nested describe tree, hooks, and preexisting setup while rejecting returns, hook edits, moves, wrappers, and new setup', async () => {
  const nestedRepo = join(tempRoot, 'nested-repo');
  await mkdir(join(nestedRepo, 'src'), { recursive: true });
  await mkdir(join(nestedRepo, 'tests'), { recursive: true });
  await git(nestedRepo, ['init', '-b', 'main']);
  await git(nestedRepo, ['config', 'user.name', 'Test User']);
  await git(nestedRepo, ['config', 'user.email', 'test@example.com']);

  const nestedBaseTest = [
    'import { beforeEach, describe, expect, it } from "vitest";',
    'let count = 0;',
    'if (count < 0) { count = 0; }',
    'describe("outer", () => {',
    '  beforeEach(() => { count = 1; });',
    '  describe("inner", () => {',
    '    it("existing inner", () => { expect(count).toBe(1); });',
    '  });',
    '  it("existing outer", () => { expect(count).toBe(1); });',
    '});',
    '',
  ].join('\n');

  await writeFile(join(nestedRepo, '.gitignore'), 'node_modules/\n', 'utf8');
  await writeFile(join(nestedRepo, 'src', 'alpha.ts'), baseSource, 'utf8');
  await writeFile(join(nestedRepo, 'tests', 'alpha.test.ts'), nestedBaseTest, 'utf8');
  await git(nestedRepo, ['add', '.']);
  await git(nestedRepo, ['commit', '-m', 'init']);

  const wt = await createShardWorktree(nestedRepo, 'src/alpha.ts');
  await installDummyStrykerBin(wt.worktreePath);

  const passingStryker = makeStrykerExec([
    {
      id: 'k1', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
      location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
    },
    {
      id: 'k2', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Killed',
      location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
    },
  ]);

  try {
    // 1. Inserting return before tests inside describe -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      nestedBaseTest.replace('  beforeEach(() => { count = 1; });\n', '  beforeEach(() => { count = 1; });\n  return;\n'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 2. Removing nested beforeEach -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      nestedBaseTest.replace('  beforeEach(() => { count = 1; });\n', ''),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 3. Inert if (false) wrapper -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      nestedBaseTest.replace(
        '  it("existing outer", () => { expect(count).toBe(1); });\n',
        '  it("existing outer", () => { expect(count).toBe(1); });\n  if (false) { it("dead", () => {}); }\n',
      ),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 4. Moving existing test between suites -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      nestedBaseTest
        .replace('    it("existing inner", () => { expect(count).toBe(1); });\n', '')
        .replace('  it("existing outer", () => { expect(count).toBe(1); });\n', '  it("existing outer", () => { expect(count).toBe(1); });\n  it("existing inner", () => { expect(count).toBe(1); });\n'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 5. Adding new setup/side-effect statement -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      nestedBaseTest.replace('  beforeEach(() => { count = 1; });\n', '  beforeEach(() => { count = 1; });\n  beforeEach(() => { count = 99; });\n'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 6. Legitimate additive test inside nested describe (with preexisting unchanged setup) -> passes
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      nestedBaseTest.replace(
        '    it("existing inner", () => { expect(count).toBe(1); });\n',
        '    it("existing inner", () => { expect(count).toBe(1); });\n    it("kills inside inner", () => { expect(count).toBe(1); });\n',
      ),
      'utf8',
    );
    const ok = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/alpha.test.ts',
      cluster: baselineCluster,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: passingStryker,
      runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
    });
    expect(ok.passed).toBe(true);
  } finally {
    await removeShardWorktree(nestedRepo, wt.worktreePath, wt.branchName).catch(() => undefined);
  }
});

it('allows try/catch, for/while loops, and local const/let inside newly appended tests while blocking empty/weakened tests and suppressions', async () => {
  const controlFlowRepo = join(tempRoot, 'control-flow-repo');
  await mkdir(join(controlFlowRepo, 'src'), { recursive: true });
  await mkdir(join(controlFlowRepo, 'tests'), { recursive: true });
  await git(controlFlowRepo, ['init', '-b', 'main']);
  await git(controlFlowRepo, ['config', 'user.name', 'Test User']);
  await git(controlFlowRepo, ['config', 'user.email', 'test@example.com']);

  const initialTest = [
    'import { describe, expect, it } from "vitest";',
    'describe("alpha", () => {',
    '  it("existing", () => {',
    '    expect(1).toBe(1);',
    '  });',
    '});',
    '',
  ].join('\n');

  await writeFile(join(controlFlowRepo, '.gitignore'), 'node_modules/\n', 'utf8');
  await writeFile(join(controlFlowRepo, 'src', 'alpha.ts'), baseSource, 'utf8');
  await writeFile(join(controlFlowRepo, 'tests', 'alpha.test.ts'), initialTest, 'utf8');
  await git(controlFlowRepo, ['add', '.']);
  await git(controlFlowRepo, ['commit', '-m', 'init']);

  const wt = await createShardWorktree(controlFlowRepo, 'src/alpha.ts');
  await installDummyStrykerBin(wt.worktreePath);

  const passingStryker = makeStrykerExec([
    {
      id: 'k1', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed',
      location: { start: { line: 1, column: 38 }, end: { line: 1, column: 43 } },
    },
    {
      id: 'k2', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Killed',
      location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
    },
  ]);

  try {
    // 1. Allowed control flow (try/catch, for, while, const/let) inside newly appended test(...) / it(...)
    const validControlFlowTest = initialTest.replace(
      /\n\}\);\n$/,
      [
        '',
        '  it("kills with try/catch, for, while, and local bindings", () => {',
        '    const inputs = [1, 2];',
        '    let sum = 0;',
        '    for (const value of inputs) {',
        '      sum += value;',
        '    }',
        '    let remaining = 1;',
        '    while (remaining > 0) {',
        '      remaining -= 1;',
        '    }',
        '    try {',
        '      expect(sum).toBe(3);',
        '    } catch (error) {',
        '      expect(error).toBeUndefined();',
        '    }',
        '  });',
        '});',
        '',
      ].join('\n'),
    );
    await writeFile(join(wt.worktreePath, 'tests', 'alpha.test.ts'), validControlFlowTest, 'utf8');
    const allowed = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/alpha.test.ts',
      cluster: baselineCluster,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: passingStryker,
      runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
    });
    expect(allowed.passed).toBe(true);

    // 2. Empty test callback -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      initialTest.replace(/\n\}\);\n$/, '\n  it("empty", () => {});\n});\n'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 3. Bare expect() without matcher -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      initialTest.replace(/\n\}\);\n$/, '\n  it("bare expect", () => { expect(1); });\n});\n'),
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 4. Top-level for-loop outside test/it -> rejected
    await writeFile(
      join(wt.worktreePath, 'tests', 'alpha.test.ts'),
      initialTest + 'for (const x of [1]) { it(`dyn-${x}`, () => { expect(x).toBe(1); }); }\n',
      'utf8',
    );
    expect(await runGatekeeper({
      worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
    })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });

    // 5. Suppression comments (vitest-disable, eslint-disable, @ts-expect-error, @ts-ignore) -> rejected
    for (const marker of ['// vitest-disable', '// eslint-disable-next-line', '// @ts-expect-error', '// @ts-ignore']) {
      await writeFile(
        join(wt.worktreePath, 'tests', 'alpha.test.ts'),
        initialTest.replace(/\n\}\);\n$/, `\n  ${marker}\n  it("suppressed", () => { expect(1).toBe(1); });\n});\n`),
        'utf8',
      );
      expect(await runGatekeeper({
        worktree: wt, expectedTestPath: 'tests/alpha.test.ts', cluster: baselineCluster,
      })).toMatchObject({ passed: false, code: 'WEAKENED_TESTS' });
    }
  } finally {
    await removeShardWorktree(controlFlowRepo, wt.worktreePath, wt.branchName).catch(() => undefined);
  }
});
