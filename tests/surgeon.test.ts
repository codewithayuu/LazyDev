import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runNightshiftCrew } from '../src/crew/nightshiftCrew.js';
import { SurgeonError, computeClusterKey, runSurgeon } from '../src/crew/surgeon.js';
import { buildSurgeonContext } from '../src/crew/surgeonContext.js';
import { removeShardWorktree } from '../src/git/worktree.js';
import { CheckpointError, CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import { TriageError } from '../src/crew/triage.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let statePath: string;
let logPath: string;
const createdWorktrees: Array<{ path: string; branch: string }> = [];

const sourceCode = 'export const fn = (x: number) => (x > 0 ? x + 1 : 0);\n';

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function installFakeStryker(targetRepo: string): Promise<string> {
  const binDir = join(targetRepo, 'node_modules', '.bin');
  const binPath = join(binDir, 'stryker');
  const callsPath = join(targetRepo, '.stryker-calls.log');
  await mkdir(binDir, { recursive: true });

  const script = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const target = args[args.indexOf('--mutate') + 1];
appendFileSync(${JSON.stringify(callsPath)}, target + '\\n', 'utf8');
const report = {
  schemaVersion: '1.0',
  files: {
    [target]: {
      source: ${JSON.stringify(sourceCode)},
      mutants: [{
        id: 'm-1',
        mutatorName: 'ArithmeticOperator',
        replacement: 'x - 1',
        status: 'Survived',
        location: { start: { line: 1, column: 44 }, end: { line: 1, column: 49 } },
      }],
    },
  },
};
mkdirSync('reports/mutation', { recursive: true });
writeFileSync('reports/mutation/mutation.json', JSON.stringify(report), 'utf8');
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return callsPath;
}

async function installFakeTirion(
  targetDir: string,
  options: { includeUsage?: boolean; sessionId?: string } = {},
): Promise<string> {
  const binPath = join(targetDir, 'fake-tirion');
  const callsPath = join(targetDir, '.tirion-calls.log');
  const sessionId = options.sessionId ?? 'sess_surgeon_1';
  const payload = {
    session_id: sessionId,
    outcome: { status: 'completed' },
    exit_code: 0,
    final_text: 'Generated test candidate.',
    provider: 'openai_codex',
    configured_model: 'gpt-6-luna',
    effective_model: 'gpt-6-luna',
    ...(options.includeUsage
      ? { usage: { turn: { input_tokens: 100, output_tokens: 50, estimated_usd_micros: 25 } } }
      : {}),
  };

  const script = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(callsPath)}, process.cwd() + '\\n', 'utf8');
process.stdout.write(${JSON.stringify(JSON.stringify(payload))});
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return callsPath;
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-surgeon-'));
  repoDir = join(tempRoot, 'repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'alpha.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
});

afterEach(async () => {
  for (const wt of createdWorktrees.splice(0)) {
    await removeShardWorktree(repoDir, wt.path, wt.branch).catch(() => undefined);
  }
  await rm(tempRoot, { recursive: true, force: true });
});

it('executes opt-in Omega Surgeon step, persists PATCHING before worker, records unknown usage, and exposes unverified candidate', async () => {
  await installFakeStryker(repoDir);
  const tirionCallsPath = await installFakeTirion(tempRoot, { includeUsage: false, sessionId: 'sess_1' });
  const fakeTirionBin = join(tempRoot, 'fake-tirion');

  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  const result = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeSurgeon: true,
    tirionBin: fakeTirionBin,
  });

  for (const candidate of result.candidates) {
    createdWorktrees.push({ path: candidate.worktree.worktreePath, branch: candidate.worktree.branchName });
  }

  expect(result.executedSteps).toEqual(['Scout', 'Triage', 'Surgeon']);
  expect(result.candidates).toHaveLength(1);
  const candidate = result.candidates[0]!;
  expect(candidate.attempt).toBe(1);
  expect(candidate.verified).toBe(false);
  expect(candidate.expectedTestPath).toBe('tests/alpha.test.ts');
  expect(candidate.workerResult.sessionId).toBe('sess_1');
  expect(candidate.workerResult.usage).toEqual({
    status: 'unknown',
    reason: 'Usage block absent from result-json',
  });

  const saved = await store.load();
  const shard = saved?.shards['src/alpha.ts'];
  expect(shard?.state).toBe('PATCHING');
  expect(shard?.attempts).toBe(1);
  expect(shard?.surgeonState).toMatchObject({
    clusterKey: computeClusterKey(candidate.cluster),
    attempt: 1,
    sessionId: 'sess_1',
    usage: { status: 'unknown' },
    verified: false,
  });

  const tirionCalls = (await readFile(tirionCallsPath, 'utf8')).trim().split('\n');
  expect(tirionCalls).toHaveLength(1);
  expect(tirionCalls[0]).toBe(candidate.worktree.worktreePath);
});

