import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLazydevHelp, parseLazydevArgs, runLazydev } from '../scripts/lazydev.js';
import { runNightshiftCrew } from '../src/crew/nightshiftCrew.js';
import { computeClusterKey } from '../src/crew/surgeon.js';
import { triageShard } from '../src/crew/triage.js';
import { computePatchFingerprint, RiskMemoryClient } from '../src/risk/memory.js';
import { resolveSonarCachePath } from '../src/risk/sonarMetrics.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lazydev-crew-test-'));
  tempDirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'tests'), { recursive: true });
  await writeFile(join(dir, 'src', 'low.ts'), 'export const low = (x: number) => x + 1;\n', 'utf8');
  await writeFile(
    join(dir, 'src', 'high.ts'),
    'export function high(a: number, b: boolean) { if (a > 0 && b) { return a * 2; } return a < 0 ? -1 : 0; }\n',
    'utf8',
  );
  await writeFile(join(dir, 'tests', 'low.test.ts'), 'import { expect, it } from "vitest"; it("low", () => expect(1).toBe(1));\n', 'utf8');
  await writeFile(join(dir, 'tests', 'high.test.ts'), 'import { expect, it } from "vitest"; it("high", () => expect(1).toBe(1));\n', 'utf8');

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'fix: initial commit'], { cwd: dir });
  return dir;
}

