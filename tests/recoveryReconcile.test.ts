import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli, type CliIO } from '../src/cli.js';
import { computeClusterKey } from '../src/crew/surgeon.js';
import { reconcileRecoveryOnStartup } from '../src/git/recovery.js';
import {
  INTEGRATION_BRANCH,
  computeCandidateDiffHash,
  createShardWorktree,
  promoteVerifiedPatch,
  removeShardWorktree,
} from '../src/git/worktree.js';
import { CheckpointError, CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import type { MutantCluster } from '../src/stryker/types.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let statePath: string;
let logPath: string;

const cluster1: MutantCluster = {
  filePath: 'src/a.ts',
  startLine: 1,
  endLine: 1,
  mutants: [
    {
      id: 'm1',
      filePath: 'src/a.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'x + 1',
      replacement: 'x - 1',
      status: 'Survived',
      statusReason: undefined,
      location: { start: { line: 1, column: 42 }, end: { line: 1, column: 47 } },
    },
  ],
};

const cluster2: MutantCluster = {
  filePath: 'src/a.ts',
  startLine: 10,
  endLine: 10,
  mutants: [
    {
      id: 'm2',
      filePath: 'src/a.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'y + 2',
      replacement: 'y - 2',
      status: 'Survived',
      statusReason: undefined,
      location: { start: { line: 10, column: 42 }, end: { line: 10, column: 47 } },
    },
  ],
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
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

async function setupPatchingWithIntent(clusters: MutantCluster[] = [cluster1]) {
  const store = new CheckpointStore(statePath);
  await store.loadOrInit(['src/a.ts'], { repoPath: repoDir });
  await store.transition('src/a.ts', 'SCANNED', { clusters });
  await store.transition('src/a.ts', 'TRIAGED', {
    triageHandoff: {
      testPath: 'tests/a.test.ts',
      actionableCount: clusters.length,
      heuristicHints: [],
      rankedClusters: clusters.map((cluster, idx) => ({
        cluster,
        score: 10 - idx,
        reasons: ['test'],
      })),
    },
  });

  const wt = await createShardWorktree(repoDir, 'src/a.ts');
  await writeFile(
    join(wt.worktreePath, 'tests', 'a.test.ts'),
    'export {};\nimport { expect, it } from "vitest";\nit("kills a", () => { expect(Number("1")).toBe(1); });\n',
    'utf8',
  );
  const diffHash = await computeCandidateDiffHash(wt);
  const clusterKey = computeClusterKey(clusters[0]!);

  await store.transition('src/a.ts', 'PATCHING', {
    attempts: 1,
    surgeonState: {
      clusters: { [clusterKey]: { attempts: 1, sessionId: 'sess_1', verified: false } },
      promotionIntent: {
        clusterKey,
        diffHash,
        baseSha: wt.baseSha,
        expectedTestPath: 'tests/a.test.ts',
      },
    },
  });

  return { store, wt, diffHash, clusterKey };
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-rec-reconcile-'));
  repoDir = join(tempRoot, 'repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');

  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'a.ts'), 'export const a = (x: number) => (x > 0 ? x + 1 : 0);\n', 'utf8');
  await writeFile(join(repoDir, 'tests', 'a.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('reconciles crash after atomic promotion before cleanup/checkpoint, cleans owned worktree, is idempotent, and skips in --shift', async () => {
  const { store, wt, diffHash, clusterKey } = await setupPatchingWithIntent([cluster1]);
  const promoted = await promoteVerifiedPatch(wt, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });

  const logger = new Logger({ path: logPath });
  const rec1 = await reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger });

  expect(rec1.reconciledIntents).toEqual([{ shardId: 'src/a.ts', clusterKey, commitSha: promoted.commitSha }]);
  expect(rec1.verifiedShards).toEqual([{ shardId: 'src/a.ts', commitSha: promoted.commitSha }]);
  expect(rec1.cleanedWorktrees).toEqual([wt.worktreePath]);
  expect(await exists(wt.worktreePath)).toBe(false);

  const saved = await store.load();
  expect(saved?.shards['src/a.ts']?.state).toBe('VERIFIED');
  expect(saved?.shards['src/a.ts']?.commitSha).toBe(promoted.commitSha);
  expect((saved?.shards['src/a.ts']?.surgeonState as { promotionIntent?: unknown })?.promotionIntent).toBeUndefined();

  // Repeat recovery is idempotent
  const rec2 = await reconcileRecoveryOnStartup({ repoPath: repoDir, store: new CheckpointStore(statePath), logger });
  expect(rec2.reconciledIntents).toEqual([]);
  expect(rec2.verifiedShards).toEqual([]);
  expect(rec2.cleanedWorktrees).toEqual([]);

  // --shift runs recovery inside locks then skips terminal VERIFIED shard with zero worker/stryker calls
  const binDir = join(tempRoot, 'bin');
  await mkdir(binDir, { recursive: true });
  const fakePnpm = join(binDir, 'pnpm');
  const fakeTirion = join(binDir, 'tirion');
  const fakeQuality = join(binDir, 'q');
  await writeFile(fakePnpm, '#!/usr/bin/env node\nconsole.log("10.0.0");\n', 'utf8');
  await writeFile(fakeTirion, '#!/usr/bin/env node\nconsole.log("1.0.0");\n', 'utf8');
  await writeFile(fakeQuality, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(fakePnpm, 0o755);
  await chmod(fakeTirion, 0o755);
  await chmod(fakeQuality, 0o755);
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });
  await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/usr/bin/env node\n', 'utf8');
  await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\n', 'utf8');
  await chmod(join(repoDir, 'node_modules', '.bin', 'stryker'), 0o755);
  await chmod(join(repoDir, 'node_modules', '.bin', 'vitest'), 0o755);

  const workerSpy = vi.fn();
  const { io, stdout } = makeMemoryIO();
  const code = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi', '--quality-cmd', fakeQuality],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: new CheckpointStore(statePath),
      logger,
      runWorker: workerSpy,
    },
  );
  expect(code).toBe(0);
  expect(stdout()).toContain('0 verified, 0 deferred, 0 pending, 1 skipped.');
  expect(workerSpy).not.toHaveBeenCalled();
});