it('enforces attempt 1-2 bounds, requires explicit retry feedback & matching session, and blocks terminal or stale inputs', async () => {
  await installFakeStryker(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  // Triage first (default executeSurgeon=false preserves triage-only)
  const triaged = await runNightshiftCrew({ repoPath: repoDir, store, logger });
  expect(triaged.executedSteps).toEqual(['Scout', 'Triage']);

  const shard = (await store.load())!.shards['src/alpha.ts']!;
  const workerCalls: number[] = [];
  const fakeWorker = async (opts: Parameters<typeof runSurgeon>[0]['runWorker'] extends ((...a: infer A) => unknown) | undefined ? A[0] : never) => {
    workerCalls.push(opts.attempt);
    return {
      attempt: opts.attempt,
      sessionId: opts.sessionId ?? 'sess_attempt_1',
      outcomeStatus: 'completed',
      finalText: 'ok',
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured' as const, inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0, estimatedUsdMicros: 1 },
      verified: false as const,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  // Attempt 1
  const c1 = await runSurgeon({ repoPath: repoDir, shard, store, logger, runWorker: fakeWorker });
  createdWorktrees.push({ path: c1.worktree.worktreePath, branch: c1.worktree.branchName });
  expect(c1.attempt).toBe(1);

  const patchingShard = (await store.load())!.shards['src/alpha.ts']!;

  // Implicit retry on PATCHING without feedback/session -> RETRY_CONTEXT_REQUIRED (no worker call)
  await expect(runSurgeon({
    repoPath: repoDir, shard: patchingShard, store, logger, runWorker: fakeWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'RETRY_CONTEXT_REQUIRED');

  // Mismatched sessionId -> RETRY_CONTEXT_REQUIRED without echoing raw session IDs
  let mismatchErr: unknown;
  try {
    await runSurgeon({
      repoPath: repoDir, shard: patchingShard, store, logger,
      retryFeedback: 'still survived', priorSessionId: 'wrong_sess_secret', runWorker: fakeWorker,
    });
  } catch (error) {
    mismatchErr = error;
  }
  expect(mismatchErr).toBeInstanceOf(SurgeonError);
  expect((mismatchErr as SurgeonError).code).toBe('RETRY_CONTEXT_REQUIRED');
  expect((mismatchErr as Error).message).not.toContain('wrong_sess_secret');
  expect((mismatchErr as Error).message).not.toContain('sess_attempt_1');

  // Explicit Attempt 2 with matching session -> succeeds
  const c2 = await runSurgeon({
    repoPath: repoDir, shard: patchingShard, store, logger,
    retryFeedback: 'mutant m-1 survived', priorSessionId: 'sess_attempt_1', runWorker: fakeWorker,
  });
  createdWorktrees.push({ path: c2.worktree.worktreePath, branch: c2.worktree.branchName });
  expect(c2.attempt).toBe(2);
  expect(workerCalls).toEqual([1, 2]);

  // Attempt 3 -> ATTEMPT_LIMIT_REACHED
  const maxShard = (await store.load())!.shards['src/alpha.ts']!;
  await expect(runSurgeon({
    repoPath: repoDir, shard: maxShard, store, logger,
    retryFeedback: 'retry 3', priorSessionId: 'sess_attempt_1', runWorker: fakeWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'ATTEMPT_LIMIT_REACHED');

  // Terminal shard rejected
  await store.transition('src/alpha.ts', 'VERIFIED', { commitSha: 'abc123' });
  const verifiedShard = (await store.load())!.shards['src/alpha.ts']!;
  await expect(runSurgeon({
    repoPath: repoDir, shard: verifiedShard, store, logger, runWorker: fakeWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'INVALID_HANDOFF');
  expect(workerCalls).toEqual([1, 2]);
});

it('rejects stale source and avoids worker side effects if PATCHING checkpoint write fails', async () => {
  await installFakeStryker(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  await runNightshiftCrew({ repoPath: repoDir, store, logger });
  const shard = (await store.load())!.shards['src/alpha.ts']!;

  const runWorker = vi.fn();

  // Checkpoint write failure before worker invocation -> zero worker calls
  const failingStore = new CheckpointStore(statePath);
  vi.spyOn(failingStore, 'transition').mockRejectedValueOnce(new Error('disk full'));
  await expect(runSurgeon({
    repoPath: repoDir, shard, store: failingStore, logger, runWorker,
  })).rejects.toThrow('disk full');
  expect(runWorker).not.toHaveBeenCalled();

  // Stale source -> STALE_SOURCE before worker invocation
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const fn = (x: number) => x * 2;\n', 'utf8');
  await git(repoDir, ['add', 'src/alpha.ts']);
  await git(repoDir, ['commit', '-m', 'change source']);
  await runGitEnsureIntegrationMoved(repoDir);

  await expect(runSurgeon({
    repoPath: repoDir, shard, store, logger, runWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof TriageError && e.code === 'STALE_SOURCE');
  expect(runWorker).not.toHaveBeenCalled();
});

async function runGitEnsureIntegrationMoved(dir: string): Promise<void> {
  const mainSha = await git(dir, ['rev-parse', 'main']);
  await git(dir, ['update-ref', 'refs/heads/nightshift/mutants-killed', mainSha]);
}

it('restarts in a separate Node process against persisted PATCHING state with zero repeated scans or generation', async () => {
  const strykerCallsPath = await installFakeStryker(repoDir);
  const tirionCallsPath = await installFakeTirion(tempRoot, { includeUsage: true });
  const fakeTirionBin = join(tempRoot, 'fake-tirion');

  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  const first = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeSurgeon: true,
    tirionBin: fakeTirionBin,
  });
  for (const c of first.candidates) {
    createdWorktrees.push({ path: c.worktree.worktreePath, branch: c.worktree.branchName });
  }

  // Delete both fake binaries so any unexpected scan/worker call would fail hard.
  await rm(join(repoDir, 'node_modules', '.bin', 'stryker'));
  await rm(fakeTirionBin);

  const projectRoot = resolve('.');
  const tsxBin = join(projectRoot, 'node_modules', '.bin', 'tsx');
  const script = `
    import { runNightshiftCrew } from ${JSON.stringify(join(projectRoot, 'src', 'crew', 'nightshiftCrew.ts'))};
    import { CheckpointStore } from ${JSON.stringify(join(projectRoot, 'src', 'state', 'checkpoint.ts'))};
    import { Logger } from ${JSON.stringify(join(projectRoot, 'src', 'state', 'logger.ts'))};
    const res = await runNightshiftCrew({
      repoPath: ${JSON.stringify(repoDir)},
      store: new CheckpointStore(${JSON.stringify(statePath)}),
      logger: new Logger({ path: ${JSON.stringify(logPath)} }),
      executeSurgeon: true,
    });
    console.log(JSON.stringify({
      scanned: res.scout.scanned,
      leftForRecovery: res.leftForRecovery,
      candidates: res.candidates.length,
    }));
  `;

  const scriptPath = join(tempRoot, 'restart-check.mts');
  await writeFile(scriptPath, script, 'utf8');
  const { stdout } = await execFileAsync(tsxBin, [scriptPath], { cwd: projectRoot, encoding: 'utf8' });
  const parsed = JSON.parse(stdout.trim()) as {
    scanned: string[];
    leftForRecovery: string[];
    candidates: number;
  };

  expect(parsed).toEqual({
    scanned: [],
    leftForRecovery: ['src/alpha.ts'],
    candidates: 0,
  });

  expect((await readFile(strykerCallsPath, 'utf8')).trim().split('\n')).toHaveLength(1);
  expect((await readFile(tirionCallsPath, 'utf8')).trim().split('\n')).toHaveLength(1);
});

it('tracks two distinct clusters in one file with independent 2-attempt budgets, sessions, and stale-caller rejection', async () => {
  const multiSource = [
    'export const fnA = (x: number) => (x > 0 ? x + 1 : 0);',
    ...Array.from({ length: 18 }, (_, i) => `export const pad${i} = ${i};`),
    'export const fnB = (y: number) => (y > 0 ? y + 2 : 0);',
    '',
  ].join('\n');

  const multiRepo = join(tempRoot, 'multi-repo');
  const multiState = join(tempRoot, '.omega', 'multi-state.json');
  const multiLog = join(tempRoot, 'runs', 'multi.log');
  await mkdir(join(multiRepo, 'src'), { recursive: true });
  await mkdir(join(multiRepo, 'tests'), { recursive: true });
  await git(multiRepo, ['init', '-b', 'main']);
  await git(multiRepo, ['config', 'user.name', 'Test User']);
  await git(multiRepo, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(multiRepo, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(multiRepo, 'src', 'multi.ts'), multiSource, 'utf8');
  await writeFile(join(multiRepo, 'tests', 'multi.test.ts'), 'export {};\n', 'utf8');
  await git(multiRepo, ['add', '.']);
  await git(multiRepo, ['commit', '-m', 'init multi']);

  const store = new CheckpointStore(multiState);
  const logger = new Logger({ path: multiLog });

  const clusterA = {
    filePath: 'src/multi.ts',
    startLine: 1,
    endLine: 1,
    mutants: [{
      id: 'mA',
      filePath: 'src/multi.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'x + 1',
      replacement: 'x - 1',
      status: 'Survived' as const,
      statusReason: undefined,
      location: { start: { line: 1, column: 44 }, end: { line: 1, column: 49 } },
    }],
  };
  const clusterB = {
    filePath: 'src/multi.ts',
    startLine: 20,
    endLine: 20,
    mutants: [{
      id: 'mB',
      filePath: 'src/multi.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'y + 2',
      replacement: 'y - 2',
      status: 'Survived' as const,
      statusReason: undefined,
      location: { start: { line: 20, column: 44 }, end: { line: 20, column: 49 } },
    }],
  };

  await store.loadOrInit(['src/multi.ts'], { repoPath: multiRepo });
  await store.transition('src/multi.ts', 'SCANNED', { clusters: [clusterA, clusterB] });
  await store.transition('src/multi.ts', 'TRIAGED', {
    triageHandoff: {
      testPath: 'tests/multi.test.ts',
      actionableCount: 2,
      heuristicHints: [],
      rankedClusters: [
        { cluster: clusterA, priority: 6, survivedCount: 1, noCoverageCount: 0, heuristicHints: [] },
        { cluster: clusterB, priority: 6, survivedCount: 1, noCoverageCount: 0, heuristicHints: [] },
      ],
    },
  });

  const keyA = computeClusterKey(clusterA);
  const keyB = computeClusterKey(clusterB);
  expect(keyA).not.toBe(keyB);

  const workerCalls: Array<{ attempt: number; sessionId?: string }> = [];
  const fakeWorker = async (
    opts: Parameters<typeof runSurgeon>[0]['runWorker'] extends ((...a: infer A) => unknown) | undefined ? A[0] : never,
  ) => {
    workerCalls.push({ attempt: opts.attempt, sessionId: opts.sessionId });
    const isB = opts.context.startLine === 20;
    const sessionId = opts.sessionId ?? (isB ? 'sess_cluster_B' : 'sess_cluster_A');
    return {
      attempt: opts.attempt,
      sessionId,
      outcomeStatus: 'completed',
      finalText: 'ok',
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured' as const, inputTokens: 20, outputTokens: 10, reasoningOutputTokens: 0, estimatedUsdMicros: 2 },
      verified: false as const,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const triagedShard = (await store.load())!.shards['src/multi.ts']!;

  // Unknown clusterKey rejected
  await expect(runSurgeon({
    repoPath: multiRepo, shard: triagedShard, clusterKey: 'unknown-key', store, logger, runWorker: fakeWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'INVALID_HANDOFF');

  // Cluster A attempt 1
  const a1 = await runSurgeon({ repoPath: multiRepo, shard: triagedShard, store, logger, runWorker: fakeWorker });
  await removeShardWorktree(multiRepo, a1.worktree.worktreePath, a1.worktree.branchName).catch(() => undefined);
  expect(a1.clusterKey).toBe(keyA);
  expect(a1.attempt).toBe(1);

  // Stale caller state (reusing triagedShard) rejected
  await expect(runSurgeon({
    repoPath: multiRepo, shard: triagedShard, store, logger, runWorker: fakeWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'STALE_CALLER_STATE');

  // Cluster A attempt 2
  const afterA1 = (await store.load())!.shards['src/multi.ts']!;
  const a2 = await runSurgeon({
    repoPath: multiRepo,
    shard: afterA1,
    clusterKey: keyA,
    retryFeedback: 'mA survived',
    priorSessionId: 'sess_cluster_A',
    store,
    logger,
    runWorker: fakeWorker,
  });
  await removeShardWorktree(multiRepo, a2.worktree.worktreePath, a2.worktree.branchName).catch(() => undefined);
  expect(a2.attempt).toBe(2);

  // Cluster A attempt 3 rejected
  const afterA2 = (await store.load())!.shards['src/multi.ts']!;
  await expect(runSurgeon({
    repoPath: multiRepo,
    shard: afterA2,
    clusterKey: keyA,
    retryFeedback: 'mA retry 3',
    priorSessionId: 'sess_cluster_A',
    store,
    logger,
    runWorker: fakeWorker,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'ATTEMPT_LIMIT_REACHED');

  // Cluster B still gets its own independent attempt 1
  const b1 = await runSurgeon({
    repoPath: multiRepo,
    shard: afterA2,
    clusterKey: keyB,
    store,
    logger,
    runWorker: fakeWorker,
  });
  await removeShardWorktree(multiRepo, b1.worktree.worktreePath, b1.worktree.branchName).catch(() => undefined);
  expect(b1.clusterKey).toBe(keyB);
  expect(b1.attempt).toBe(1);
  expect(b1.workerResult.sessionId).toBe('sess_cluster_B');

  const finalShard = (await store.load())!.shards['src/multi.ts']!;
  const persistedClusters = (finalShard.surgeonState as { clusters: Record<string, { attempts: number; sessionId?: string }> }).clusters;
  expect(persistedClusters[keyA]?.attempts).toBe(2);
  expect(persistedClusters[keyA]?.sessionId).toBe('sess_cluster_A');
  expect(persistedClusters[keyB]?.attempts).toBe(1);
  expect(persistedClusters[keyB]?.sessionId).toBe('sess_cluster_B');
  expect(workerCalls).toEqual([
    { attempt: 1, sessionId: undefined },
    { attempt: 2, sessionId: 'sess_cluster_A' },
    { attempt: 1, sessionId: undefined },
  ]);
});

it('guards reservation and completion against competing updates without removing worktree, and rejects missing session on interrupted retry', async () => {
  await installFakeStryker(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  await runNightshiftCrew({ repoPath: repoDir, store, logger });
  const shard = (await store.load())!.shards['src/alpha.ts']!;

  // 1. Competing update between initial load and reservation
  const workerSpy = vi.fn();
  let capturedWorktreePath = '';
  await expect(runSurgeon({
    repoPath: repoDir,
    shard,
    store,
    logger,
    runWorker: workerSpy,
    buildContext: async (ctxOpts) => {
      capturedWorktreePath = ctxOpts.repoPath;
      // Competing caller reserves PATCHING first
      await store.transition('src/alpha.ts', 'PATCHING', {
        attempts: 1,
        surgeonState: { competing: true },
      });
      return buildSurgeonContext(ctxOpts);
    },
  })).rejects.toSatisfy((e: unknown) => e instanceof CheckpointError && e.code === 'STALE_STATE');

  expect(workerSpy).not.toHaveBeenCalled();
  expect((await stat(capturedWorktreePath)).isDirectory()).toBe(true);
  expect((await store.load())?.shards['src/alpha.ts']?.surgeonState).toMatchObject({ competing: true });

  // Clean up competing worktree before next subtest
  await removeShardWorktree(repoDir, capturedWorktreePath).catch(() => undefined);

  // 2. Missing persisted session on interrupted attempt rejects guessed priorSessionId
  const interruptedShard = (await store.load())!.shards['src/alpha.ts']!;
  const cluster = (interruptedShard.triageHandoff as { rankedClusters: Array<{ cluster: Parameters<typeof computeClusterKey>[0] }> }).rankedClusters[0]!.cluster;
  const clusterKey = computeClusterKey(cluster);
  await store.transition('src/alpha.ts', 'PATCHING', {
    attempts: 1,
    surgeonState: {
      clusterKey,
      attempt: 1,
      testPath: 'tests/alpha.test.ts',
      verified: false,
      clusters: {
        [clusterKey]: {
          clusterKey,
          attempts: 1,
          testPath: 'tests/alpha.test.ts',
          verified: false,
        },
      },
    },
  });
  const missingSessionShard = (await store.load())!.shards['src/alpha.ts']!;
  await expect(runSurgeon({
    repoPath: repoDir,
    shard: missingSessionShard,
    clusterKey,
    retryFeedback: 'retry',
    priorSessionId: 'guessed_sess_id',
    store,
    logger,
    runWorker: workerSpy,
  })).rejects.toSatisfy((e: unknown) => e instanceof SurgeonError && e.code === 'RETRY_CONTEXT_REQUIRED');
  expect(workerSpy).not.toHaveBeenCalled();

  // 3. Stale completion: competing update happens while worker is running
  const repo2 = join(tempRoot, 'repo2');
  const state2 = join(tempRoot, '.omega', 'state2.json');
  await mkdir(join(repo2, 'src'), { recursive: true });
  await mkdir(join(repo2, 'tests'), { recursive: true });
  await git(repo2, ['init', '-b', 'main']);
  await git(repo2, ['config', 'user.name', 'Test User']);
  await git(repo2, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repo2, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repo2, 'src', 'alpha.ts'), sourceCode, 'utf8');
  await writeFile(join(repo2, 'tests', 'alpha.test.ts'), 'export {};\n', 'utf8');
  await git(repo2, ['add', '.']);
  await git(repo2, ['commit', '-m', 'init']);
  await installFakeStryker(repo2);

  const store2 = new CheckpointStore(state2);
  await runNightshiftCrew({ repoPath: repo2, store: store2, logger });
  const shard2 = (await store2.load())!.shards['src/alpha.ts']!;

  let repo2WorktreePath = '';
  try {
    await expect(runSurgeon({
      repoPath: repo2,
      shard: shard2,
      store: store2,
      logger,
      runWorker: async (opts) => {
        repo2WorktreePath = opts.worktree.worktreePath;
        // Competing update during worker execution
        await store2.transition('src/alpha.ts', 'DEFERRED_TO_HUMAN', { lastError: 'cancelled mid-run' });
        return {
          attempt: 1,
          sessionId: 'sess_late',
          outcomeStatus: 'completed',
          finalText: 'ok',
          observedIdentity: {},
          usage: { status: 'unknown', reason: 'test' },
          verified: false,
          worktreePath: opts.worktree.worktreePath,
          args: [],
        };
      },
    })).rejects.toSatisfy((e: unknown) => e instanceof CheckpointError && e.code === 'STALE_STATE');
  } finally {
    if (repo2WorktreePath) {
      await removeShardWorktree(repo2, repo2WorktreePath).catch(() => undefined);
    }
  }

  expect((await store2.load())?.shards['src/alpha.ts']?.state).toBe('DEFERRED_TO_HUMAN');
});
