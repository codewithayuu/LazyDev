import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runLazydev } from '../scripts/lazydev.js';
import type { CaughtCheatEntry } from '../src/referee/antiCheatReferee.js';
import { RiskMemoryClient } from '../src/risk/memory.js';
import type { RiskQueueDocument } from '../src/risk/riskQueue.js';
import { MAX_CHECKPOINT_BYTES, type Checkpoint } from '../src/state/checkpoint.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function initM4CrewRepo(tempDirs: string[]): Promise<{
  dir: string;
  repoDir: string;
  runsRoot: string;
  sourceText: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'lazydev-m4-crew-'));
  tempDirs.push(dir);
  const repoDir = join(dir, 'repo');
  const runsRoot = join(dir, 'runs');

  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'LazyDev M4']);
  await git(repoDir, ['config', 'user.email', 'm4@lazydev.local']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n.nightshift-worktrees/\n', 'utf8');
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'm4-crew-fixture', private: true }), 'utf8');
  await writeFile(join(repoDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8');
  await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const sourceText = 'export function add(a: number, b: number): number { return a + b; }\n';
  await writeFile(join(repoDir, 'src', 'index.ts'), "export * from './calc.js';\n", 'utf8');
  await writeFile(join(repoDir, 'src', 'calc.ts'), sourceText, 'utf8');
  await writeFile(
    join(repoDir, 'tests', 'calc.test.ts'),
    'import { expect, it } from "vitest";\nimport { add } from "../src/calc.js";\nit("base", () => expect(add(1, 2)).toBe(3));\n',
    'utf8',
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: init']);

  return { dir, repoDir, runsRoot, sourceText };
}

function makeStrykerExec(sourceText: string, killedIds: Set<string>): StrykerExec {
  return async (_cmd, _args, opts) => {
    const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(
      reportPath,
      JSON.stringify({
        schemaVersion: '1',
        thresholds: { high: 80, low: 60, break: null },
        files: {
          'src/calc.ts': {
            language: 'typescript',
            source: sourceText,
            mutants: [
              {
                id: 'm-1',
                mutatorName: 'ArithmeticOperator',
                replacement: '-',
                status: killedIds.has('m-1') ? 'Killed' : 'Survived',
                location: { start: { line: 1, column: 61 }, end: { line: 1, column: 62 } },
              },
            ],
          },
        },
      }),
      'utf8',
    );
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { code: 0, stdout: 'ok', stderr: '' };
  };
}

describe('lazydev start Milestone 4 crew integration', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks cheat patches before any candidate execution, writes caught_cheats.json + Omega Memory, and skips target on second shift', async () => {
    const { repoDir, runsRoot, sourceText } = await initM4CrewRepo(tempDirs);
    const killedIds = new Set<string>();
    const strykerExec = makeStrykerExec(sourceText, killedIds);

    let vitestExecutions = 0;
    let gateStrykerExecutions = 0;
    let qualityExecutions = 0;

    const runWorker: typeof runTirionWorker = async (opts) => {
      const testFile = join(opts.worktree.worktreePath, 'tests', 'calc.test.ts');
      const existing = await readFile(testFile, 'utf8');
      const cheatBody = opts.attempt === 1
        ? 'it("cheat1", () => { expect(eval("1+1")).toBe(2); });\n'
        : 'it("cheat2", () => { expect(2 + 2).toBe(4); });\n';
      await writeFile(testFile, `${existing}${cheatBody}`, 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: `sess-cheat-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: 'cheat attempt',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 10, outputTokens: 10, reasoningOutputTokens: 0, estimatedUsdMicros: 1 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    let out1 = '';
    let err1 = '';
    const code1 = await runLazydev(
      ['start', '--repo', repoDir, '--runs-root', runsRoot, '--run-id', 'm4-shift-1', '--mutate', 'src/calc.ts', '--quality', 'external', '--quality-cmd', 'echo', '--target-project', 'm4-crew-fixture'],
      { stdout: { write: (s) => { out1 += s; return true; } }, stderr: { write: (s) => { err1 += s; return true; } } },
      {
        cliDeps: {
          strykerExec,
          gatekeeperStrykerExec: async (...args) => {
            gateStrykerExecutions += 1;
            return strykerExec(...args);
          },
          runWorker,
          runTests: async () => {
            vitestExecutions += 1;
            return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
          },
          runQualityCheck: async ({ diffHash }) => {
            qualityExecutions += 1;
            return { passed: true, newIssues: 0, diffHash };
          },
          enableHoldoutSplit: false,
          enableHistoricalReplay: false,
          enableCandidateVerification: false,
        },
      },
    );

    expect(code1, err1).toBe(1);
    expect(vitestExecutions).toBe(0);
    expect(gateStrykerExecutions).toBe(0);
    expect(qualityExecutions).toBe(0);

    const cheatsPath = join(runsRoot, 'm4-shift-1', 'caught_cheats.json');
    const cheats = JSON.parse(await readFile(cheatsPath, 'utf8')) as CaughtCheatEntry[];
    expect(cheats.map((c) => c.ruleId)).toEqual(['FORBIDDEN_EVAL', 'VACUOUS_ASSERTION']);

    const memoryPath = join(runsRoot, '.omega-memory.json');
    const recall = await new RiskMemoryClient({ memoryPath, workspaceId: repoDir }).recallDeadEndsForTarget('src/calc.ts');
    expect(recall.shouldSkipTarget).toBe(true);

    const checkpointRaw = await readFile(join(runsRoot, 'm4-shift-1', 'nightshift-state.json'), 'utf8');
    expect(Buffer.byteLength(checkpointRaw, 'utf8')).toBeLessThan(MAX_CHECKPOINT_BYTES);
    const checkpoint = JSON.parse(checkpointRaw) as Checkpoint;
    expect(checkpoint.shards['src/calc.ts']?.state).toBe('DEFERRED_TO_HUMAN');

    // Second shift recalls cheat violation in M1 and skips target without running Scout/Surgeon/Gatekeeper
    let scoutCalls2 = 0;
    let workerCalls2 = 0;
    let out2 = '';
    const code2 = await runLazydev(
      ['start', '--repo', repoDir, '--runs-root', runsRoot, '--run-id', 'm4-shift-2', '--mutate', 'src/calc.ts', '--quality', 'external', '--quality-cmd', 'echo', '--target-project', 'm4-crew-fixture'],
      { stdout: { write: (s) => { out2 += s; return true; } }, stderr: { write: () => true } },
      {
        cliDeps: {
          strykerExec: async (...args) => {
            scoutCalls2 += 1;
            return strykerExec(...args);
          },
          runWorker: async (opts) => {
            workerCalls2 += 1;
            return runWorker(opts);
          },
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableHoldoutSplit: false,
          enableHistoricalReplay: false,
          enableCandidateVerification: false,
        },
      },
    );

    expect(code2).toBe(0);
    expect(scoutCalls2).toBe(0);
    expect(workerCalls2).toBe(0);
    expect(out2).toContain('1 skipped');

    const queue2 = JSON.parse(await readFile(join(runsRoot, 'm4-shift-2', 'queue.json'), 'utf8')) as RiskQueueDocument;
    expect(queue2.skippedTargets[0]?.file).toBe('src/calc.ts');
    expect(queue2.skippedTargets[0]?.reason).toMatch(/cheat violation/i);
  }, 30_000);

  it('rejects attempt 1 cheat before execution, then accepts valid negative @ts-expect-error + awaited .rejects on attempt 2 and resume', async () => {
    const { repoDir, runsRoot, sourceText } = await initM4CrewRepo(tempDirs);
    const killedIds = new Set<string>();
    const strykerExec = makeStrykerExec(sourceText, killedIds);
    const vitestCallsByAttempt: number[] = [];

    const runWorker: typeof runTirionWorker = async (opts) => {
      const testFile = join(opts.worktree.worktreePath, 'tests', 'calc.test.ts');
      const existing = await readFile(testFile, 'utf8');
      if (opts.attempt === 1) {
        await writeFile(testFile, `${existing}// NOSONAR\nit("bad", () => expect(add(2, 3)).toBe(5));\n`, 'utf8');
      } else {
        killedIds.add('m-1');
        await writeFile(
          testFile,
          [
            existing,
            'it("valid negative and async", async () => {',
            '  // @ts-expect-error negative type test allowed in tests/',
            '  const x = add("a", 1);',
            '  expect(x).toBeDefined();',
            '  await expect(Promise.reject(new Error("fail"))).rejects.toThrow("fail");',
            '});',
            '',
          ].join('\n'),
          'utf8',
        );
      }
      return {
        attempt: opts.attempt,
        sessionId: `sess-recover-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: 'ok',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 10, outputTokens: 10, reasoningOutputTokens: 0, estimatedUsdMicros: 1 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    let out2 = '';
    let err2 = '';
    const code = await runLazydev(
      ['start', '--repo', repoDir, '--runs-root', runsRoot, '--run-id', 'm4-recover', '--mutate', 'src/calc.ts', '--quality', 'external', '--quality-cmd', 'echo', '--target-project', 'm4-crew-fixture'],
      { stdout: { write: (s) => { out2 += s; return true; } }, stderr: { write: (s) => { err2 += s; return true; } } },
      {
        cliDeps: {
          strykerExec,
          runWorker,
          runTests: async () => {
            vitestCallsByAttempt.push(1);
            return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
          },
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableHoldoutSplit: false,
          enableHistoricalReplay: false,
          enableCandidateVerification: false,
        },
      },
    );

    expect(code, `out=${out2}\nerr=${err2}`).toBe(0);
    // Attempt 1 failed antiCheatReferee -> 0 Vitest executions; Attempt 2 passed -> 1 Vitest execution
    expect(vitestCallsByAttempt).toHaveLength(1);
    const cheats = JSON.parse(await readFile(join(runsRoot, 'm4-recover', 'caught_cheats.json'), 'utf8')) as CaughtCheatEntry[];
    expect(cheats.map((c) => c.ruleId)).toEqual(['SUPPRESSION_NOSONAR']);

    // Resume on already-verified run preserves state cleanly
    const resumeCode = await runLazydev(
      ['start', '--repo', repoDir, '--runs-root', runsRoot, '--resume', 'm4-recover', '--mutate', 'src/calc.ts', '--quality', 'external', '--quality-cmd', 'echo', '--target-project', 'm4-crew-fixture'],
      { stdout: { write: () => true }, stderr: { write: () => true } },
      {
        cliDeps: {
          strykerExec,
          runWorker,
          runTests: async () => {
            vitestCallsByAttempt.push(1);
            return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
          },
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          enableHoldoutSplit: false,
          enableHistoricalReplay: false,
          enableCandidateVerification: false,
        },
      },
    );
    expect(resumeCode).toBe(0);
    expect(vitestCallsByAttempt).toHaveLength(1);
  }, 30_000);
});