it('reconciles crash after worktree cleanup before checkpoint completion', async () => {
  const { store, wt, diffHash } = await setupPatchingWithIntent([cluster1]);
  const promoted = await promoteVerifiedPatch(wt, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });
  await removeShardWorktree(repoDir, wt.worktreePath, wt.branchName);

  const rec = await reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger: new Logger({ path: logPath }) });
  expect(rec.verifiedShards).toEqual([{ shardId: 'src/a.ts', commitSha: promoted.commitSha }]);
  expect(rec.cleanedWorktrees).toEqual([]);
  expect((await store.load())?.shards['src/a.ts']?.state).toBe('VERIFIED');
});

it('retains pending PATCHING and owned worktree when integration branch is still at baseSha', async () => {
  const { store, wt } = await setupPatchingWithIntent([cluster1]);
  const rec = await reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger: new Logger({ path: logPath }) });

  expect(rec.pendingAtBase).toEqual(['src/a.ts']);
  expect(rec.verifiedShards).toEqual([]);
  expect(rec.cleanedWorktrees).toEqual([]);
  expect(await exists(wt.worktreePath)).toBe(true);
  const saved = await store.load();
  expect(saved?.shards['src/a.ts']?.state).toBe('PATCHING');
  expect((saved?.shards['src/a.ts']?.surgeonState as { promotionIntent?: unknown })?.promotionIntent).toBeDefined();
});