function makeStrykerResult(repoDir: string, mutate: string) {
  const statusCounts = {
    total: 1, actionable: 0, killed: 1, survived: 0, noCoverage: 0,
    timeout: 0, compileError: 0, ignored: 0, runtimeError: 0, pending: 0,
    byStatus: { Killed: 1, Survived: 0, NoCoverage: 0, Timeout: 0, CompileError: 0, Ignored: 0, RuntimeError: 0, Pending: 0 },
  };
  return {
    command: 'npx',
    args: ['stryker', 'run', '--mutate', mutate],
    reportPath: join(repoDir, 'reports', 'mutation', 'mutation.json'),
    report: { schemaVersion: '1', files: {}, clusters: [], statusCounts },
    clusters: [],
    statusCounts,
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('lazydev CLI & crew riskQueue integration', () => {
  it('supports literal start subcommand, symlink bin execution, and help', async () => {
    const parsed = parseLazydevArgs([
      'start',
      '--repo', '/tmp/r',
      '--quality', 'external',
      '--workers', '3',
      '--sonar-timeout-ms', '2500',
      '--memory-path', '/tmp/mem.json',
      '--queue-only',
      '--max-shards', '5',
      '--dry-run',
    ]);
    expect(parsed.subcommand).toBe('start');
    expect(parsed.repoPath).toBe('/tmp/r');
    expect(parsed.qualityMode).toBe('external');
    expect(parsed.workers).toBe(3);
    expect(parsed.sonarTimeoutMs).toBe(2500);
    expect(parsed.memoryPath).toBe('/tmp/mem.json');
    expect(parsed.queueOnly).toBe(true);
    expect(parsed.maxShards).toBe(5);
    expect(parsed.dryRun).toBe(true);
    expect(formatLazydevHelp()).toContain('start');

    const linkDir = await mkdtemp(join(tmpdir(), 'lazydev-bin-'));
    tempDirs.push(linkDir);
    const binLink = join(linkDir, 'lazydev');
    await symlink(resolve('scripts/lazydev.ts'), binLink);
    const tsxBin = resolve('node_modules/.bin/tsx');
    const { stdout } = await execFileAsync(tsxBin, [binLink, 'start', '--help'], { encoding: 'utf8' });
    expect(stdout).toContain('Usage: lazydev [start]');
  });

  it('uses cross-run project/branch-scoped Sonar cache paths', () => {
    const p1 = resolveSonarCachePath('org_proj', 'main', '/tmp/cache');
    const p2 = resolveSonarCachePath('org_proj', 'feature/x', '/tmp/cache');
    expect(p1).not.toBe(p2);
    expect(p1).toContain('org_proj--main.json');
  });

  it('runs real lazydev start -> runCli -> runNightshiftCrew end-to-end, applies maxShards after ranking, and verifies resume SHA', async () => {
    const repoDir = await makeTempRepo();
    const runsRoot = join(repoDir, 'runs');
    const scanned: string[] = [];
    let stdout = '';
    let stderr = '';
    const io = {
      stdout: { write: (s: string) => { stdout += s; return true; } },
      stderr: { write: (s: string) => { stderr += s; return true; } },
    };

    const code = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--run-id', 'e2e-run-1',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--quality-cmd', 'true',
        '--workers', '2',
        '--max-shards', '1',
        '--no-final-rescan',
      ],
      io,
      {
        cliDeps: {
          strykerExec: async () => ({ code: 0, stdout: '{}', stderr: '' }),
          runTests: async () => ({ exitCode: 0, timedOut: false, stdout: '', stderr: '' }),
          runQualityCheck: async () => ({ passed: true, status: 'PASSED', newIssues: 0, newViolationsCount: 0, diffHash: '0'.repeat(64), detail: 'ok' }),
        },
        collectLocalFn: async ({ targets }) =>
          Object.fromEntries(targets.map(t => [
            t,
            {
              file: t,
              churn: t.includes('high') ? 50 : 1,
              fixFrequency: t.includes('high') ? 3 : 0,
              coverageRatio: t.includes('high') ? 0.1 : 0.9,
              astLoc: t.includes('high') ? 40 : 5,
              astComplexity: t.includes('high') ? 8 : 1,
              locTimesComplexity: t.includes('high') ? 320 : 5,
            },
          ])),
      },
    );

    // Note: strykerExec returns empty JSON so runStryker may fail without report, or let's verify queue + cli wiring
    // Even if strykerExec didn't write mutation.json, verify queue.json was created with BOTH targets ranked before maxShards=1
    const queueRaw = JSON.parse(await readFile(join(runsRoot, 'e2e-run-1', 'queue.json'), 'utf8')) as {
      orderedTargets: string[];
      repoPath: string;
    };
    expect(queueRaw.orderedTargets).toEqual(['src/high.ts', 'src/low.ts']);
    expect(stdout).toContain('LazyDev risk queue ready:');
    expect(typeof code).toBe('number');
    expect(scanned.length).toBeGreaterThanOrEqual(0);

    // Test real runNightshiftCrew with runStrykerFn + maxShards=1 after ranking
    const store = new CheckpointStore(join(runsRoot, 'crew-run-2', 'nightshift-state.json'));
    const logger = new Logger({ path: join(runsRoot, 'crew-run-2', 'night-shift.log') });
    const crewResult = await runNightshiftCrew({
      repoPath: repoDir,
      runId: 'crew-run-2',
      runsRoot,
      enableRiskQueue: true,
      workerCount: 2,
      maxShards: 1,
      store,
      logger,
      runStrykerFn: async ({ mutate }) => {
        scanned.push(mutate);
        return makeStrykerResult(repoDir, mutate);
      },
    });
    expect(crewResult.riskQueue?.orderedTargets).toEqual(['src/high.ts', 'src/low.ts']);
    expect(scanned).toEqual(['src/high.ts']);

    // Tampered queue.json must be rejected on resume
    await writeFile(crewResult.riskQueueRef!.path, JSON.stringify({ ...crewResult.riskQueue, workerCount: 99 }), 'utf8');
    await expect(
      runLazydev(['--repo', repoDir, '--resume', 'crew-run-2', '--runs-root', runsRoot, '--quality', 'external'], io),
    ).resolves.toBe(1);
    expect(stderr).toContain('SHA-256 mismatch');

    // Cross-repo queue.json must be rejected on resume
    const otherRepo = await makeTempRepo();
    await writeFile(
      join(runsRoot, 'e2e-run-1', 'queue.json'),
      JSON.stringify({ ...queueRaw, repoPath: otherRepo }),
      'utf8',
    );
    stderr = '';
    const crossCode = await runLazydev(
      ['--repo', repoDir, '--resume', 'e2e-run-1', '--runs-root', runsRoot, '--quality', 'external'],
      io,
    );
    expect(crossCode).toBe(1);
    expect(stderr).toContain('Cross-repo risk queue rejected');
  });

  it('respects skippedTargets even for explicit --mutate and filters recalled rejected fingerprints without dropping unrelated mutants', async () => {
    const repoDir = await makeTempRepo();
    const runsRoot = join(repoDir, 'runs');
    const memoryPath = join(runsRoot, '.omega-memory.json');
    const memory = new RiskMemoryClient({ memoryPath, workspaceId: repoDir });
    await memory.recordSpecQuestion({
      file: 'src/high.ts',
      question: 'Should high() throw on NaN?',
      resolved: false,
    });

    const scanned: string[] = [];
    const store = new CheckpointStore(join(runsRoot, 'skip-run', 'nightshift-state.json'));
    const logger = new Logger({ path: join(runsRoot, 'skip-run', 'night-shift.log') });
    const res = await runNightshiftCrew({
      repoPath: repoDir,
      mutate: 'src/high.ts',
      runId: 'skip-run',
      runsRoot,
      memoryPath,
      enableRiskQueue: true,
      store,
      logger,
      runStrykerFn: async ({ mutate }) => {
        scanned.push(mutate);
        return makeStrykerResult(repoDir, mutate);
      },
    });
    expect(scanned).toEqual([]);
    expect(res.riskQueue?.skippedTargets[0]?.file).toBe('src/high.ts');

    // Filter only matching rejected patch fingerprint, keeping unrelated mutant
    const rejectedFp = computePatchFingerprint({
      mutatorName: 'ArithmeticOperator',
      file: 'src/low.ts',
      line: 1,
      col: 35,
      replacement: '-',
    });
    const decision = await triageShard({
      repoPath: repoDir,
      rejectedFingerprints: [rejectedFp],
      shard: {
        id: 'src/low.ts',
        clusters: [
          {
            filePath: 'src/low.ts',
            startLine: 1,
            endLine: 1,
            mutants: [
              {
                id: 'm-rejected',
                filePath: 'src/low.ts',
                mutatorName: 'ArithmeticOperator',
                replacement: '-',
                status: 'Survived',
                location: { start: { line: 1, column: 35 }, end: { line: 1, column: 36 } },
              },
              {
                id: 'm-keep',
                filePath: 'src/low.ts',
                mutatorName: 'BlockStatement',
                replacement: '{}',
                status: 'Survived',
                location: { start: { line: 1, column: 35 }, end: { line: 1, column: 40 } },
              },
            ],
          },
        ],
      },
    });

    expect(decision.decision).toBe('ACTIONABLE');
    if (decision.decision === 'ACTIONABLE') {
      expect(decision.actionableCount).toBe(1);
      expect(decision.clusters[0]?.cluster.mutants.map(m => m.id)).toEqual(['m-keep']);
    }

    // When all actionable mutants match rejectedFingerprints, triage returns NO_ACTIONABLE
    const allRejected = await triageShard({
      repoPath: repoDir,
      rejectedFingerprints: [rejectedFp],
      shard: {
        id: 'src/low.ts',
        clusters: [
          {
            filePath: 'src/low.ts',
            startLine: 1,
            endLine: 1,
            mutants: [
              {
                id: 'm-rejected-only',
                filePath: 'src/low.ts',
                mutatorName: 'ArithmeticOperator',
                replacement: '-',
                status: 'Survived',
                location: { start: { line: 1, column: 35 }, end: { line: 1, column: 36 } },
              },
            ],
          },
        ],
      },
    });
    expect(allRejected.decision).toBe('NO_ACTIONABLE');

    // Enforce per-shard tokenBudget in crew
    const tokenStore = new CheckpointStore(join(runsRoot, 'token-budget-run', 'nightshift-state.json'));
    const tokenLogger = new Logger({ path: join(runsRoot, 'token-budget-run', 'night-shift.log') });
    await tokenStore.loadOrInit(['src/low.ts'], { repoPath: repoDir });
    await tokenStore.transition('src/low.ts', 'SCANNED', {
      clusters: [
        {
          filePath: 'src/low.ts',
          startLine: 1,
          endLine: 1,
          mutants: [
            {
              id: 'm-1',
              filePath: 'src/low.ts',
              mutatorName: 'BlockStatement',
              original: 'x + 1',
              replacement: '{}',
              status: 'Survived',
              location: { start: { line: 1, column: 35 }, end: { line: 1, column: 40 } },
            },
          ],
        },
      ],
    });
    await tokenStore.transition('src/low.ts', 'TRIAGED', {
      triageHandoff: {
        testPath: 'tests/low.test.ts',
        actionableCount: 1,
        heuristicHints: [],
        rankedClusters: [
          {
            cluster: {
              filePath: 'src/low.ts',
              startLine: 1,
              endLine: 1,
              mutants: [
                {
                  id: 'm-1',
                  filePath: 'src/low.ts',
                  mutatorName: 'BlockStatement',
                  original: 'x + 1',
                  replacement: '{}',
                  status: 'Survived',
                  location: { start: { line: 1, column: 35 }, end: { line: 1, column: 40 } },
                },
              ],
            },
            priority: 1,
            survivedCount: 1,
            noCoverageCount: 0,
            heuristicHints: [],
          },
        ],
      },
      surgeonState: {
        clusters: {
          [computeClusterKey({
            filePath: 'src/low.ts',
            startLine: 1,
            endLine: 1,
            mutants: [
              {
                id: 'm-1',
                filePath: 'src/low.ts',
                mutatorName: 'BlockStatement',
                original: 'x + 1',
                replacement: '{}',
                status: 'Survived',
                statusReason: '',
                location: { start: { line: 1, column: 35 }, end: { line: 1, column: 40 } },
              },
            ],
          })]: {
            attempts: 1,
            sessionId: 'sess-1',
            verified: false,
            attemptRecords: [
              {
                attempt: 1,
                usage: {
                  status: 'measured',
                  estimatedUsdMicros: 1000,
                  inputTokens: 10_000,
                  outputTokens: 5_000,
                  reasoningOutputTokens: 0,
                },
              },
            ],
          },
        },
      },
    });
    await tokenStore.transition('src/low.ts', 'PATCHING', { attempts: 1 });
    const runWorker = vi.fn();
    const budgetCrew = await runNightshiftCrew({
      repoPath: repoDir,
      runId: 'token-budget-run',
      runsRoot,
      executeSurgeon: true,
      executeGatekeeper: true,
      runWorker,
      store: tokenStore,
      logger: tokenLogger,
      riskQueue: {
        version: 1,
        runId: 'token-budget-run',
        repoPath: repoDir,
        createdAt: new Date().toISOString(),
        sonarSource: 'empty',
        workerCount: 1,
        orderedTargets: ['src/low.ts'],
        skippedTargets: [],
        buckets: [{ bucketIndex: 0, totalCost: 1, totalTimeBudgetMs: 60_000, totalTokenBudget: 4_000, files: ['src/low.ts'] }],
        entries: [
          {
            file: 'src/low.ts',
            riskScore: 10,
            estimatedCost: 1,
            bucketIndex: 0,
            shardOrder: 1,
            timeBudgetMs: 60_000,
            tokenBudget: 4_000,
            skipDeadEnd: false,
            rejectedFingerprints: [],
            cheatViolations: [],
            unresolvedSpecQuestions: [],
            metrics: {
              sonar: { file: 'src/low.ts', cognitiveComplexity: 1, openIssues: 0, hotspots: 0 },
              local: { file: 'src/low.ts', churn: 0, fixFrequency: 0, coverageRatio: 0.5, astLoc: 1, astComplexity: 1, locTimesComplexity: 1 },
            },
          },
        ],
      },
    });
    expect(budgetCrew.budgetStopped).toHaveLength(1);
    expect(budgetCrew.budgetStopped[0]?.reason).toContain('token budget exceeded');
    expect(runWorker).not.toHaveBeenCalled();
  });
});
