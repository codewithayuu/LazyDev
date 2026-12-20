import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runNightshiftCrew } from '../src/crew/nightshiftCrew.js';
import { computeClusterKey } from '../src/crew/surgeon.js';
import { INTEGRATION_BRANCH } from '../src/git/worktree.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let statePath: string;
let logPath: string;

const multiSource = [
  'export const fnA = (x: number) => (x > 0 ? x + 1 : 0);',
  ...Array.from({ length: 18 }, (_, i) => `export const pad${i} = ${i};`),
  'export const fnB = (y: number) => (y > 0 ? y + 2 : 0);',
  '',
].join('\n');

const baseTest = [
  'import { expect, it } from "vitest";',
  'it("base", () => { expect(1).toBe(1); });',
  '',
].join('\n');

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function installDummyStrykerBin(targetRepo: string): Promise<void> {
  const binDir = join(targetRepo, 'node_modules', '.bin');
  const binPath = join(binDir, 'stryker');
  await mkdir(binDir, { recursive: true });
  await writeFile(binPath, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(binPath, 0o755);
}

function makeStrykerExec(
  mutants: Array<{ id: string; line: number; replacement: string; status: 'Survived' | 'Killed' }>,
): StrykerExec {
  return async (_cmd, args, options) => {
    const mutateArg = args[args.indexOf('--mutate') + 1] ?? '';
    const isScoped = mutateArg.includes(':');
    const [filePath, range] = mutateArg.split(':');
    const [startStr, endStr] = (range ?? '').split('-');
    const start = Number(startStr);
    const end = Number(endStr);

    const filtered = isScoped
      ? mutants.filter(m => m.line >= start && m.line <= end)
      : mutants;

    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      schemaVersion: '1.0',
      files: {
        [filePath!]: {
          source: multiSource,
          mutants: filtered.map(m => ({
            id: m.id,
            mutatorName: 'ArithmeticOperator',
            replacement: m.replacement,
            status: m.status,
            location: { start: { line: m.line, column: 44 }, end: { line: m.line, column: 49 } },
          })),
        },
      },
    }), 'utf8');
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-full-crew-'));
  repoDir = join(tempRoot, 'repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'multi.ts'), multiSource, 'utf8');
  await writeFile(join(repoDir, 'tests', 'multi.test.ts'), baseTest, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
  await installDummyStrykerBin(repoDir);
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('runs full Omega crew serially across two clusters, promotes onto integration branch, preserves dirty main, and skips on restart', async () => {
  // Dirty main must remain untouched
  await writeFile(join(repoDir, 'src', 'multi.ts'), '// dirty main\n' + multiSource, 'utf8');

  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  const intentsSeen: unknown[] = [];
  const origTransition = store.transition.bind(store);
  vi.spyOn(store, 'transition').mockImplementation(async (id, to, update, expected) => {
    const res = await origTransition(id, to, update, expected);
    const intent = (res.surgeonState as { promotionIntent?: unknown } | undefined)?.promotionIntent;
    if (intent) intentsSeen.push(intent);
    return res;
  });

  const workerCalls: number[] = [];
  const runWorker: typeof runTirionWorker = async (opts) => {
    workerCalls.push(opts.attempt);
    const testFile = join(opts.worktree.worktreePath, 'tests', 'multi.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(
      testFile,
      existing + `it("kills line ${opts.context.startLine}", () => { expect(Number("${opts.context.startLine}")).toBe(${opts.context.startLine}); });\n`,
      'utf8',
    );
    return {
      attempt: opts.attempt,
      sessionId: `sess_line_${opts.context.startLine}`,
      outcomeStatus: 'completed',
      finalText: 'added test',
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured', inputTokens: 50, outputTokens: 20, reasoningOutputTokens: 0, estimatedUsdMicros: 5 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const baselineExec = makeStrykerExec([
    { id: 'b1', line: 1, replacement: 'x - 1', status: 'Survived' },
    { id: 'b2', line: 20, replacement: 'y - 2', status: 'Survived' },
  ]);
  const gatekeeperExec = makeStrykerExec([
    { id: 'g1', line: 1, replacement: 'x - 1', status: 'Killed' },
    { id: 'g2', line: 20, replacement: 'y - 2', status: 'Killed' },
  ]);

  const res1 = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: baselineExec,
    gatekeeperStrykerExec: gatekeeperExec,
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(res1.executedSteps).toEqual(['Scout', 'Triage', 'Surgeon', 'Gatekeeper']);
  expect(res1.verified).toHaveLength(1);
  expect(res1.verified[0]?.commitShas).toHaveLength(2);
  expect(intentsSeen).toHaveLength(2);
  expect(workerCalls).toEqual([1, 1]);

  const saved = await new CheckpointStore(statePath).load();
  const shard = saved?.shards['src/multi.ts'];
  expect(shard?.state).toBe('VERIFIED');
  expect(shard?.commitSha).toBe(res1.verified[0]?.commitShas[1]);
  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(shard?.commitSha);
  expect(await readFile(join(repoDir, 'src', 'multi.ts'), 'utf8')).toContain('// dirty main');

  // Fresh store restart skips VERIFIED with zero worker/gatekeeper/promote calls
  const promoteSpy = vi.fn();
  const workerSpy = vi.fn();
  const res2 = await runNightshiftCrew({
    repoPath: repoDir,
    store: new CheckpointStore(statePath),
    logger,
    executeGatekeeper: true,
    runWorker: workerSpy,
    promoteFn: promoteSpy,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(res2.skippedTerminal).toEqual(['src/multi.ts']);
  expect(res2.verified).toEqual([]);
  expect(workerSpy).not.toHaveBeenCalled();
  expect(promoteSpy).not.toHaveBeenCalled();
});

it('retries once on Gatekeeper failure, defers after second failure, and preserves partial cluster commits', async () => {
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  const feedbackSeen: Array<string | undefined> = [];

  const runWorker: typeof runTirionWorker = async (opts) => {
    feedbackSeen.push(opts.feedback);
    const testFile = join(opts.worktree.worktreePath, 'tests', 'multi.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(
      testFile,
      existing + `it("attempt ${opts.attempt} line ${opts.context.startLine}", () => { expect(Number("${opts.attempt}")).toBe(${opts.attempt}); });\n`,
      'utf8',
    );
    return {
      attempt: opts.attempt,
      sessionId: opts.sessionId ?? `sess_${opts.context.startLine}`,
      outcomeStatus: 'completed',
      finalText: 'edited',
      observedIdentity: {},
      usage: { status: 'unknown', reason: 'test' },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const baselineExec = makeStrykerExec([
    { id: 'b1', line: 1, replacement: 'x - 1', status: 'Survived' },
    { id: 'b2', line: 20, replacement: 'y - 2', status: 'Survived' },
  ]);
  // Line 1 is Killed; line 20 remains Survived on both attempts!
  const partialExec = makeStrykerExec([
    { id: 'g1', line: 1, replacement: 'x - 1', status: 'Killed' },
    { id: 'g2', line: 20, replacement: 'y - 2', status: 'Survived' },
  ]);

  const res = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: baselineExec,
    gatekeeperStrykerExec: partialExec,
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(res.verified).toEqual([]);
  expect(res.deferred).toHaveLength(1);
  expect(res.deferred[0]?.reason).toContain('PARTIAL_KILL');
  expect(feedbackSeen[0]).toBeUndefined(); // cluster 1 attempt 1
  expect(feedbackSeen[1]).toBeUndefined(); // cluster 2 attempt 1
  expect(feedbackSeen[2]).toContain('Surviving target mutants remain'); // cluster 2 attempt 2

  const saved = await store.load();
  const shard = saved?.shards['src/multi.ts'];
  expect(shard?.state).toBe('DEFERRED_TO_HUMAN');
  const clusters = (shard?.surgeonState as { clusters: Record<string, { verified: boolean; commitSha?: string; attempts: number }> }).clusters;
  const clusterA = {
    filePath: 'src/multi.ts',
    startLine: 1,
    endLine: 1,
    mutants: [{
      id: 'b1', filePath: 'src/multi.ts', mutatorName: 'ArithmeticOperator',
      original: 'x + 1', replacement: 'x - 1', status: 'Survived' as const,
      statusReason: undefined,
      location: { start: { line: 1, column: 44 }, end: { line: 1, column: 49 } },
    }],
  };
  const keyA = computeClusterKey(clusterA);
  expect(clusters[keyA]?.verified).toBe(true);
  expect(clusters[keyA]?.commitSha).toBeTruthy();
});

it('defers on QUALITY_UNAVAILABLE without spending a second generation attempt', async () => {
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  const workerAttempts: number[] = [];

  const runWorker: typeof runTirionWorker = async (opts) => {
    workerAttempts.push(opts.attempt);
    const testFile = join(opts.worktree.worktreePath, 'tests', 'multi.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(testFile, existing + 'it("new", () => { expect(Number("2")).toBe(2); });\n', 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: 'sess_q',
      outcomeStatus: 'completed',
      finalText: 'ok',
      observedIdentity: {},
      usage: { status: 'unknown', reason: 'test' },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const res = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: makeStrykerExec([{ id: 'b1', line: 1, replacement: 'x - 1', status: 'Survived' }]),
    gatekeeperStrykerExec: makeStrykerExec([{ id: 'g1', line: 1, replacement: 'x - 1', status: 'Killed' }]),
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    // runQualityCheck intentionally omitted -> QUALITY_UNAVAILABLE
  });

  expect(workerAttempts).toEqual([1]);
  expect(res.deferred).toHaveLength(1);
  expect(res.deferred[0]?.reason).toContain('QUALITY_UNAVAILABLE');
  expect((await store.load())?.shards['src/multi.ts']?.state).toBe('DEFERRED_TO_HUMAN');
});

function makeMultiFileStrykerExec(
  fileSpecs: Record<string, {
    source: string;
    mutants: Array<{ id: string; line: number; replacement: string; status: 'Survived' | 'Killed' }>;
  }>,
): StrykerExec {
  return async (_cmd, args, options) => {
    const mutateArg = args[args.indexOf('--mutate') + 1] ?? '';
    const isScoped = mutateArg.includes(':');
    const [filePath, range] = mutateArg.split(':');
    const [startStr, endStr] = (range ?? '').split('-');
    const start = Number(startStr);
    const end = Number(endStr);

    const spec = fileSpecs[filePath!];
    if (!spec) {
      throw new Error(`Unexpected mutate target: ${mutateArg}`);
    }
    const filtered = isScoped
      ? spec.mutants.filter(m => m.line >= start && m.line <= end)
      : spec.mutants;

    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      schemaVersion: '1.0',
      files: {
        [filePath!]: {
          source: spec.source,
          mutants: filtered.map(m => ({
            id: m.id,
            mutatorName: 'ArithmeticOperator',
            replacement: m.replacement,
            status: m.status,
            location: { start: { line: m.line, column: 44 }, end: { line: m.line, column: 49 } },
          })),
        },
      },
    }), 'utf8');
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };
}

async function setupMultiFileRepo(targetRepo: string): Promise<{ alphaSource: string; betaSource: string }> {
  const alphaSource = 'export const alpha = (x: number) => (x > 0 ? x + 1 : 0);\n';
  const betaSource = 'export const beta = (y: number) => (y > 0 ? y + 2 : 0);\n';
  await rm(join(targetRepo, 'src', 'multi.ts'));
  await rm(join(targetRepo, 'tests', 'multi.test.ts'));
  await writeFile(join(targetRepo, 'src', 'alpha.ts'), alphaSource, 'utf8');
  await writeFile(join(targetRepo, 'src', 'beta.ts'), betaSource, 'utf8');
  await writeFile(join(targetRepo, 'tests', 'alpha.test.ts'), baseTest, 'utf8');
  await writeFile(join(targetRepo, 'tests', 'beta.test.ts'), baseTest, 'utf8');
  await git(targetRepo, ['add', '-A']);
  await git(targetRepo, ['commit', '-m', 'multi-file setup']);
  return { alphaSource, betaSource };
}

it('runs Surgeon and Gatekeeper serially per shard across distinct files so second sees first commit, both promote, and restart skips terminals', async () => {
  const { alphaSource, betaSource } = await setupMultiFileRepo(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  const workerShards: string[] = [];
  const workerBaseShas: string[] = [];
  let betaSawAlphaTest = false;

  const runWorker: typeof runTirionWorker = async (opts) => {
    workerShards.push(opts.worktree.shardId);
    workerBaseShas.push(opts.worktree.baseSha);

    if (opts.worktree.shardId === 'src/beta.ts') {
      const alphaTestInBetaWorktree = await readFile(
        join(opts.worktree.worktreePath, 'tests', 'alpha.test.ts'),
        'utf8',
      );
      betaSawAlphaTest = alphaTestInBetaWorktree.includes('kills alpha');
    }

    const testRel = opts.worktree.shardId === 'src/alpha.ts' ? 'tests/alpha.test.ts' : 'tests/beta.test.ts';
    const label = opts.worktree.shardId === 'src/alpha.ts' ? 'kills alpha' : 'kills beta';
    const testFile = join(opts.worktree.worktreePath, testRel);
    const existing = await readFile(testFile, 'utf8');
    await writeFile(
      testFile,
      existing + `it("${label}", () => { expect(Number("1")).toBe(1); });\n`,
      'utf8',
    );
    return {
      attempt: opts.attempt,
      sessionId: `sess_${opts.worktree.shardId}`,
      outcomeStatus: 'completed',
      finalText: `added test for ${opts.worktree.shardId}`,
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured', inputTokens: 40, outputTokens: 15, reasoningOutputTokens: 0, estimatedUsdMicros: 4 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const res1 = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: makeMultiFileStrykerExec({
      'src/alpha.ts': { source: alphaSource, mutants: [{ id: 'a1', line: 1, replacement: 'x - 1', status: 'Survived' }] },
      'src/beta.ts': { source: betaSource, mutants: [{ id: 'b1', line: 1, replacement: 'y - 2', status: 'Survived' }] },
    }),
    gatekeeperStrykerExec: makeMultiFileStrykerExec({
      'src/alpha.ts': { source: alphaSource, mutants: [{ id: 'a1', line: 1, replacement: 'x - 1', status: 'Killed' }] },
      'src/beta.ts': { source: betaSource, mutants: [{ id: 'b1', line: 1, replacement: 'y - 2', status: 'Killed' }] },
    }),
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(res1.executedSteps).toEqual([
    'Scout', 'Triage', 'Surgeon', 'Gatekeeper', 'Surgeon', 'Gatekeeper',
  ]);
  expect(workerShards).toEqual(['src/alpha.ts', 'src/beta.ts']);
  expect(betaSawAlphaTest).toBe(true);
  expect(res1.verified).toHaveLength(2);
  const alphaSha = res1.verified[0]!.commitShas[0]!;
  const betaSha = res1.verified[1]!.commitShas[0]!;
  expect(workerBaseShas[1]).toBe(alphaSha);
  expect(await git(repoDir, ['rev-parse', `${betaSha}^`])).toBe(alphaSha);
  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(betaSha);

  // Terminal restart skips both shards with zero extra generation/verification/promotion
  const workerSpy = vi.fn();
  const testSpy = vi.fn();
  const promoteSpy = vi.fn();
  const res2 = await runNightshiftCrew({
    repoPath: repoDir,
    store: new CheckpointStore(statePath),
    logger,
    executeGatekeeper: true,
    runWorker: workerSpy,
    runTests: testSpy,
    promoteFn: promoteSpy,
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(res2.executedSteps).toEqual(['Scout', 'Triage']);
  expect(res2.skippedTerminal).toEqual(['src/alpha.ts', 'src/beta.ts']);
  expect(res2.verified).toEqual([]);
  expect(workerSpy).not.toHaveBeenCalled();
  expect(testSpy).not.toHaveBeenCalled();
  expect(promoteSpy).not.toHaveBeenCalled();
});

it('does not block later files when the first file is deferred', async () => {
  const { alphaSource, betaSource } = await setupMultiFileRepo(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });

  const runWorker: typeof runTirionWorker = async (opts) => {
    const testRel = opts.worktree.shardId === 'src/alpha.ts' ? 'tests/alpha.test.ts' : 'tests/beta.test.ts';
    const testFile = join(opts.worktree.worktreePath, testRel);
    const existing = await readFile(testFile, 'utf8');
    await writeFile(
      testFile,
      existing + `it("attempt ${opts.attempt} ${opts.worktree.shardId}", () => { expect(Number("1")).toBe(1); });\n`,
      'utf8',
    );
    return {
      attempt: opts.attempt,
      sessionId: opts.sessionId ?? `sess_${opts.worktree.shardId}`,
      outcomeStatus: 'completed',
      finalText: 'edited',
      observedIdentity: {},
      usage: { status: 'unknown', reason: 'test' },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const res = await runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: makeMultiFileStrykerExec({
      'src/alpha.ts': { source: alphaSource, mutants: [{ id: 'a1', line: 1, replacement: 'x - 1', status: 'Survived' }] },
      'src/beta.ts': { source: betaSource, mutants: [{ id: 'b1', line: 1, replacement: 'y - 2', status: 'Survived' }] },
    }),
    gatekeeperStrykerExec: makeMultiFileStrykerExec({
      // alpha stays Survived on both attempts; beta is Killed
      'src/alpha.ts': { source: alphaSource, mutants: [{ id: 'a1', line: 1, replacement: 'x - 1', status: 'Survived' }] },
      'src/beta.ts': { source: betaSource, mutants: [{ id: 'b1', line: 1, replacement: 'y - 2', status: 'Killed' }] },
    }),
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(res.executedSteps).toEqual([
    'Scout', 'Triage', 'Surgeon', 'Gatekeeper', 'Surgeon', 'Gatekeeper',
  ]);
  expect(res.deferred).toHaveLength(1);
  expect(res.deferred[0]?.shardId).toBe('src/alpha.ts');
  expect(res.verified).toHaveLength(1);
  expect(res.verified[0]?.shardId).toBe('src/beta.ts');

  const betaSha = res.verified[0]!.commitShas[0]!;
  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(betaSha);
  const saved = await store.load();
  expect(saved?.shards['src/alpha.ts']?.state).toBe('DEFERRED_TO_HUMAN');
  expect(saved?.shards['src/beta.ts']?.state).toBe('VERIFIED');
});

it('fails closed on external integration branch divergence without overwriting external work', async () => {
  const { alphaSource, betaSource } = await setupMultiFileRepo(repoDir);
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  let externalSha = '';

  const runWorker: typeof runTirionWorker = async (opts) => {
    const testRel = opts.worktree.shardId === 'src/alpha.ts' ? 'tests/alpha.test.ts' : 'tests/beta.test.ts';
    const testFile = join(opts.worktree.worktreePath, testRel);
    const existing = await readFile(testFile, 'utf8');
    await writeFile(testFile, existing + 'it("kills", () => { expect(Number("1")).toBe(1); });\n', 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: `sess_${opts.worktree.shardId}`,
      outcomeStatus: 'completed',
      finalText: 'edited',
      observedIdentity: {},
      usage: { status: 'unknown', reason: 'test' },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  await expect(runNightshiftCrew({
    repoPath: repoDir,
    store,
    logger,
    executeGatekeeper: true,
    strykerExec: makeMultiFileStrykerExec({
      'src/alpha.ts': { source: alphaSource, mutants: [{ id: 'a1', line: 1, replacement: 'x - 1', status: 'Survived' }] },
      'src/beta.ts': { source: betaSource, mutants: [{ id: 'b1', line: 1, replacement: 'y - 2', status: 'Survived' }] },
    }),
    gatekeeperStrykerExec: makeMultiFileStrykerExec({
      'src/alpha.ts': { source: alphaSource, mutants: [{ id: 'a1', line: 1, replacement: 'x - 1', status: 'Killed' }] },
      'src/beta.ts': { source: betaSource, mutants: [{ id: 'b1', line: 1, replacement: 'y - 2', status: 'Killed' }] },
    }),
    runWorker,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => {
      // Simulate an external commit advancing refs/heads/nightshift/mutants-killed after Surgeon branched
      const parentSha = await git(repoDir, ['rev-parse', INTEGRATION_BRANCH]);
      const emptyTree = await git(repoDir, ['rev-parse', `${parentSha}^{tree}`]);
      const extCommit = await git(repoDir, ['commit-tree', emptyTree, '-p', parentSha, '-m', 'external work']);
      await git(repoDir, ['update-ref', `refs/heads/${INTEGRATION_BRANCH}`, extCommit, parentSha]);
      externalSha = extCommit;
      return { passed: true, newIssues: 0, diffHash };
    },
  })).rejects.toThrow();

  expect(externalSha).not.toBe('');
  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(externalSha);
  expect(await git(repoDir, ['show', `${externalSha}:tests/alpha.test.ts`])).not.toContain('it("kills"');
});

it('runs focused single-mutant follow-up when partial kill leaves 1 survivor, succeeding when killed and deferring if it still fails', async () => {
  const twoMutantSource = 'export const fnA = (x: number) => (x > 0 ? x + 1 : 0);\n';
  await writeFile(join(repoDir, 'src', 'multi.ts'), twoMutantSource, 'utf8');
  await git(repoDir, ['add', 'src/multi.ts']);
  await git(repoDir, ['commit', '-m', 'single cluster two mutants']);

  const buildClusterStrykerExec = (
    onGatekeeperCall: (callIdx: number) => Array<{ id: string; mutatorName: string; replacement: string; status: 'Survived' | 'Killed'; colStart: number; colEnd: number }>,
  ): StrykerExec => {
    let callIdx = 0;
    return async (_cmd, args, options) => {
      const mutateArg = args[args.indexOf('--mutate') + 1] ?? '';
      const filePath = mutateArg.split(':')[0]!;
      const isScoped = mutateArg.includes(':');
      const items = isScoped
        ? onGatekeeperCall(++callIdx)
        : [
            { id: 'm-cond', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Survived' as const, colStart: 36, colEnd: 41 },
            { id: 'm-arith', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Survived' as const, colStart: 44, colEnd: 49 },
          ];
      const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
      await writeFile(reportPath, JSON.stringify({
        schemaVersion: '1.0',
        files: {
          [filePath]: {
            source: twoMutantSource,
            mutants: items.map(m => ({
              id: m.id,
              mutatorName: m.mutatorName,
              replacement: m.replacement,
              status: m.status,
              location: { start: { line: 1, column: m.colStart }, end: { line: 1, column: m.colEnd } },
            })),
          },
        },
      }), 'utf8');
      const future = new Date(Date.now() + 1_000);
      await utimes(reportPath, future, future);
      return { stdout: '', stderr: '', code: 0 };
    };
  };

  // Case 1: Attempt 1 kills m-cond and leaves 1 survivor (m-arith); focused follow-up kills both -> VERIFIED
  const storePass = new CheckpointStore(statePath);
  const loggerPass = new Logger({ path: logPath });
  const observedMutantCounts: number[] = [];
  const observedFeedbacks: Array<string | undefined> = [];

  const runWorkerPass: typeof runTirionWorker = async (opts) => {
    observedMutantCounts.push(opts.context.mutants.length);
    observedFeedbacks.push(opts.feedback);
    const testFile = join(opts.worktree.worktreePath, 'tests', 'multi.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(
      testFile,
      existing + `it("kills attempt ${opts.attempt}", () => { expect(Number("${opts.attempt}")).toBe(${opts.attempt}); });\n`,
      'utf8',
    );
    return {
      attempt: opts.attempt,
      sessionId: opts.sessionId ?? 'sess_partial_pass',
      outcomeStatus: 'completed',
      finalText: 'edited',
      observedIdentity: {},
      usage: { status: 'measured', inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, estimatedUsdMicros: 10 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const passRes = await runNightshiftCrew({
    repoPath: repoDir,
    store: storePass,
    logger: loggerPass,
    executeGatekeeper: true,
    strykerExec: buildClusterStrykerExec(() => []),
    gatekeeperStrykerExec: buildClusterStrykerExec((callIdx) => (
      callIdx === 1
        ? [
            { id: 'm-cond', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed', colStart: 36, colEnd: 41 },
            { id: 'm-arith', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Survived', colStart: 44, colEnd: 49 },
          ]
        : [
            { id: 'm-cond', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed', colStart: 36, colEnd: 41 },
            { id: 'm-arith', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Killed', colStart: 44, colEnd: 49 },
          ]
    )),
    runWorker: runWorkerPass,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(passRes.verified).toHaveLength(1);
  expect(passRes.deferred).toEqual([]);
  expect(observedMutantCounts).toEqual([2, 1]);
  expect(observedFeedbacks[1]).toContain('Focused single-mutant follow-up');
  expect(observedFeedbacks[1]).toContain('m-arith');
  const savedPass = await storePass.load();
  expect(savedPass?.shards['src/multi.ts']?.state).toBe('VERIFIED');
  expect(savedPass?.shards['src/multi.ts']?.attempts).toBe(2);

  // Case 2: Focused single-mutant follow-up still leaves 1 survivor -> defers cleanly
  const failStatePath = join(tempRoot, '.omega', 'nightshift-fail-state.json');
  const storeFail = new CheckpointStore(failStatePath);
  const failRes = await runNightshiftCrew({
    repoPath: repoDir,
    store: storeFail,
    logger: loggerPass,
    executeGatekeeper: true,
    strykerExec: buildClusterStrykerExec(() => []),
    gatekeeperStrykerExec: buildClusterStrykerExec(() => [
      { id: 'm-cond', mutatorName: 'ConditionalExpression', replacement: 'true', status: 'Killed', colStart: 36, colEnd: 41 },
      { id: 'm-arith', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Survived', colStart: 44, colEnd: 49 },
    ]),
    runWorker: runWorkerPass,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
  });

  expect(failRes.verified).toEqual([]);
  expect(failRes.deferred).toHaveLength(1);
  expect(failRes.deferred[0]?.reason).toContain('PARTIAL_KILL');
  const savedFail = await storeFail.load();
  expect(savedFail?.shards['src/multi.ts']?.state).toBe('DEFERRED_TO_HUMAN');
  expect(savedFail?.shards['src/multi.ts']?.attempts).toBe(2);
});