it('records partial cluster commit without marking multi-cluster shard VERIFIED', async () => {
  const { store, wt, diffHash, clusterKey } = await setupPatchingWithIntent([cluster1, cluster2]);
  const promoted = await promoteVerifiedPatch(wt, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });

  const rec = await reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger: new Logger({ path: logPath }) });
  expect(rec.reconciledIntents).toEqual([{ shardId: 'src/a.ts', clusterKey, commitSha: promoted.commitSha }]);
  expect(rec.verifiedShards).toEqual([]);
  expect(rec.partialShards).toEqual(['src/a.ts']);

  const saved = await store.load();
  expect(saved?.shards['src/a.ts']?.state).toBe('PATCHING');
  const clusters = (saved?.shards['src/a.ts']?.surgeonState as { clusters: Record<string, { verified: boolean; commitSha?: string }> }).clusters;
  expect(clusters[clusterKey]?.verified).toBe(true);
  expect(clusters[clusterKey]?.commitSha).toBe(promoted.commitSha);
});

it('rejects mismatched checkpoint repoPath before cleaning any owned worktrees', async () => {
  const otherRepo = join(tempRoot, 'other-repo');
  await mkdir(otherRepo, { recursive: true });
  const wt = await createShardWorktree(repoDir, 'src/a.ts');
  const store = new CheckpointStore(statePath);
  await store.loadOrInit(['src/a.ts'], { repoPath: otherRepo });

  await expect(
    reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger: new Logger({ path: logPath }) }),
  ).rejects.toThrow(CheckpointError);
  expect(await exists(wt.worktreePath)).toBe(true);
});

it('preserves ambiguous divergence on unrelated integration commits and emits recovery log', async () => {
  const { store, wt } = await setupPatchingWithIntent([cluster1]);

  // Advance integration branch with an unrelated commit modifying a different file
  const baseSha = await git(repoDir, ['rev-parse', INTEGRATION_BRANCH]);
  const unrelatedFile = join(tempRoot, 'unrelated.txt');
  await writeFile(unrelatedFile, 'unrelated\n', 'utf8');
  const blobSha = await git(repoDir, ['hash-object', '-w', unrelatedFile]);
  const tempIndex = join(tempRoot, 'tmp-idx');
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  await execFileAsync('git', ['read-tree', baseSha], { cwd: repoDir, env });
  await execFileAsync('git', ['update-index', '--add', '--cacheinfo', `100644,${blobSha},README.md`], { cwd: repoDir, env });
  const treeSha = (await execFileAsync('git', ['write-tree'], { cwd: repoDir, env, encoding: 'utf8' })).stdout.trim();
  const unrelatedCommit = (await execFileAsync('git', ['commit-tree', treeSha, '-p', baseSha, '-m', 'unrelated'], {
    cwd: repoDir,
    env,
    encoding: 'utf8',
  })).stdout.trim();
  await git(repoDir, ['update-ref', `refs/heads/${INTEGRATION_BRANCH}`, unrelatedCommit, baseSha]);

  const logger = new Logger({ path: logPath });
  const rec = await reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger });
  expect(rec.ambiguousDivergence).toHaveLength(1);
  expect(rec.verifiedShards).toEqual([]);
  expect(rec.cleanedWorktrees).toEqual([]);
  expect(await exists(wt.worktreePath)).toBe(true);
  expect((await store.load())?.shards['src/a.ts']?.state).toBe('PATCHING');
  expect(await readFile(logPath, 'utf8')).toContain('recovery-ambiguous-divergence');
});

