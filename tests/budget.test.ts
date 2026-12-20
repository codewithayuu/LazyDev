import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseCliArgs, runCli, type CliIO } from '../src/cli.js';
import { computeClusterKey } from '../src/crew/surgeon.js';
import { buildMorningReportData } from '../src/report/evidence.js';
import { computeCheckpointSpend, evaluateBudget, formatUsdMicros, parseBudgetUsdMicros } from '../src/state/budget.js';
import { CheckpointStore, type Checkpoint } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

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

async function writeExec(dir: string, name: string, script: string): Promise<string> {
  const p = join(dir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(p, `#!/usr/bin/env node\n${script}\n`, 'utf8');
  await chmod(p, 0o755);
  return p;
}

describe('--budget-usd parsing, accounting, and crew enforcement', () => {
  let tempRoot: string;
  let repoDir: string;
  let binDir: string;
  let statePath: string;
  let logPath: string;
  let fakePnpm: string;
  let fakeTirion: string;
  let fakeQuality: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-budget-'));
    repoDir = join(tempRoot, 'repo');
    binDir = join(tempRoot, 'bin');
    statePath = join(tempRoot, '.omega', 'nightshift-state.json');
    logPath = join(tempRoot, 'runs', 'night-shift.log');

    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(join(repoDir, 'tests'), { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
    await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const alpha = (x: number) => (x > 0 ? x + 1 : 0);\n', 'utf8');
    await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'import { expect, it } from "vitest";\nit("a", () => { expect(1).toBe(1); });\n', 'utf8');
    await writeFile(join(repoDir, 'src', 'beta.ts'), 'export const beta = (x: number) => (x > 0 ? x + 2 : 0);\n', 'utf8');
    await writeFile(join(repoDir, 'tests', 'beta.test.ts'), 'import { expect, it } from "vitest";\nit("b", () => { expect(1).toBe(1); });\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init two shards']);

    await writeExec(join(repoDir, 'node_modules', '.bin'), 'stryker', 'process.exit(0);');
    await writeExec(join(repoDir, 'node_modules', '.bin'), 'vitest', 'process.exit(0);');
    fakePnpm = await writeExec(binDir, 'pnpm', `if (process.argv.includes('--version')) console.log('10.0.0');`);
    fakeTirion = await writeExec(binDir, 'tirion', `if (process.argv.includes('--version')) console.log('tirion 1.0.0');`);
    fakeQuality = await writeExec(
      binDir,
      'quality-ok',
      `console.log(JSON.stringify({ projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT, diffHash: process.env.NIGHTSHIFT_DIFF_HASH, analysisId: 'a1', qualityGate: 'OK', newIssues: 0 }));`,
    );
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('parses exact integer USD micros and rejects invalid values', async () => {
    expect(parseBudgetUsdMicros('0')).toBe(0);
    expect(parseBudgetUsdMicros('0.00')).toBe(0);
    expect(parseBudgetUsdMicros('0.000001')).toBe(1);
    expect(parseBudgetUsdMicros('1.25')).toBe(1_250_000);
    expect(parseBudgetUsdMicros('0.002500')).toBe(2500);
    expect(formatUsdMicros(2500)).toBe('0.002500');

    for (const invalid of ['', '  ', '-1', '-0.01', 'abc', 'NaN', '$5', '1e5', '0.0000001']) {
      expect(() => parseBudgetUsdMicros(invalid)).toThrow();
    }

    const cliInvalid = makeMemoryIO();
    expect(await runCli(['--shift', '--budget-usd', '0.0000001'], cliInvalid.io)).toBe(2);
    expect(cliInvalid.stderr()).toContain('--budget-usd');

    expect(() => parseCliArgs(['--shift', '--budget-usd', '1', '--budget-usd', '2'])).toThrow('Duplicate option: --budget-usd');
  });

  it('enforces exact boundary, deduplicates attempts, and blocks on unknown usage', () => {
    const checkpoint: Checkpoint = {
      version: 1,
      repoPath: '/tmp/repo',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:10:00.000Z',
      shards: {
        'src/a.ts': {
          id: 'src/a.ts',
          state: 'VERIFIED',
          clusters: [],
          attempts: 2,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:10:00.000Z',
          surgeonState: {
            clusters: {
              k1: {
                clusterKey: 'k1',
                attempts: 2,
                attemptRecords: [
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0, estimatedUsdMicros: 1000 } },
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0, estimatedUsdMicros: 1000 } },
                  { attempt: 2, usage: { status: 'measured', inputTokens: 20, outputTokens: 5, reasoningOutputTokens: 0, estimatedUsdMicros: 1500 } },
                ],
              },
            },
          },
        },
      },
    };

    const spend = computeCheckpointSpend(checkpoint);
    expect(spend.measuredAttempts).toBe(2);
    expect(spend.spentUsdMicros).toBe(2500);

    const under = evaluateBudget(checkpoint, 2501);
    expect(under.allowed).toBe(true);
    if (under.allowed) expect(under.remainingUsdMicros).toBe(1);

    const exact = evaluateBudget(checkpoint, 2500);
    expect(exact.allowed).toBe(false);
    if (!exact.allowed) expect(exact.reason).toContain('not a provider hard cap');

    const unknownCheckpoint: Checkpoint = {
      ...checkpoint,
      shards: {
        'src/u.ts': {
          id: 'src/u.ts',
          state: 'PATCHING',
          clusters: [],
          attempts: 1,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:05:00.000Z',
          surgeonState: {
            clusters: {
              k1: {
                clusterKey: 'k1',
                attempts: 1,
                attemptRecords: [{ attempt: 1, usage: { status: 'unknown', reason: 'no usage' } }],
              },
            },
          },
        },
      },
    };
    const unknownDecision = evaluateBudget(unknownCheckpoint, 1_000_000);
    expect(unknownDecision.allowed).toBe(false);
    if (!unknownDecision.allowed) expect(unknownDecision.reason).toContain('unresolved/unknown spend');
  });

  it('reports budget cutoff in preflight and stops --budget-usd 0 before any paid worker call', async () => {
    const preIo = makeMemoryIO();
    const preCode = await runCli(
      ['--preflight', '--repo', repoDir, '--budget-usd', '0', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      preIo.io,
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }, pnpmBin: fakePnpm, tirionBin: fakeTirion },
    );
    expect(preCode).toBe(0);
    expect(preIo.stdout()).toContain('[configured] budget: Post-call estimate cutoff $0.000000');
    expect(preIo.stdout()).toContain('not a provider hard cap');

    let workerCalls = 0;
    const runWorker: typeof runTirionWorker = async () => {
      workerCalls += 1;
      throw new Error('Should not invoke worker under zero budget');
    };

    const strykerBaseline: StrykerExec = async (_cmd, args, opts) => {
      const mutateIdx = args.indexOf('--mutate');
      const mutateEq = args.find(a => a.startsWith('--mutate='));
      const mutate = mutateIdx >= 0 ? (args[mutateIdx + 1] ?? '') : (mutateEq ? mutateEq.slice('--mutate='.length) : '');
      const filePart = mutate.split(':')[0] || 'src/alpha.ts';
      const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
      await writeFile(reportPath, JSON.stringify({
        schemaVersion: '1.0',
        files: {
          [filePart]: {
            source: 'export const x = (n: number) => (n > 0 ? n + 1 : 0);\n',
            mutants: [{ id: 'm1', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Survived', location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } } }],
          },
        },
      }), 'utf8');
      const future = new Date(Date.now() + 1000);
      await utimes(reportPath, future, future);
      return { stdout: '', stderr: '', code: 0 };
    };

    const shiftIo = makeMemoryIO();
    const store = new CheckpointStore(statePath);
    const logger = new Logger({ path: logPath });
    const shiftCode = await runCli(
      ['--shift', '--repo', repoDir, '--budget-usd', '0', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      shiftIo.io,
      {
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        store,
        logger,
        pnpmBin: fakePnpm,
        tirionBin: fakeTirion,
        strykerExec: strykerBaseline,
        runWorker,
      },
    );
    expect(shiftCode).toBe(1);
    expect(workerCalls).toBe(0);
    expect(shiftIo.stderr()).toContain('Budget stop: Budget exhausted before paid generation');

    const cp = await store.load();
    expect(cp?.shards['src/alpha.ts']?.state).toBe('TRIAGED');
    expect(cp?.shards['src/beta.ts']?.state).toBe('TRIAGED');
  });

  it('stops before retry on exact budget exhaustion and preserves resumable PATCHING state', async () => {
    let workerCalls = 0;
    const runWorker: typeof runTirionWorker = async (opts) => {
      workerCalls += 1;
      const testRel = opts.worktree.shardId.includes('alpha') ? 'tests/alpha.test.ts' : 'tests/beta.test.ts';
      const p = join(opts.worktree.worktreePath, testRel);
      await writeFile(p, (await readFile(p, 'utf8')) + 'it("k", () => { expect(Number("1")).toBe(1); });\n', 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: 'sim_sess_retry_budget',
        outcomeStatus: 'completed',
        finalText: 'ok',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 50, outputTokens: 10, reasoningOutputTokens: 0, estimatedUsdMicros: 600 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    const strykerAlwaysSurvive: StrykerExec = async (_cmd, args, opts) => {
      const mutateIdx = args.indexOf('--mutate');
      const mutateEq = args.find(a => a.startsWith('--mutate='));
      const mutate = mutateIdx >= 0 ? (args[mutateIdx + 1] ?? '') : (mutateEq ? mutateEq.slice('--mutate='.length) : '');
      const filePart = mutate.split(':')[0] || 'src/alpha.ts';
      const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
      await writeFile(reportPath, JSON.stringify({
        schemaVersion: '1.0',
        files: {
          [filePart]: {
            source: 'export const alpha = (x: number) => (x > 0 ? x + 1 : 0);\n',
            mutants: [{ id: 'm1', mutatorName: 'ArithmeticOperator', replacement: 'x - 1', status: 'Survived', location: { start: { line: 1, column: 47 }, end: { line: 1, column: 52 } } }],
          },
        },
      }), 'utf8');
      const future = new Date(Date.now() + 1000);
      await utimes(reportPath, future, future);
      return { stdout: '', stderr: '', code: 0 };
    };

    const store = new CheckpointStore(statePath);
    const logger = new Logger({ path: logPath });
    const io = makeMemoryIO();
    const code = await runCli(
      ['--shift', '--repo', repoDir, '--mutate', 'src/alpha.ts', '--budget-usd', '0.000600', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      io.io,
      {
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        store,
        logger,
        pnpmBin: fakePnpm,
        tirionBin: fakeTirion,
        strykerExec: strykerAlwaysSurvive,
        gatekeeperStrykerExec: strykerAlwaysSurvive,
        runWorker,
        runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      },
    );

    expect(io.stderr()).toContain('Budget stop: Budget exhausted');
    expect(code).toBe(1);
    expect(workerCalls).toBe(1);
    const cp = await store.load();
    expect(cp?.shards['src/alpha.ts']?.state).toBe('PATCHING');
    expect(cp?.shards['src/alpha.ts']?.attempts).toBe(1);
  });

  it('enforces multi-file budget stop without extra generation and resumes cleanly on restart with higher budget', async () => {
    let workerCalls = 0;
    const runWorker: typeof runTirionWorker = async (opts) => {
      workerCalls += 1;
      const testRel = opts.worktree.shardId.includes('alpha') ? 'tests/alpha.test.ts' : 'tests/beta.test.ts';
      const p = join(opts.worktree.worktreePath, testRel);
      await writeFile(p, (await readFile(p, 'utf8')) + 'it("k", () => { expect(Number("1")).toBe(1); });\n', 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: `sim_sess_${workerCalls}`,
        outcomeStatus: 'completed',
        finalText: 'ok',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 40, outputTokens: 10, reasoningOutputTokens: 0, estimatedUsdMicros: 500 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    const makeStryker = (killedOnScoped: boolean): StrykerExec => async (_cmd, args, opts) => {
      const mutateIdx = args.indexOf('--mutate');
      const mutateEq = args.find(a => a.startsWith('--mutate='));
      const mutate = mutateIdx >= 0 ? (args[mutateIdx + 1] ?? '') : (mutateEq ? mutateEq.slice('--mutate='.length) : '');
      const [filePart] = mutate.split(':');
      const resolvedFile = filePart || 'src/alpha.ts';
      const isAlpha = resolvedFile.includes('alpha');
      const isScoped = mutate.includes(':');
      const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
      await writeFile(reportPath, JSON.stringify({
        schemaVersion: '1.0',
        files: {
          [resolvedFile]: {
            source: isAlpha
              ? 'export const alpha = (x: number) => (x > 0 ? x + 1 : 0);\n'
              : 'export const beta = (x: number) => (x > 0 ? x + 2 : 0);\n',
            mutants: [{
              id: 'm1',
              mutatorName: 'ArithmeticOperator',
              replacement: isAlpha ? 'x - 1' : 'x - 2',
              status: isScoped && killedOnScoped ? 'Killed' : 'Survived',
              location: { start: { line: 1, column: isAlpha ? 47 : 46 }, end: { line: 1, column: isAlpha ? 52 : 51 } },
            }],
          },
        },
      }), 'utf8');
      const future = new Date(Date.now() + 1000);
      await utimes(reportPath, future, future);
      return { stdout: '', stderr: '', code: 0 };
    };

    const store = new CheckpointStore(statePath);
    const logger = new Logger({ path: logPath });
    const baseDeps = {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      store,
      logger,
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      strykerExec: makeStryker(false),
      gatekeeperStrykerExec: makeStryker(true),
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    };

    // Run 1: budget $0.000500 allows alpha (500 micros), stops before beta
    const run1 = makeMemoryIO();
    const code1 = await runCli(
      ['--shift', '--repo', repoDir, '--budget-usd', '0.000500', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      run1.io,
      baseDeps,
    );
    expect(code1).toBe(1);
    expect(workerCalls).toBe(1);
    const cp1 = await store.load();
    expect(cp1?.shards['src/alpha.ts']?.state).toBe('VERIFIED');
    expect(cp1?.shards['src/beta.ts']?.state).toBe('TRIAGED');

    // Run 2: restart with same budget $0.000500 -> 0 extra worker calls
    const run2 = makeMemoryIO();
    const code2 = await runCli(
      ['--shift', '--repo', repoDir, '--budget-usd', '0.000500', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      run2.io,
      baseDeps,
    );
    expect(code2).toBe(1);
    expect(workerCalls).toBe(1);

    // Run 3: restart with higher budget $0.001000 -> skips alpha, completes beta
    const run3 = makeMemoryIO();
    const code3 = await runCli(
      ['--shift', '--repo', repoDir, '--budget-usd', '0.001000', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      run3.io,
      baseDeps,
    );
    expect(code3).toBe(0);
    expect(workerCalls).toBe(2);
    const cp3 = await store.load();
    expect(cp3?.shards['src/alpha.ts']?.state).toBe('VERIFIED');
    expect(cp3?.shards['src/beta.ts']?.state).toBe('VERIFIED');
  });

  it('flags missing reserved cluster attempts, legacy shard gaps, conflicting duplicates, and unsafe integer sums while aligning report cost completeness', () => {
    // 1. Exact probe: shard.attempts=2, cluster.attempts=2, attemptRecords only attempt 1 measured 10 micros, budget 100
    const probeCheckpoint: Checkpoint = {
      version: 1,
      repoPath: '/tmp/repo',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:05:00.000Z',
      shards: {
        'src/probe.ts': {
          id: 'src/probe.ts',
          state: 'PATCHING',
          clusters: [],
          attempts: 2,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:05:00.000Z',
          surgeonState: {
            clusters: {
              k1: {
                clusterKey: 'k1',
                attempts: 2,
                attemptRecords: [
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 10 } },
                ],
              },
            },
          },
        },
      },
    };
    const probeDecision = evaluateBudget(probeCheckpoint, 100);
    expect(probeDecision.allowed).toBe(false);
    expect(probeDecision.accounting.measuredAttempts).toBe(1);
    expect(probeDecision.accounting.unresolvedAttempts).toBe(1);
    expect(probeDecision.accounting.spentUsdMicros).toBe(10);

    const probeReport = buildMorningReportData({ checkpoint: probeCheckpoint });
    expect(probeReport.kpis.cost).toMatchObject({
      measuredAttempts: 1,
      unknownAttempts: 1,
      totalUsdMicros: 10,
      status: 'partial',
    });

    // 2. Conflicting duplicate usage is never silently accepted
    const conflictCheckpoint: Checkpoint = {
      ...probeCheckpoint,
      shards: {
        'src/conflict.ts': {
          id: 'src/conflict.ts',
          state: 'PATCHING',
          clusters: [],
          attempts: 1,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:05:00.000Z',
          surgeonState: {
            clusters: {
              k1: {
                clusterKey: 'k1',
                attempts: 1,
                attemptRecords: [
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 10 } },
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 25 } },
                ],
              },
            },
          },
        },
      },
    };
    const conflictDecision = evaluateBudget(conflictCheckpoint, 1000);
    expect(conflictDecision.allowed).toBe(false);
    expect(conflictDecision.accounting.unresolvedAttempts).toBe(1);
    expect(conflictDecision.accounting.spentUsdMicros).toBe(0);
    const conflictReport = buildMorningReportData({ checkpoint: conflictCheckpoint });
    expect(conflictReport.kpis.cost.status).toBe('unknown');
    expect(conflictReport.kpis.cost.unknownAttempts).toBe(1);

    // 3. Partial/legacy shard without cluster history
    const legacyCheckpoint: Checkpoint = {
      ...probeCheckpoint,
      shards: {
        'src/legacy.ts': {
          id: 'src/legacy.ts',
          state: 'PATCHING',
          clusters: [],
          attempts: 2,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:05:00.000Z',
          surgeonState: {
            attempt: 1,
            usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 50 },
          },
        },
      },
    };
    const legacyDecision = evaluateBudget(legacyCheckpoint, 1000);
    expect(legacyDecision.allowed).toBe(false);
    expect(legacyDecision.accounting.measuredAttempts).toBe(1);
    expect(legacyDecision.accounting.unresolvedAttempts).toBe(1);
    expect(legacyDecision.accounting.spentUsdMicros).toBe(50);

    // 4. Complete multi-cluster records remain unaffected
    const multiClusterCheckpoint: Checkpoint = {
      ...probeCheckpoint,
      shards: {
        'src/multi.ts': {
          id: 'src/multi.ts',
          state: 'VERIFIED',
          clusters: [],
          attempts: 3,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:05:00.000Z',
          surgeonState: {
            clusters: {
              c1: {
                clusterKey: 'c1',
                attempts: 2,
                attemptRecords: [
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 20 } },
                  { attempt: 2, usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 30 } },
                ],
              },
              c2: {
                clusterKey: 'c2',
                attempts: 1,
                attemptRecords: [
                  { attempt: 1, usage: { status: 'measured', inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0, estimatedUsdMicros: 40 } },
                ],
              },
            },
          },
        },
      },
    };
    const multiDecision = evaluateBudget(multiClusterCheckpoint, 100);
    expect(multiDecision.allowed).toBe(true);
    expect(multiDecision.accounting.measuredAttempts).toBe(3);
    expect(multiDecision.accounting.unresolvedAttempts).toBe(0);
    expect(multiDecision.accounting.spentUsdMicros).toBe(90);

    // 5. Rejects unsafe integer sums
    const overflowCheckpoint: Checkpoint = {
      ...probeCheckpoint,
      shards: {
        'src/overflow.ts': {
          id: 'src/overflow.ts',
          state: 'VERIFIED',
          clusters: [],
          attempts: 2,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:05:00.000Z',
          surgeonState: {
            clusters: {
              c1: {
                clusterKey: 'c1',
                attempts: 2,
                attemptRecords: [
                  { attempt: 1, usage: { status: 'measured', inputTokens: 1, outputTokens: 1, reasoningOutputTokens: 0, estimatedUsdMicros: Number.MAX_SAFE_INTEGER } },
                  { attempt: 2, usage: { status: 'measured', inputTokens: 1, outputTokens: 1, reasoningOutputTokens: 0, estimatedUsdMicros: 1 } },
                ],
              },
            },
          },
        },
      },
    };
    expect(() => computeCheckpointSpend(overflowCheckpoint)).toThrow('Unsafe integer overflow');
  });

  it('blocks generation on fresh restart when interrupted PATCHING attempt lacks recorded usage', async () => {
    const store = new CheckpointStore(statePath);
    const logger = new Logger({ path: logPath });
    await store.loadOrInit(['src/alpha.ts'], { repoPath: repoDir });
    const s1 = await store.transition('src/alpha.ts', 'SCANNED', { clusters: [] });
    const cluster = {
      filePath: 'src/alpha.ts',
      startLine: 1,
      endLine: 1,
      mutants: [{
        id: 'm1',
        filePath: 'src/alpha.ts',
        mutatorName: 'ArithmeticOperator',
        original: 'x + 1',
        replacement: 'x - 1',
        status: 'Survived' as const,
        statusReason: undefined,
        location: { start: { line: 1, column: 47 }, end: { line: 1, column: 52 } },
      }],
    };
    const clusterKey = computeClusterKey(cluster);
    const s2 = await store.transition('src/alpha.ts', 'TRIAGED', {
      triageHandoff: {
        testPath: 'tests/alpha.test.ts',
        actionableCount: 1,
        heuristicHints: [],
        rankedClusters: [{ cluster, priority: 1 }],
      },
    }, { revision: s1.revision });
    await store.transition('src/alpha.ts', 'PATCHING', {
      attempts: 1,
      surgeonState: {
        phase: 'generating',
        clusterKey,
        clusters: {
          [clusterKey]: {
            clusterKey,
            attempts: 1,
            sessionId: 'sim_interrupted_1',
            testPath: 'tests/alpha.test.ts',
            verified: false,
            attemptRecords: [{ attempt: 1 }], // Interrupted before usage was recorded
          },
        },
      },
    }, { revision: s2.revision });

    let workerCalls = 0;
    const io = makeMemoryIO();
    const code = await runCli(
      ['--shift', '--repo', repoDir, '--mutate', 'src/alpha.ts', '--budget-usd', '1.00', '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
      io.io,
      {
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        store,
        logger,
        pnpmBin: fakePnpm,
        tirionBin: fakeTirion,
        runWorker: async () => {
          workerCalls += 1;
          throw new Error('Must not call worker when interrupted attempt has unresolved usage');
        },
      },
    );

    expect(code).toBe(1);
    expect(workerCalls).toBe(0);
    expect(io.stderr()).toContain('unresolved/unknown spend');
  });
});
