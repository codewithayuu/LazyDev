import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runNightshiftCrew } from '../src/crew/nightshiftCrew.js';
import {
  buildMorningReportData,
  loadMorningReportData,
  loadVerifiedVerificationEvidence,
  parseStructuredLogText,
  type NightshiftCheckpoint,
} from '../src/report/evidence.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let statePath: string;
let logPath: string;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-m4a-'));
  repoDir = join(tempRoot, 'repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('aggregates multi-attempt costs, verified kills, NO_ACTIONABLE vs EQUIVALENT_SKIP, deferred stops, and never invents savings', () => {
  const checkpoint: NightshiftCheckpoint = {
    version: 1,
    repoPath: '/tmp/radashi-copy',
    createdAt: '2026-12-17T01:00:00.000Z',
    updatedAt: '2026-12-17T01:15:00.000Z',
    shards: {
      'src/a.ts': {
        id: 'src/a.ts',
        state: 'VERIFIED',
        clusters: [],
        attempts: 2,
        revision: 4,
        commitSha: 'commit_a',
        statusCounts: { total: 10, killed: 8, survived: 2, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
        createdAt: '2026-12-17T01:00:00.000Z',
        updatedAt: '2026-12-17T01:05:00.000Z',
        surgeonState: {
          clusters: {
            'k1': {
              clusterKey: 'k1',
              testPath: 'tests/a.test.ts',
              attempts: 2,
              verified: true,
              commitSha: 'commit_a',
              verifiedEvidence: {
                killedMutants: [
                  { id: 'm1', mutatorName: 'ArithmeticOperator', line: 3, replacement: 'x - 1' },
                  { id: 'm2', mutatorName: 'BooleanLiteral', line: 5, replacement: 'false' },
                ],
                vitestSummary: 'pnpm test passed',
                qualityGatePassed: true,
                qualityGateSummary: 'gate=OK newViolations=0',
                diffHash: 'hash_a',
              },
              attemptRecords: [
                {
                  attempt: 1,
                  sessionId: 's1',
                  usage: { status: 'measured', inputTokens: 100, outputTokens: 20, reasoningOutputTokens: 5, estimatedUsdMicros: 1000 },
                  gateCode: 'PARTIAL_KILL',
                  stopReason: '1 mutant survived',
                },
                {
                  attempt: 2,
                  sessionId: 's1',
                  usage: { status: 'measured', inputTokens: 150, outputTokens: 30, reasoningOutputTokens: 10, estimatedUsdMicros: 1500 },
                  outcomeStatus: 'completed',
                },
              ],
            },
          },
        },
      },
      'src/b.ts': {
        id: 'src/b.ts',
        state: 'NO_ACTIONABLE',
        clusters: [],
        attempts: 0,
        revision: 2,
        statusCounts: { total: 5, killed: 5, survived: 0, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
        triageHandoff: { decision: 'NO_ACTIONABLE', reason: '0 survived mutants' },
        createdAt: '2026-12-17T01:00:00.000Z',
        updatedAt: '2026-12-17T01:06:00.000Z',
      },
      'src/c.ts': {
        id: 'src/c.ts',
        state: 'EQUIVALENT_SKIP',
        clusters: [],
        attempts: 0,
        revision: 2,
        statusCounts: { total: 5, killed: 4, survived: 1, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
        triageHandoff: { reason: 'Equivalent clamp boundary' },
        createdAt: '2026-12-17T01:00:00.000Z',
        updatedAt: '2026-12-17T01:07:00.000Z',
      },
      'src/d.ts': {
        id: 'src/d.ts',
        state: 'DEFERRED_TO_HUMAN',
        clusters: [],
        attempts: 1,
        revision: 3,
        statusCounts: { total: 4, killed: 2, survived: 2, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
        lastError: 'QUALITY_UNAVAILABLE: auth failed for super-secret-token-xyz',
        createdAt: '2026-12-17T01:00:00.000Z',
        updatedAt: '2026-12-17T01:15:00.000Z',
      },
    },
  };

  const data = buildMorningReportData({
    checkpoint,
    env: { SONAR_TOKEN: 'super-secret-token-xyz' },
  });

  expect(data.header.incompleteShift).toBe(false);
  expect(data.header.overallQualityGate).toBe('PARTIAL');
  expect(data.header.executionBoundary).toBe('unknown');
  expect(data.header.durationMs).toBe(15 * 60 * 1000);
  expect(data.kpis.shardsTotal).toBe(4);
  expect(data.kpis.shardsVerified).toBe(1);
  expect(data.kpis.shardsNoActionable).toBe(1);
  expect(data.kpis.shardsEquivalentSkipped).toBe(1);
  expect(data.kpis.shardsDeferred).toBe(1);
  expect(data.kpis.mutantsKilledByNightshift).toBe(2);
  expect(data.kpis.mutationScoreBefore).toEqual({ value: 79.17, status: 'measured' });
  expect(data.kpis.mutationScoreAfter).toEqual({ value: null, status: 'unknown' });
  expect(data.kpis.cost).toMatchObject({
    totalInputTokens: 250,
    totalOutputTokens: 50,
    totalReasoningTokens: 15,
    totalUsdMicros: 2500,
    totalUsd: 0.0025,
    measuredAttempts: 2,
    unknownAttempts: 1,
    status: 'partial',
  });
  expect(data.kpis.tokenSavings.status).toBe('not_measured');
  expect(data.verifiedCommits).toHaveLength(1);
  expect(data.verifiedCommits[0]?.killedMutants).toHaveLength(2);
  expect(data.honestStops).toHaveLength(3);
  const deferredRow = data.honestStops.find(s => s.shardId === 'src/d.ts');
  expect(deferredRow?.reason).not.toContain('super-secret-token-xyz');
  expect(deferredRow?.reason).toContain('[REDACTED]');
});

it('handles legacy checkpoints, incomplete shifts, unknown costs/metrics, and simulated recovery logs without inventing scores', () => {
  const legacyCheckpoint: NightshiftCheckpoint = {
    version: 1,
    repoPath: '/tmp/legacy-repo',
    createdAt: '2026-12-17T02:00:00.000Z',
    updatedAt: '2026-12-17T02:10:00.000Z',
    shards: {
      'src/old.ts': {
        id: 'src/old.ts',
        state: 'PATCHING',
        clusters: [],
        attempts: 1,
        revision: 1,
        createdAt: '2026-12-17T02:00:00.000Z',
        updatedAt: '2026-12-17T02:05:00.000Z',
        surgeonState: {
          attempt: 1,
          usage: { status: 'unknown', reason: 'sim' },
        },
      },
    },
  };

  const rawLog = [
    JSON.stringify({ timestamp: '2026-12-17T02:01:00.000Z', localTime: '07:31:00', level: 'info', component: 'Scout', event: 'shard-left-for-recovery', shard: 'src/old.ts', message: 'Interrupted' }),
    'not-valid-json-truncated-line',
    JSON.stringify({ timestamp: '2026-12-17T02:08:00.000Z', localTime: '07:38:00', level: 'info', component: 'Recovery', event: 'recovery-inventory', message: 'Recovered in sim' }),
    JSON.stringify({ timestamp: '2026-12-17T02:09:00.000Z', localTime: '07:39:00', level: 'info', component: 'Scout', event: 'shard-skip-terminal', shard: 'src/done.ts', message: 'Skip' }),
  ].join('\n');

  const parsed = parseStructuredLogText(rawLog);
  expect(parsed).toHaveLength(3);

  const data = buildMorningReportData({
    checkpoint: legacyCheckpoint,
    rawLogText: rawLog,
    simulationMode: true,
  });

  expect(data.header.incompleteShift).toBe(true);
  expect(data.header.overallQualityGate).toBe('UNKNOWN');
  expect(data.header.executionBoundary).toBe('simulated');
  expect(data.kpis.shardsIncomplete).toBe(1);
  expect(data.kpis.mutationScoreBefore).toEqual({ value: null, status: 'unknown' });
  expect(data.kpis.mutationScoreAfter).toEqual({ value: null, status: 'unknown' });
  expect(data.kpis.cost.status).toBe('unknown');
  expect(data.kpis.cost.totalUsd).toBeNull();
  expect(data.recovery.interruptionTimestamp).toBeNull();
  expect(data.recovery.detectionTimestamp).toBe('2026-12-17T02:08:00.000Z');
  expect(data.recovery.events.find(e => e.event === 'shard-left-for-recovery')?.kind).toBe('detection');
  expect(data.recovery.skippedTerminalShards).toEqual(['src/done.ts']);
});

it('tracks observed supervisor-sigkill interruptions and avoids mixing timestamps across multiple recoveries', () => {
  // Crash 1 observed -> Crash 2 unobserved: interruptionTimestamp must stay null (not leak crash 1's timestamp into crash 2)
  const mixedCrashLogs = [
    JSON.stringify({ timestamp: '2026-12-17T02:01:00.000Z', level: 'WARN', component: 'Supervisor', event: 'supervisor-sigkill', shard: 'src/a.ts', message: 'Observed SIGKILL #1' }),
    JSON.stringify({ timestamp: '2026-12-17T02:02:00.000Z', level: 'INFO', component: 'Recovery', event: 'recovery-inventory', message: 'Detected crash #1' }),
    JSON.stringify({ timestamp: '2026-12-17T02:10:00.000Z', level: 'INFO', component: 'Recovery', event: 'recovery-inventory', message: 'Detected crash #2 (unobserved kill)' }),
    JSON.stringify({ timestamp: '2026-12-17T02:10:05.000Z', level: 'INFO', component: 'Scout', event: 'shard-left-for-recovery', shard: 'src/b.ts', message: 'Startup observation' }),
  ].join('\n');

  const mixedData = buildMorningReportData({ checkpoint: null, rawLogText: mixedCrashLogs });
  expect(mixedData.recovery.interruptionTimestamp).toBeNull();
  expect(mixedData.recovery.detectionTimestamp).toBe('2026-12-17T02:10:00.000Z');
  expect(mixedData.recovery.events.map(e => e.kind)).toEqual(['interruption', 'detection', 'detection', 'detection']);

  // Crash 1 observed -> Crash 2 observed: uses Crash 2's paired timestamps
  const twoObservedLogs = [
    JSON.stringify({ timestamp: '2026-12-17T02:01:00.000Z', level: 'WARN', component: 'Supervisor', event: 'supervisor-sigkill', shard: 'src/a.ts', message: 'Observed SIGKILL #1' }),
    JSON.stringify({ timestamp: '2026-12-17T02:02:00.000Z', level: 'INFO', component: 'Recovery', event: 'recovery-inventory', message: 'Detected crash #1' }),
    JSON.stringify({ timestamp: '2026-12-17T02:09:00.000Z', level: 'WARN', component: 'Supervisor', event: 'supervisor-sigkill', shard: 'src/b.ts', message: 'Observed SIGKILL #2' }),
    JSON.stringify({ timestamp: '2026-12-17T02:10:00.000Z', level: 'INFO', component: 'Recovery', event: 'recovery-inventory', message: 'Detected crash #2' }),
  ].join('\n');

  const twoObservedData = buildMorningReportData({ checkpoint: null, rawLogText: twoObservedLogs });
  expect(twoObservedData.recovery.interruptionTimestamp).toBe('2026-12-17T02:09:00.000Z');
  expect(twoObservedData.recovery.detectionTimestamp).toBe('2026-12-17T02:10:00.000Z');
});

it('persists verified kills, quality evidence, and per-attempt usage in real Omega flow and loads MorningReportData', async () => {
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  const source = 'export const fn = (x: number) => (x > 0 ? x + 1 : 0);\n';
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'alpha.ts'), source, 'utf8');
  await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);

  const strykerBin = join(repoDir, 'node_modules', '.bin', 'stryker');
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });
  await writeFile(strykerBin, '#!/usr/bin/env node\n', 'utf8');
  await chmod(strykerBin, 0o755);

  let gkCalls = 0;
  const makeExec = (baseline: boolean): StrykerExec => async (_cmd, _args, options) => {
    gkCalls += baseline ? 0 : 1;
    const status = baseline ? 'Survived' : gkCalls === 1 ? 'Survived' : 'Killed';
    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      schemaVersion: '1.0',
      files: {
        'src/alpha.ts': {
          source,
          mutants: [{
            id: 'm1',
            mutatorName: 'ArithmeticOperator',
            replacement: 'x - 1',
            status,
            location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
          }],
        },
      },
    }), 'utf8');
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };

  const runWorker: typeof runTirionWorker = async (opts) => {
    const testFile = join(opts.worktree.worktreePath, 'tests', 'alpha.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(testFile, existing + `it("a${opts.attempt}", () => { expect(Number("${opts.attempt}")).toBe(${opts.attempt}); });\n`, 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: 'sess_m4a',
      outcomeStatus: 'completed',
      finalText: 'ok',
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured', inputTokens: 60, outputTokens: 15, reasoningOutputTokens: 5, estimatedUsdMicros: 300 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  const crewRes = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: makeExec(true),
    gatekeeperStrykerExec: makeExec(false),
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash, summary: 'gate=OK newIssues=0' }),
  });
  expect(crewRes.verified).toHaveLength(1);

  const report = await loadMorningReportData({ statePath, logPath });
  expect(report.header.overallQualityGate).toBe('PASSED');
  expect(report.kpis.mutantsKilledByNightshift).toBe(1);
  expect(report.kpis.cost.measuredAttempts).toBe(2);
  expect(report.kpis.cost.totalInputTokens).toBe(120);
  expect(report.kpis.cost.totalUsdMicros).toBe(600);
  expect(report.verifiedCommits).toHaveLength(1);
  expect(report.verifiedCommits[0]?.killedMutants[0]).toMatchObject({
    id: 'm1',
    mutatorName: 'ArithmeticOperator',
    line: 1,
    replacement: 'x - 1',
  });
  expect(report.verifiedCommits[0]?.qualityGatePassed).toBe(true);
  expect(report.verifiedCommits[0]?.qualityGateSummary).toContain('gate=OK');
});