async function setupShiftTools(targetRepo: string) {
  const binDir = join(tempRoot, 'bin');
  await mkdir(binDir, { recursive: true });
  const fakePnpm = join(binDir, 'pnpm');
  const fakeTirion = join(binDir, 'tirion');
  const fakeQuality = join(binDir, 'q');
  await writeFile(fakePnpm, '#!/usr/bin/env node\nconsole.log("10.0.0");\n', 'utf8');
  await writeFile(fakeTirion, '#!/usr/bin/env node\nconsole.log("1.0.0");\n', 'utf8');
  await writeFile(
    fakeQuality,
    `#!/usr/bin/env node
    console.log(JSON.stringify({
      projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT,
      diffHash: process.env.NIGHTSHIFT_DIFF_HASH,
      analysisId: 'rec-analysis-1',
      qualityGate: 'OK',
      newIssues: 0,
    }));`,
    'utf8',
  );
  await chmod(fakePnpm, 0o755);
  await chmod(fakeTirion, 0o755);
  await chmod(fakeQuality, 0o755);
  await mkdir(join(targetRepo, 'node_modules', '.bin'), { recursive: true });
  await writeFile(join(targetRepo, 'node_modules', '.bin', 'stryker'), '#!/usr/bin/env node\n', 'utf8');
  await writeFile(join(targetRepo, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\n', 'utf8');
  await chmod(join(targetRepo, 'node_modules', '.bin', 'stryker'), 0o755);
  await chmod(join(targetRepo, 'node_modules', '.bin', 'vitest'), 0o755);
  return { fakePnpm, fakeTirion, fakeQuality };
}

function makeMultiClusterStrykerExec(source: string) {
  return async (_cmd: string, args: readonly string[], options: { cwd: string }) => {
    const mutateArg = args[args.indexOf('--mutate') + 1] ?? '';
    const isScoped = mutateArg.includes(':');
    const [, range] = mutateArg.split(':');
    const [startStr, endStr] = (range ?? '').split('-');
    const start = Number(startStr);
    const end = Number(endStr);
    const all = [
      { id: 'm1', line: 1, replacement: 'x - 1', status: 'Killed' as const },
      { id: 'm2', line: 10, replacement: 'y - 2', status: 'Killed' as const },
    ];
    const filtered = isScoped ? all.filter(m => m.line >= start && m.line <= end) : all;
    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      schemaVersion: '1.0',
      files: {
        'src/a.ts': {
          source,
          mutants: filtered.map(m => ({
            id: m.id,
            mutatorName: 'ArithmeticOperator',
            replacement: m.replacement,
            status: m.status,
            location: { start: { line: m.line, column: 42 }, end: { line: m.line, column: 47 } },
          })),
        },
      },
    }), 'utf8');
    const { utimes } = await import('node:fs/promises');
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };
}

it('completes VERIFIED from persisted cluster evidence without regeneration and preserves sentinel edits in leftover worktree', async () => {
  const store = new CheckpointStore(statePath);
  const k1 = computeClusterKey(cluster1);
  await store.loadOrInit(['src/a.ts'], { repoPath: repoDir });
  await store.transition('src/a.ts', 'SCANNED', { clusters: [cluster1] });
  await store.transition('src/a.ts', 'TRIAGED', {
    triageHandoff: {
      testPath: 'tests/a.test.ts',
      actionableCount: 1,
      heuristicHints: [],
      rankedClusters: [{ cluster: cluster1, score: 10, reasons: ['test'] }],
    },
  });
  await store.transition('src/a.ts', 'PATCHING', {
    attempts: 1,
    surgeonState: {
      phase: 'verified',
      verified: true,
      clusters: {
        [k1]: { clusterKey: k1, testPath: 'tests/a.test.ts', attempts: 1, verified: true, commitSha: 'deadbeef1234' },
      },
    },
  });

  // Leftover owned worktree with an uncommitted user sentinel edit
  const wt = await createShardWorktree(repoDir, 'src/a.ts');
  const sentinelPath = join(wt.worktreePath, 'tests', 'user-sentinel.test.ts');
  await writeFile(sentinelPath, '// keep user edit\n', 'utf8');

  const rec = await reconcileRecoveryOnStartup({ repoPath: repoDir, store, logger: new Logger({ path: logPath }) });
  expect(rec.verifiedShards).toEqual([{ shardId: 'src/a.ts', commitSha: 'deadbeef1234' }]);
  expect(rec.cleanedWorktrees).toEqual([]);
  expect(rec.preservedChangedWorktrees).toEqual([wt.worktreePath]);
  expect(await exists(sentinelPath)).toBe(true);
  expect((await store.load())?.shards['src/a.ts']?.state).toBe('VERIFIED');
});

