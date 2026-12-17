import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, type CliIO } from '../src/cli.js';
import { runScoutPhase } from '../src/crew/scout.js';
import { INTEGRATION_BRANCH } from '../src/git/worktree.js';
import { loadMorningReportData } from '../src/report/evidence.js';
import { FinalRescanError, ingestFinalRescanEvidence, runFinalRescanForShift } from '../src/report/finalRescan.js';
import { runScan } from '../src/scan.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import { parseMutationReport } from '../src/stryker/parser.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

function makeMemoryIO(): { io: CliIO; stdout: () => string; stderr: () => string } {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: { write: (chunk: string | Uint8Array) => { out += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { err += String(chunk); return true; } },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe('finalRescan evidence ingestion & offline report regeneration', () => {
  let tempRoot: string;
  let repoDir: string;
  let statePath: string;
  let logPath: string;
  const sourceCode = 'export const fn = (x: number) => (x > 0 ? x + 1 : 0);\n';

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-final-rescan-'));
    repoDir = join(tempRoot, 'repo');
    statePath = join(tempRoot, '.omega', 'nightshift-state.json');
    logPath = join(tempRoot, 'runs', 'night-shift.log');

    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(join(repoDir, 'tests'), { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await writeFile(join(repoDir, 'src', 'alpha.ts'), sourceCode, 'utf8');
    await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'export {};\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);

    await git(repoDir, ['checkout', '-b', INTEGRATION_BRANCH]);
    await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'export const ok = true;\n', 'utf8');
    await git(repoDir, ['add', 'tests/alpha.test.ts']);
    await git(repoDir, ['commit', '-m', 'test: kill mutant']);
    await git(repoDir, ['checkout', 'main']);
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  function makeFullMutationReport(options: {
    fileKey?: string;
    source?: string;
    actionableStatus?: 'Survived' | 'Killed';
    reverseIds?: boolean;
    substituteKilledReplacement?: string;
    alteredEndColumn?: number;
    duplicateSwap?: boolean;
    extraMutant?: boolean;
  } = {}): string {
    const fileKey = options.fileKey ?? 'src/alpha.ts';
    const killedA = {
      id: options.reverseIds ? 'v-100' : 'base-k-0',
      mutatorName: 'BooleanLiteral',
      replacement: 'false',
      status: 'Killed',
      location: { start: { line: 1, column: 36 }, end: { line: 1, column: 41 } },
    };
    const killedB = {
      id: options.reverseIds ? 'v-101' : 'base-k-1',
      mutatorName: 'EqualityOperator',
      replacement: '>=',
      status: 'Killed',
      location: { start: { line: 1, column: 36 }, end: { line: 1, column: options.alteredEndColumn ?? 37 } },
    };
    const killedTail = Array.from({ length: 8 }, (_, idx) => ({
      id: options.reverseIds ? `v-${200 - idx}` : `base-k-${idx + 2}`,
      mutatorName: 'BooleanLiteral',
      replacement: idx === 0 && options.substituteKilledReplacement ? options.substituteKilledReplacement : 'false',
      status: 'Killed',
      location: { start: { line: 1, column: 36 }, end: { line: 1, column: 41 } },
    }));

    const dupPair = options.duplicateSwap ? [killedB, killedB, killedA] : [killedA, killedA, killedB];
    const mutants = [
      {
        id: options.reverseIds ? 'v-999' : 'base-surv-0',
        mutatorName: 'ArithmeticOperator',
        replacement: 'x - 1',
        status: options.actionableStatus ?? 'Survived',
        location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
      },
      ...dupPair,
      ...killedTail.slice(0, 7),
      {
        id: options.reverseIds ? 'v-001' : 'base-equiv',
        mutatorName: 'StringLiteral',
        replacement: '""',
        status: 'Survived',
        location: { start: { line: 1, column: 1 }, end: { line: 1, column: 7 } },
      },
    ];
    if (options.reverseIds) {
      mutants.reverse();
    }
    if (options.extraMutant) {
      mutants.push({
        id: 'extra',
        mutatorName: 'BooleanLiteral',
        replacement: 'true',
        status: 'Killed',
        location: { start: { line: 1, column: 1 }, end: { line: 1, column: 5 } },
      });
    }
    return JSON.stringify({
      schemaVersion: '1.0',
      files: {
        [fileKey]: {
          source: options.source ?? sourceCode,
          mutants,
        },
      },
    });
  }

  async function seedVerifiedCheckpoint(withFingerprint = true): Promise<{ store: CheckpointStore; promotedSha: string }> {
    const promotedSha = await git(repoDir, ['rev-parse', INTEGRATION_BRANCH]);
    const store = new CheckpointStore(statePath);
    await store.loadOrInit(['src/alpha.ts'], { repoPath: repoDir });
    const parsed = parseMutationReport(makeFullMutationReport({ actionableStatus: 'Survived' }), 'src/alpha.ts');
    const s1 = await store.transition('src/alpha.ts', 'SCANNED', {
      statusCounts: parsed.statusCounts,
      clusters: parsed.clusters,
      ...(withFingerprint ? { baselineFingerprint: parsed.baselineFingerprints?.['src/alpha.ts'] } : {}),
    });
    const s2 = await store.transition('src/alpha.ts', 'TRIAGED', {
      triageHandoff: { testPath: 'tests/alpha.test.ts', actionableCount: 1, rankedClusters: [] },
    }, { revision: s1.revision });
    const s3 = await store.transition('src/alpha.ts', 'PATCHING', { attempts: 1 }, { revision: s2.revision });
    await store.transition('src/alpha.ts', 'VERIFIED', { commitSha: promotedSha }, { revision: s3.revision });
    return { store, promotedSha };
  }

  it('persists compact baseline fingerprint during both runScan and runScout', async () => {
    const baselineRaw = makeFullMutationReport({ actionableStatus: 'Survived' });
    const parsed = parseMutationReport(baselineRaw, 'src/alpha.ts');

    const scanStore = new CheckpointStore(join(tempRoot, 'scan-state.json'));
    const scanLogger = new Logger({ path: join(tempRoot, 'scan.log') });
    await runScan({
      repoPath: repoDir,
      mutate: 'src/alpha.ts',
      store: scanStore,
      logger: scanLogger,
      runStryker: async () => ({
        command: 'stryker',
        args: [],
        reportPath: join(repoDir, 'reports/mutation/mutation.json'),
        report: parsed,
        clusters: parsed.clusters,
        statusCounts: parsed.statusCounts,
        baselineFingerprint: parsed.baselineFingerprints?.['src/alpha.ts'],
      }),
    });
    const scanCp = await scanStore.load();
    expect(scanCp?.shards['src/alpha.ts']?.baselineFingerprint?.identities).toHaveLength(12);
    expect(scanCp?.shards['src/alpha.ts']?.baselineFingerprint?.sourceSha256).toMatch(/^[0-9a-f]{64}$/);

    const scoutStore = new CheckpointStore(join(tempRoot, 'scout-state.json'));
    const scoutLogger = new Logger({ path: join(tempRoot, 'scout.log') });
    await runScoutPhase({
      repoPath: repoDir,
      mutate: 'src/alpha.ts',
      store: scoutStore,
      logger: scoutLogger,
      runStrykerFn: async () => ({
        command: 'stryker',
        args: [],
        reportPath: join(repoDir, 'reports/mutation/mutation.json'),
        report: parsed,
        clusters: parsed.clusters,
        statusCounts: parsed.statusCounts,
        baselineFingerprint: parsed.baselineFingerprints?.['src/alpha.ts'],
      }),
    });
    const scoutCp = await scoutStore.load();
    expect(scoutCp?.shards['src/alpha.ts']?.baselineFingerprint).toEqual(
      scanCp?.shards['src/alpha.ts']?.baselineFingerprint,
    );
  });

  it('ingests full-scope rescan with reordered volatile IDs and enables measured 91.67% in offline --report', async () => {
    const { store, promotedSha } = await seedVerifiedCheckpoint(true);

    const beforeData = await loadMorningReportData({ statePath, logPath });
    expect(beforeData.kpis.mutationScoreBefore).toEqual({ value: 83.33, status: 'measured' });
    expect(beforeData.kpis.mutationScoreAfter).toEqual({ value: null, status: 'unknown' });

    const res = await ingestFinalRescanEvidence({
      store,
      repoPath: repoDir,
      rawMutationReport: makeFullMutationReport({ actionableStatus: 'Killed', reverseIds: true }),
      expectedIntegrationHead: promotedSha,
      now: () => new Date('2026-12-17T06:00:00.000Z'),
    });

    expect(res.finalRescan.integrationHead).toBe(promotedSha);
    expect(res.finalRescan.shards['src/alpha.ts']?.statusCounts.killed).toBe(11);
    expect(res.finalRescan.shards['src/alpha.ts']?.statusCounts.total).toBe(12);

    const afterData = await loadMorningReportData({ statePath, logPath });
    expect(afterData.kpis.mutationScoreAfter).toEqual({ value: 91.67, status: 'measured' });

    const logger = new Logger({ path: logPath });
    const io = makeMemoryIO();
    const code = await runCli(['--report', '--repo', repoDir], io.io, { store, logger });
    expect(code).toBe(0);

    const md = await readFile(join(tempRoot, 'runs', 'morning-report.md'), 'utf8');
    const html = await readFile(join(tempRoot, 'runs', 'morning-report.html'), 'utf8');
    expect(md).toContain('Measured Score (After) | 91.67%');
    expect(html).toContain('Measured After: <strong>91.67%</strong>');
  });

  it('rejects equal-count substitution, altered end coordinates, duplicates, changed source, and mismatched scope', async () => {
    const { store, promotedSha } = await seedVerifiedCheckpoint(true);

    // Wrong expectedIntegrationHead
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({ actionableStatus: 'Killed' }),
        expectedIntegrationHead: '0000000000000000000000000000000000000000',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INTEGRATION_HEAD' });

    // Missing shard in rescan (incomplete scope)
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({ fileKey: 'src/other.ts', actionableStatus: 'Killed' }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_SCOPE' });

    // Changed source content
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({
          actionableStatus: 'Killed',
          source: 'export const fn = (x: number) => (x > 0 ? x + 2 : 0);\n',
        }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_MISMATCH' });

    // Equal-count substitution of previously killed mutant
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({
          actionableStatus: 'Killed',
          substituteKilledReplacement: 'true',
        }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });

    // Altered end coordinates (same start coordinates, same replacement, same mutator)
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({
          actionableStatus: 'Killed',
          alteredEndColumn: 39,
        }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });

    // Duplicate multiset mismatch ([A, A, B] vs [A, B, B])
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({
          actionableStatus: 'Killed',
          duplicateSwap: true,
        }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });

    // Extra mutant (count mismatch)
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({ actionableStatus: 'Killed', extraMutant: true }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });

    const cp = await store.load();
    expect(cp?.finalRescan).toBeUndefined();
    expect(FinalRescanError).toBeDefined();
  });

  it('keeps legacy checkpoints usable without allowing measured after score from counts alone', async () => {
    const { store, promotedSha } = await seedVerifiedCheckpoint(false);

    // Rejects ingesting final rescan when baseline lacked full fingerprint
    await expect(
      ingestFinalRescanEvidence({
        store,
        repoPath: repoDir,
        rawMutationReport: makeFullMutationReport({ actionableStatus: 'Killed' }),
        expectedIntegrationHead: promotedSha,
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE_SCOPE' });

    // Even if a legacy finalRescan exists on disk without fingerprint proof, report loads cleanly and keeps after score unknown
    await store.saveFinalRescan({
      integrationBranch: INTEGRATION_BRANCH,
      integrationHead: promotedSha,
      recordedAt: '2026-12-17T06:00:00.000Z',
      shards: {
        'src/alpha.ts': {
          statusCounts: { total: 12, killed: 11, timeout: 0, survived: 1, noCoverage: 0, compileError: 0, ignored: 0 },
          sourceSha256: '0'.repeat(64),
          stableMutantCount: 12,
        },
      },
    });

    const data = await loadMorningReportData({ statePath, logPath });
    expect(data.kpis.mutationScoreBefore).toEqual({ value: 83.33, status: 'measured' });
    expect(data.kpis.mutationScoreAfter).toEqual({ value: null, status: 'unknown' });
  });

  it('invalidates stale finalRescan measurements when checkpoint scope or shard state changes', async () => {
    const { store, promotedSha } = await seedVerifiedCheckpoint(true);
    await ingestFinalRescanEvidence({
      store,
      repoPath: repoDir,
      rawMutationReport: makeFullMutationReport({ actionableStatus: 'Killed' }),
      expectedIntegrationHead: promotedSha,
    });
    expect((await loadMorningReportData({ statePath, logPath })).kpis.mutationScoreAfter).toEqual({
      value: 91.67,
      status: 'measured',
    });

    // Adding a new shard invalidates finalRescan
    await store.loadOrInit(['src/alpha.ts', 'src/beta.ts'], { repoPath: repoDir });
    const cpAfterAdd = await store.load();
    expect(cpAfterAdd?.finalRescan).toBeUndefined();
    expect((await loadMorningReportData({ statePath, logPath })).kpis.mutationScoreAfter).toEqual({
      value: null,
      status: 'unknown',
    });
  });

  it('runs default final rescan on promoted integration branch via runFinalRescanForShift', async () => {
    const { store, promotedSha } = await seedVerifiedCheckpoint(true);
    const rescanResult = await runFinalRescanForShift({
      store,
      repoPath: repoDir,
      runStrykerFn: async ({ repoPath: wtPath, mutate }) => {
        const reportPath = join(wtPath, 'reports', 'mutation', 'mutation.json');
        await mkdir(join(wtPath, 'reports', 'mutation'), { recursive: true });
        await writeFile(reportPath, makeFullMutationReport({ actionableStatus: 'Killed' }), 'utf8');
        const report = parseMutationReport(makeFullMutationReport({ actionableStatus: 'Killed' }), mutate);
        return {
          command: 'stryker',
          args: ['run'],
          reportPath,
          report,
          clusters: [],
          statusCounts: {
            total: 12,
            actionable: 1,
            killed: 11,
            timeout: 0,
            survived: 1,
            noCoverage: 0,
            compileError: 0,
            ignored: 0,
            runtimeError: 0,
            pending: 0,
            byStatus: { Killed: 11, Timeout: 0, Survived: 1, NoCoverage: 0, CompileError: 0, Ignored: 0, RuntimeError: 0, Pending: 0 },
          },
        };
      },
    });

    expect(rescanResult).not.toBeNull();
    expect(rescanResult?.finalRescan.integrationHead).toBe(promotedSha);
    const data = await loadMorningReportData({ statePath, logPath });
    expect(data.kpis.mutationScoreAfter).toEqual({ value: 91.67, status: 'measured' });
  });
});