it('handles mixed Stryker statuses, partial missing baseline, legacy verified commits, unmarked simulation, and no final scan', () => {
  const checkpoint: NightshiftCheckpoint = {
    version: 1,
    repoPath: '/tmp/repo',
    createdAt: '2026-12-17T03:00:00.000Z',
    updatedAt: '2026-12-17T03:10:00.000Z',
    shards: {
      'src/mixed.ts': {
        id: 'src/mixed.ts',
        state: 'VERIFIED',
        clusters: [
          {
            filePath: 'src/mixed.ts',
            startLine: 1,
            endLine: 5,
            mutants: [
              {
                id: 'm1',
                filePath: 'src/mixed.ts',
                mutatorName: 'ArithmeticOperator',
                original: 'x + 1',
                replacement: 'x - 1',
                status: 'Survived',
                location: { start: { line: 2, column: 1 }, end: { line: 2, column: 5 } },
              },
            ],
          },
        ],
        attempts: 1,
        revision: 3,
        commitSha: 'sha_mixed',
        // valid = 3 (killed) + 1 (timeout) + 1 (survived) + 1 (noCoverage) = 6; detected = 4 -> 66.67%
        // compileError (2) and ignored (2) are excluded from Stryker valid denominator; total = 10 -> killedFraction = 30%
        statusCounts: { total: 10, killed: 3, timeout: 1, survived: 1, noCoverage: 1, compileError: 2, ignored: 2 },
        createdAt: '2026-12-17T03:00:00.000Z',
        updatedAt: '2026-12-17T03:05:00.000Z',
        surgeonState: {
          clusters: {
            k_mixed: {
              clusterKey: 'k_mixed',
              testPath: 'tests/mixed.test.ts',
              attempts: 1,
              sessionId: 'sim_sess_1',
              verified: true,
              commitSha: 'sha_mixed',
              verifiedEvidence: {
                killedMutants: [{ id: 'm1', mutatorName: 'ArithmeticOperator', line: 2, replacement: 'x - 1' }],
                vitestSummary: 'pnpm test passed',
                qualityGatePassed: true,
                qualityGateSummary: 'gate=OK',
                diffHash: 'h_mixed',
              },
            },
          },
        },
      },
      'src/legacy.ts': {
        id: 'src/legacy.ts',
        state: 'VERIFIED',
        clusters: [],
        attempts: 1,
        revision: 2,
        commitSha: 'sha_legacy',
        // Intentionally missing statusCounts & verifiedEvidence
        createdAt: '2026-12-17T03:00:00.000Z',
        updatedAt: '2026-12-17T03:08:00.000Z',
        surgeonState: {
          clusters: {
            k_legacy: {
              clusterKey: 'k_legacy',
              testPath: 'tests/legacy.test.ts',
              attempts: 1,
              verified: true,
              commitSha: 'sha_legacy',
            },
          },
        },
      },
    },
  };

  // Unmarked simulation (simulationMode omitted, but sim_sess_1 in checkpoint) overrides even if liveProvenance=true
  const data = buildMorningReportData({ checkpoint, liveProvenance: true });
  expect(data.header.executionBoundary).toBe('mixed');
  expect(data.kpis.baselineTotalMutants).toBe(10);
  expect(data.kpis.baselineValidMutants).toBe(6);
  expect(data.kpis.baselineDetectedMutants).toBe(4);
  expect(data.kpis.mutationScoreBefore).toEqual({ value: 66.67, status: 'partial' });
  expect(data.kpis.baselineKilledFraction).toEqual({ value: 30, status: 'partial' });
  expect(data.kpis.mutationScoreAfter).toEqual({ value: null, status: 'unknown' });
  expect(data.kpis.projectedMutationScoreAfter).toMatchObject({ value: 83.33, status: 'partial' });
  expect(data.kpis.mutantsKilledByNightshift).toBe(1);

  const legacyRow = data.verifiedCommits.find(c => c.shardId === 'src/legacy.ts');
  expect(legacyRow?.vitestPassed).toBeNull();
  expect(legacyRow?.vitestSummary).toBe('not recorded');
  expect(legacyRow?.qualityGatePassed).toBeNull();
  expect(legacyRow?.qualityGateSummary).toBe('not recorded');

  // Without liveProvenance and without sim markers, defaults to 'unknown' (never infers live from commits alone)
  const noSimCheckpoint = structuredClone(checkpoint);
  delete (noSimCheckpoint.shards['src/mixed.ts']!.surgeonState as { clusters: { k_mixed: { sessionId?: string } } }).clusters.k_mixed.sessionId;
  const unknownBoundary = buildMorningReportData({ checkpoint: noSimCheckpoint });
  expect(unknownBoundary.header.executionBoundary).toBe('unknown');

  // With explicit comparable finalStatusCountsByShard, mutationScoreAfter is measured
  const measuredFinal = buildMorningReportData({
    checkpoint: noSimCheckpoint,
    liveProvenance: true,
    finalStatusCountsByShard: {
      'src/mixed.ts': { total: 10, killed: 4, timeout: 1, survived: 0, noCoverage: 1, compileError: 2, ignored: 2 },
      'src/legacy.ts': { total: 2, killed: 2, timeout: 0, survived: 0, noCoverage: 0, compileError: 0, ignored: 0 },
    },
  });
  expect(measuredFinal.header.executionBoundary).toBe('live');
  expect(measuredFinal.kpis.mutationScoreAfter).toEqual({ value: 87.5, status: 'measured' });

  // Persisted checkpoint.liveProvenance=true attests Live Run even without options.liveProvenance
  const attestedCheckpoint = { ...noSimCheckpoint, liveProvenance: true };
  const attestedLive = buildMorningReportData({ checkpoint: attestedCheckpoint });
  expect(attestedLive.header.executionBoundary).toBe('live');
});