it('sends intact phase=generated candidate directly to Gatekeeper via --shift without re-running Surgeon worker', async () => {
  const source = 'export const a = (x: number) => (x > 0 ? x + 1 : 0);\n';
  const { fakePnpm, fakeTirion, fakeQuality } = await setupShiftTools(repoDir);
  const store = new CheckpointStore(statePath);
  const k1 = computeClusterKey(cluster1);
  await store.loadOrInit(['src/a.ts'], { repoPath: repoDir });
  await store.transition('src/a.ts', 'SCANNED', { clusters: [cluster1] });
  await store.transition('src/a.ts', 'TRIAGED', {
    triageHandoff: {
      testPath: 'tests/a.test.ts',
      actionableCount: 1,
      heuristicHints: [],
      rankedClusters: [{ cluster: cluster1, score: 10, reasons: ['test'] }],
    },
  });

  const wt = await createShardWorktree(repoDir, 'src/a.ts');
  await writeFile(
    join(wt.worktreePath, 'tests', 'a.test.ts'),
    'export {};\nimport { expect, it } from "vitest";\nit("kills a", () => { expect(Number("1")).toBe(1); });\n',
    'utf8',
  );
  const candidateDiffHash = await computeCandidateDiffHash(wt);

  await store.transition('src/a.ts', 'PATCHING', {
    attempts: 1,
    surgeonState: {
      phase: 'generated',
      clusterKey: k1,
      attempt: 1,
      sessionId: 'sess_generated',
      testPath: 'tests/a.test.ts',
      verified: false,
      activeWorktree: {
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        baseSha: wt.baseSha,
        slug: wt.slug,
      },
      candidateDiffHash,
      clusters: {
        [k1]: { clusterKey: k1, testPath: 'tests/a.test.ts', attempts: 1, sessionId: 'sess_generated', verified: false },
      },
    },
  });

  const workerSpy = vi.fn();
  const { io, stdout, stderr } = makeMemoryIO();
  const code = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi', '--quality-cmd', fakeQuality],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: new CheckpointStore(statePath),
      logger: new Logger({ path: logPath }),
      gatekeeperStrykerExec: makeMultiClusterStrykerExec(source),
      runWorker: workerSpy,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );

  expect(stderr()).toBe('');
  expect(code).toBe(0);
  expect(workerSpy).not.toHaveBeenCalled();
  expect(stdout()).toContain('1 verified, 0 deferred, 0 pending, 0 skipped.');
  expect((await store.load())?.shards['src/a.ts']?.state).toBe('VERIFIED');
});

