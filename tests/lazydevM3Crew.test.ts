import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runLazydev } from '../scripts/lazydev.js';
import {
  HoldoutBoundaryError,
  readSealedHoldoutForEvaluator,
} from '../src/challenger/holdoutSplit.js';
import type { PersistedHistoricalReplayEvidence } from '../src/challenger/historicalReplay.js';
import { MAX_CHECKPOINT_BYTES, type Checkpoint } from '../src/state/checkpoint.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return stdout.trim();
}

describe('lazydev start Milestone 3 crew integration', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('partitions MISSING_TEST into dev/sealed/final, leaks zero sealed tokens to Tirion, runs historical replay on candidate, and verifies integrity on resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lazydev-m3-e2e-'));
    tempDirs.push(dir);
    const repoDir = join(dir, 'repo');
    const runsRoot = join(dir, 'runs');

    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(join(repoDir, 'tests'), { recursive: true });
    await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });

    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'LazyDev M3']);
    await git(repoDir, ['config', 'user.email', 'm3@lazydev.local']);
    await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n.nightshift-worktrees/\n', 'utf8');
    await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'm3-fixture', private: true }), 'utf8');
    await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // Initial buggy commit
    const buggyLines = [
      'export function f1(x: number): number { return x - 1; }',
      'export function f2(x: number): number { return x + 2; }',
      'export function f3(x: number): number { return x + 3; }',
      'export function f4(x: number): number { return x + 4; }',
      'export function f5(x: number): number { return x + 5; }',
      'export function f6(x: number): number { return x + 6; }',
      'export function f7(x: number): number { return x + 7; }',
      'export function f8(x: number): number { return x + 8; }',
      'export function f9(x: number): number { return x + 9; }',
      'export function f10(x: number): number { return x + 10; }',
    ];
    await writeFile(join(repoDir, 'src', 'index.ts'), "export * from './calc.js';\n", 'utf8');
    await writeFile(join(repoDir, 'src', 'calc.ts'), `${buggyLines.join('\n')}\n`, 'utf8');
    await writeFile(
      join(repoDir, 'tests', 'calc.test.ts'),
      'import { expect, it } from "vitest";\nit("base", () => expect(1).toBe(1));\n',
      'utf8',
    );
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'chore: initial buggy']);

    // Single-file fix: commit fixing f1 (x - 1 -> x + 1)
    const fixedLines = [
      'export function f1(x: number): number { return x + 1; }',
      ...buggyLines.slice(1),
    ];
    const sourceText = `${fixedLines.join('\n')}\n`;
    await writeFile(join(repoDir, 'src', 'calc.ts'), sourceText, 'utf8');
    await git(repoDir, ['add', 'src/calc.ts']);
    await git(repoDir, ['commit', '-m', 'fix: f1 should add 1 instead of subtracting']);

    const makeAllMutants = (status: 'Survived' | 'Killed') =>
      Array.from({ length: 10 }, (_, idx) => ({
        id: `m-idx-${idx + 1}`,
        mutatorName: 'ArithmeticOperator',
        replacement: '-',
        status,
        location: { start: { line: idx + 1, column: 49 }, end: { line: idx + 1, column: 50 } },
      }));

    let killedIds = new Set<string>();
    const strykerExec: StrykerExec = async (_cmd, _args, opts) => {
      const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
      const mutants = makeAllMutants('Survived').map((m) => ({
        ...m,
        status: killedIds.has(m.id) ? 'Killed' : 'Survived',
      }));
      await writeFile(
        reportPath,
        JSON.stringify({
          schemaVersion: '1',
          thresholds: { high: 80, low: 60, break: null },
          files: {
            'src/calc.ts': {
              language: 'typescript',
              source: sourceText,
              mutants,
            },
          },
        }),
        'utf8',
      );
      const future = new Date(Date.now() + 1_000);
      await utimes(reportPath, future, future);
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    const seenPrompts: string[] = [];
    const seenClusterMutantIds: string[][] = [];
    const runWorker: typeof runTirionWorker = async (opts) => {
      seenPrompts.push(opts.context.prompt);
      const ids = opts.context.mutants.map((m) => m.id);
      seenClusterMutantIds.push(ids);
      // Mark all dev mutants as killed when test is written
      for (const id of ids) killedIds.add(id);

      const testFile = join(opts.worktree.worktreePath, 'tests', 'calc.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(
        testFile,
        existing + 'it("f1 adds 1", () => expect(Number("2") + 1).toBe(3));\n',
        'utf8',
      );
      return {
        attempt: opts.attempt,
        sessionId: `sess-m3-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: 'Added f1 test',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, estimatedUsdMicros: 5 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    let stdout = '';
    let stderr = '';
    const io = {
      stdout: { write: (s: string) => { stdout += s; return true; } },
      stderr: { write: (s: string) => { stderr += s; return true; } },
    };

    const exitCode = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--run-id', 'm3-e2e',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--target-project', 'm3-proj',
        '--quality-cmd', 'true',
      ],
      io,
      {
        runsRoot,
        cliDeps: {
          strykerExec,
          gatekeeperStrykerExec: strykerExec,
          runWorker,
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableCandidateVerification: false,
          runReplayVitest: async ({ worktreePath }) => {
            const src = await readFile(join(worktreePath, 'src', 'calc.ts'), 'utf8');
            const testContent = await readFile(join(worktreePath, 'tests', 'calc.test.ts'), 'utf8');
            const hasNewTest = testContent.includes('f1 adds 1');
            const assertions = [
              { fullName: 'base', title: 'base', status: 'passed', failureMessages: [] as string[] },
              ...(hasNewTest
                ? [{
                    fullName: 'f1 adds 1',
                    title: 'f1 adds 1',
                    status: src.includes('return x - 1;') ? 'failed' : 'passed',
                    failureMessages: src.includes('return x - 1;') ? ['AssertionError: expected 1 to be 3'] : [],
                  }]
                : []),
            ];
            const failed = assertions.filter((a) => a.status === 'failed').length;
            return {
              exitCode: failed > 0 ? 1 : 0,
              stdout: JSON.stringify({
                numTotalTests: assertions.length,
                numFailedTests: failed,
                testResults: [{
                  name: join(worktreePath, 'tests', 'calc.test.ts'),
                  status: failed > 0 ? 'failed' : 'passed',
                  assertionResults: assertions,
                }],
              }),
              stderr: '',
              timedOut: false,
            };
          },
        },
      },
    );

    expect(stderr).toBe('');
    expect(exitCode, `stdout:\n${stdout}`).toBe(0);

    const runDir = join(runsRoot, 'm3-e2e');
    const sealedDir = join(runDir, 'sealed_holdout');
    expect((await lstat(sealedDir)).mode & 0o777).toBe(0o700);

    // Evaluator-only access succeeds; M4 repair access is blocked
    await expect(readSealedHoldoutForEvaluator({
      caller: 'M4_REPAIR',
      runId: 'm3-e2e',
      runsRoot,
    })).rejects.toThrow(HoldoutBoundaryError);

    const evalData = await readSealedHoldoutForEvaluator({
      caller: 'M5_EVALUATOR',
      runId: 'm3-e2e',
      runsRoot,
    });
    const holdoutEntry = evalData.shards['src/calc.ts']!;
    expect(holdoutEntry.devCount).toBe(7);
    expect(holdoutEntry.sealedValidationCount).toBe(2);
    expect(holdoutEntry.finalUnseenCount).toBe(1);

    // No-leak check: neither Tirion prompts nor repair logs contain sealed/final mutant IDs or sealed_holdout path
    const sealedIds = [
      ...holdoutEntry.sealedValidation.map((m) => m.id),
      ...holdoutEntry.finalUnseen.map((m) => m.id),
    ];
    const logText = await readFile(join(runDir, 'night-shift.log'), 'utf8');
    for (const prompt of seenPrompts) {
      expect(prompt).not.toContain('sealed_holdout');
      for (const sid of sealedIds) {
        expect(prompt).not.toContain(sid);
      }
    }
    expect(logText).not.toContain('sealed_holdout');
    for (const sid of sealedIds) {
      expect(logText).not.toContain(sid);
    }

    // Historical replay evidence persisted & linked on checkpoint (< 1 MiB)
    const replayRaw = await readFile(join(runDir, 'historical-replay.json'), 'utf8');
    const replayDoc = JSON.parse(replayRaw) as PersistedHistoricalReplayEvidence;
    expect(replayDoc.entries['src/calc.ts']?.totals).toMatchObject({
      mined: 1,
      replayed: 1,
      assertionRegressions: 1,
      infraCompileFailures: 0,
    });

    const ckptPath = join(runDir, 'nightshift-state.json');
    expect((await stat(ckptPath)).size).toBeLessThan(MAX_CHECKPOINT_BYTES);
    const ckpt = JSON.parse(await readFile(ckptPath, 'utf8')) as Checkpoint;
    expect(ckpt.sealedHoldoutRef?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ckpt.historicalReplayRef?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await git(repoDir, ['status', '--short'])).toBe('');

    // Resume succeeds cleanly without re-running Surgeon
    const prevPromptCount = seenPrompts.length;
    const resumeCode = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--resume', 'm3-e2e',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--target-project', 'm3-proj',
        '--quality-cmd', 'true',
      ],
      io,
      {
        runsRoot,
        cliDeps: {
          strykerExec,
          gatekeeperStrykerExec: strykerExec,
          runWorker,
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableCandidateVerification: false,
        },
      },
    );
    expect(resumeCode).toBe(0);
    expect(seenPrompts).toHaveLength(prevPromptCount);

    // Tampered sealed_holdout fails integrity check on resume
    const manifestPath = join(sealedDir, 'manifest.json');
    await writeFile(manifestPath, `${await readFile(manifestPath, 'utf8')} `, 'utf8');
    const tamperedResumeCode = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--resume', 'm3-e2e',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--target-project', 'm3-proj',
        '--quality-cmd', 'true',
      ],
      io,
      {
        runsRoot,
        cliDeps: {
          strykerExec,
          gatekeeperStrykerExec: strykerExec,
          runWorker,
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableCandidateVerification: false,
        },
      },
    );
    expect(tamperedResumeCode).toBe(1);
  }, 30_000);

  it('sanitizes/blocks holdout leaks on retry feedback and handles historical replay error gracefully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lazydev-m3-retry-'));
    tempDirs.push(dir);
    const repoDir = join(dir, 'repo');
    const runsRoot = join(dir, 'runs');

    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(join(repoDir, 'tests'), { recursive: true });
    await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });

    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'LazyDev M3 Retry']);
    await git(repoDir, ['config', 'user.email', 'm3r@lazydev.local']);
    await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n.nightshift-worktrees/\n', 'utf8');
    await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'm3-retry', private: true }), 'utf8');
    await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const lines = [
      'export function g1(x: number): number { return x + 1; }',
      'export function g2(x: number): number { return x + 2; }',
      'export function g3(x: number): number { return x + 3; }',
      'export function g4(x: number): number { return x + 4; }',
    ];
    const sourceText = `${lines.join('\n')}\n`;
    await writeFile(join(repoDir, 'src', 'index.ts'), "export * from './g.js';\n", 'utf8');
    await writeFile(join(repoDir, 'src', 'g.ts'), sourceText, 'utf8');
    await writeFile(
      join(repoDir, 'tests', 'g.test.ts'),
      'import { expect, it } from "vitest";\nit("base", () => expect(1).toBe(1));\n',
      'utf8',
    );
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'chore: init']);

    const killedIds = new Set<string>();
    const strykerExec: StrykerExec = async (_cmd, _args, opts) => {
      const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
      const mutants = Array.from({ length: 4 }, (_, idx) => ({
        id: `m-g-${idx + 1}`,
        mutatorName: 'ArithmeticOperator',
        replacement: '-',
        status: killedIds.has(`m-g-${idx + 1}`) ? 'Killed' : 'Survived',
        location: { start: { line: idx + 1, column: 49 }, end: { line: idx + 1, column: 50 } },
      }));
      await writeFile(
        reportPath,
        JSON.stringify({
          schemaVersion: '1',
          thresholds: { high: 80, low: 60, break: null },
          files: { 'src/g.ts': { language: 'typescript', source: sourceText, mutants } },
        }),
        'utf8',
      );
      const future = new Date(Date.now() + 1_000);
      await utimes(reportPath, future, future);
      return { code: 0, stdout: 'ok', stderr: '' };
    };

    let testCalls = 0;
    const runWorker: typeof runTirionWorker = async (opts) => {
      for (const m of opts.context.mutants) killedIds.add(m.id);
      const testFile = join(opts.worktree.worktreePath, 'tests', 'g.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(
        testFile,
        `${existing}it("g attempt ${opts.attempt}", () => expect(Number("1") + ${opts.attempt}).toBe(${1 + opts.attempt}));\n`,
        'utf8',
      );
      return {
        attempt: opts.attempt,
        sessionId: `sess-retry-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: 'Added g test',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 50, outputTokens: 25, reasoningOutputTokens: 0, estimatedUsdMicros: 2 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    const io = {
      stdout: { write: () => true },
      stderr: { write: () => true },
    };

    // Pre-seed tampered historical-replay.json so replay fails integrity check gracefully
    const runDir = join(runsRoot, 'm3-retry');
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'historical-replay.json'), '{bad json', 'utf8');

    const code = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--run-id', 'm3-retry',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--target-project', 'm3-retry',
        '--quality-cmd', 'true',
      ],
      io,
      {
        runsRoot,
        cliDeps: {
          strykerExec,
          gatekeeperStrykerExec: strykerExec,
          runWorker,
          runTests: async () => {
            testCalls += 1;
            if (testCalls === 1) {
              return { exitCode: 1, stdout: '', stderr: 'sealed_holdout fail on attempt 1', timedOut: false };
            }
            return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
          },
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableCandidateVerification: false,
        },
      },
    );

    expect(code).toBe(0);
    expect(testCalls).toBe(2);
    const logText = await readFile(join(runDir, 'night-shift.log'), 'utf8');
    expect(logText).toContain('Historical replay skipped');
  }, 30_000);
});