it('loads verified verificationRef artifact, computes touchedFilesMeasuredAfter, and rejects tampered SHA-256/bytes', async () => {
  const { createHash } = await import('node:crypto');
  const evidencePath = join(tempRoot, 'verification-evidence.json');
  const payload = {
    version: 1,
    runId: 'r-ev',
    updatedAt: '2026-01-01T00:00:00.000Z',
    shards: {
      'src/a.ts': {
        k1: {
          shardId: 'src/a.ts',
          clusterKey: 'k1',
          diffHash: 'h1',
          candidateCommitSha: 'a'.repeat(40),
          candidateTreeSha: 'b'.repeat(40),
          baseSha: 'c'.repeat(40),
          branchName: 'nightshift-tmp-a',
          expectedTestPath: 'tests/a.test.ts',
          executionBoundary: 'simulated',
          afterTouchedFileScore: {
            filePath: 'src/a.ts',
            total: 10,
            killed: 8,
            survived: 1,
            timeout: 1,
            noCoverage: 0,
            compileError: 0,
            ignored: 0,
            mutationScore: 90,
          },
        },
      },
    },
  };
  const serialized = JSON.stringify(payload);
  await writeFile(evidencePath, serialized, 'utf8');
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
  const bytes = Buffer.byteLength(serialized, 'utf8');

  const cp: NightshiftCheckpoint = {
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:05:00.000Z',
    liveProvenance: true,
    verificationRef: { path: evidencePath, sha256, bytes },
    shards: {
      'src/a.ts': {
        id: 'src/a.ts',
        state: 'VERIFIED',
        clusters: [],
        attempts: 1,
        commitSha: 'a'.repeat(40),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:05:00.000Z',
      },
    },
  };

  const loaded = await loadVerifiedVerificationEvidence(cp);
  expect(loaded?.runId).toBe('r-ev');

  const report = buildMorningReportData({ checkpoint: cp, verificationEvidence: loaded });
  expect(report.kpis.touchedFilesMeasuredAfter).toEqual({ value: 90, status: 'measured' });
  expect(report.header.executionBoundary).toBe('mixed');

  await expect(
    loadVerifiedVerificationEvidence({ ...cp, verificationRef: { path: evidencePath, sha256: '0'.repeat(64), bytes } }),
  ).rejects.toThrow('SHA-256 mismatch');

  await expect(
    loadVerifiedVerificationEvidence({ ...cp, verificationRef: { path: evidencePath, sha256, bytes: bytes + 1 } }),
  ).rejects.toThrow('byte size mismatch');
});