it('resumes partial verified clusters on --shift by running only remaining cluster and preserves spent attempts on interrupted generation', async () => {
  const twoClusterSource = [
    'export const a = (x: number) => (x > 0 ? x + 1 : 0);',
    ...Array.from({ length: 8 }, (_, i) => `export const p${i} = ${i};`),
    'export const b = (y: number) => (y > 0 ? y + 2 : 0);',
    '',
  ].join('\n');
  await writeFile(join(repoDir, 'src', 'a.ts'), twoClusterSource, 'utf8');
  await git(repoDir, ['add', 'src/a.ts']);
  await git(repoDir, ['commit', '-m', 'two clusters']);

  const { fakePnpm, fakeTirion, fakeQuality } = await setupShiftTools(repoDir);
  const store = new CheckpointStore(statePath);
  const k1 = computeClusterKey(cluster1);
  const k2 = computeClusterKey(cluster2);
  await store.loadOrInit(['src/a.ts'], { repoPath: repoDir });
  await store.transition('src/a.ts', 'SCANNED', { clusters: [cluster1, cluster2] });
  await store.transition('src/a.ts', 'TRIAGED', {
    triageHandoff: {
      testPath: 'tests/a.test.ts',
      actionableCount: 2,
      heuristicHints: [],
      rankedClusters: [
        { cluster: cluster1, score: 10, reasons: ['c1'] },
        { cluster: cluster2, score: 9, reasons: ['c2'] },
      ],
    },
  });
  await store.transition('src/a.ts', 'PATCHING', {
    attempts: 2,
    surgeonState: {
      phase: 'generating',
      clusterKey: k2,
      attempt: 1,
      sessionId: 'sess_k2_1',
      testPath: 'tests/a.test.ts',
      verified: false,
      clusters: {
        [k1]: { clusterKey: k1, testPath: 'tests/a.test.ts', attempts: 1, verified: true, commitSha: 'c1_sha' },
        [k2]: { clusterKey: k2, testPath: 'tests/a.test.ts', attempts: 1, sessionId: 'sess_k2_1', verified: false },
      },
    },
  });

  const workerCalls: Array<{ attempt: number; line: number; sessionId?: string }> = [];
  const { io, stdout, stderr } = makeMemoryIO();
  const code = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi', '--quality-cmd', fakeQuality],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: new CheckpointStore(statePath),
      logger: new Logger({ path: logPath }),
      gatekeeperStrykerExec: makeMultiClusterStrykerExec(twoClusterSource),
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      runWorker: async (opts) => {
        workerCalls.push({ attempt: opts.attempt, line: opts.context.startLine, sessionId: opts.sessionId });
        const testFile = join(opts.worktree.worktreePath, 'tests', 'a.test.ts');
        const existing = await readFile(testFile, 'utf8');
        await writeFile(testFile, existing + 'it("kills c2", () => { expect(Number("2")).toBe(2); });\n', 'utf8');
        return {
          attempt: opts.attempt,
          sessionId: opts.sessionId ?? 'sess_k2_1',
          outcomeStatus: 'completed',
          finalText: 'ok',
          observedIdentity: {},
          usage: { status: 'unknown', reason: 'test' },
          verified: false,
          worktreePath: opts.worktree.worktreePath,
          args: [],
        };
      },
    },
  );

  expect(stderr()).toBe('');
  expect(code).toBe(0);
  expect(workerCalls).toEqual([{ attempt: 2, line: 10, sessionId: 'sess_k2_1' }]);
  expect(stdout()).toContain('1 verified, 0 deferred, 0 pending, 0 skipped.');
  expect((await store.load())?.shards['src/a.ts']?.state).toBe('VERIFIED');
});

it('defers interrupted generation without recoverable sessionId with exact reason and zero worker calls', async () => {
  const { fakePnpm, fakeTirion, fakeQuality } = await setupShiftTools(repoDir);
  const store = new CheckpointStore(statePath);
  const k1 = computeClusterKey(cluster1);
  await store.loadOrInit(['src/a.ts'], { repoPath: repoDir });
  await store.transition('src/a.ts', 'SCANNED', { clusters: [cluster1] });
  await store.transition('src/a.ts', 'TRIAGED', {
    triageHandoff: {
      testPath: 'tests/a.test.ts',
      actionableCount: 1,
      heuristicHints: [],
      rankedClusters: [{ cluster: cluster1, score: 10, reasons: ['test'] }],
    },
  });
  await store.transition('src/a.ts', 'PATCHING', {
    attempts: 1,
    surgeonState: {
      phase: 'generating',
      clusterKey: k1,
      attempt: 1,
      testPath: 'tests/a.test.ts',
      verified: false,
      clusters: {
        [k1]: { clusterKey: k1, testPath: 'tests/a.test.ts', attempts: 1, verified: false },
      },
    },
  });

  const workerSpy = vi.fn();
  const { io, stdout } = makeMemoryIO();
  const code = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi', '--quality-cmd', fakeQuality],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: new CheckpointStore(statePath),
      logger: new Logger({ path: logPath }),
      runWorker: workerSpy,
    },
  );

  expect(code).toBe(1);
  expect(workerSpy).not.toHaveBeenCalled();
  expect(stdout()).toContain('0 verified, 1 deferred, 0 pending, 1 skipped.');
  const saved = await store.load();
  expect(saved?.shards['src/a.ts']?.state).toBe('DEFERRED_TO_HUMAN');
  expect(saved?.shards['src/a.ts']?.lastError).toContain('without recoverable sessionId');
});
