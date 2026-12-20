import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runLazydev } from '../scripts/lazydev.js';
import type { SpecQuestion } from '../src/discovery/contractGuard.js';
import {
  analyzeBarrelReachability,
  classifySurvivingMutants,
  getLineCommitAgeBadge,
  loadClassifiedEvidence,
  persistClassifiedEvidence,
} from '../src/discovery/mutantClassifier.js';
import { computePatchFingerprint } from '../src/risk/memory.js';
import { MAX_CHECKPOINT_BYTES } from '../src/state/checkpoint.js';
import type { MutantCluster, StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'm2-classifier-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'M2 Tester'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'm2@example.com'], { cwd: dir });
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'chore: init fixture'], { cwd: dir });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('mutantClassifier barrel reachability, git blame badge, and classification', () => {
  it('computes transitive reachability from src/mod.ts and avoids false positives on incomplete graphs', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'src', 'sub'), { recursive: true });
    await writeFile(join(dir, 'src', 'mod.ts'), `export * from './sub/used.js';\n`, 'utf8');
    await writeFile(join(dir, 'src', 'sub', 'used.ts'), `export const used = (x: number) => x + 1;\n`, 'utf8');
    await writeFile(join(dir, 'src', 'sub', 'unused.ts'), `export const unused = (x: number) => x - 1;\n`, 'utf8');

    const complete = await analyzeBarrelReachability(dir);
    expect(complete.entryExists).toBe(true);
    expect(complete.graphComplete).toBe(true);
    expect(complete.reachableFiles.has('src/mod.ts')).toBe(true);
    expect(complete.reachableFiles.has('src/sub/used.ts')).toBe(true);
    expect(complete.reachableFiles.has('src/sub/unused.ts')).toBe(false);

    // Missing src/mod.ts -> incomplete, no false positives
    const missingDir = await makeTempDir();
    await mkdir(join(missingDir, 'src'), { recursive: true });
    await writeFile(join(missingDir, 'src', 'a.ts'), `export const a = 1;\n`, 'utf8');
    const noEntry = await analyzeBarrelReachability(missingDir);
    expect(noEntry.entryExists).toBe(false);
    expect(noEntry.graphComplete).toBe(false);

    // Dynamic import -> incomplete graph
    await writeFile(join(dir, 'src', 'sub', 'used.ts'), `export const load = (p: string) => import(p);\n`, 'utf8');
    const incomplete = await analyzeBarrelReachability(dir);
    expect(incomplete.entryExists).toBe(true);
    expect(incomplete.graphComplete).toBe(false);
    expect(incomplete.incompleteReasons.some(r => r.includes('Dynamic import'))).toBe(true);
  });

  it('extracts 30-line git blame --line-porcelain commit age badge and classifies all 4 categories after tombstones', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'mod.ts'), `export * from './live.js';\n`, 'utf8');
    await writeFile(
      join(dir, 'src', 'live.ts'),
      [
        `export function greet(mode = 'fast'): string {`,
        `  if (mode === 'other') return 'hi';`,
        `  return 'hello';`,
        `}`,
        `export function requireText(s: string): string {`,
        `  if (s.length === 0) throw new Error('empty');`,
        `  return s;`,
        `}`,
        `export function double(n: number): number {`,
        `  return n * 2;`,
        `}`,
      ].join('\n') + '\n',
      'utf8',
    );
    await writeFile(join(dir, 'src', 'dead.ts'), `export function dead(x: number): number {\n  return x + 10;\n}\n`, 'utf8');
    await initGitRepo(dir);

    const badge = await getLineCommitAgeBadge(dir, 'src/dead.ts', 2, 3);
    expect(badge).toBeDefined();
    expect(badge!.commitSha).toMatch(/^[0-9a-f]{7}$/);
    expect(badge!.badge).toMatch(/^\d+d old \([0-9a-f]{7}\)$/);

    const reachability = await analyzeBarrelReachability(dir);
    const liveSource = await readFile(join(dir, 'src', 'live.ts'), 'utf8');
    const specQuestions: SpecQuestion[] = [{
      id: 'sq_1234567890ab',
      file: 'src/live.ts',
      exportName: 'requireText',
      line: 5,
      endLine: 8,
      question: 'How should requireText("") behave?',
      seed: 42,
      replayPath: '0',
      counterexample: [''],
      error: 'empty',
      numRuns: 100,
      numShrinks: 1,
    }];

    const tombstonedFp = computePatchFingerprint({
      mutatorName: 'ArithmeticOperator',
      file: 'src/live.ts',
      line: 10,
      col: 10,
      replacement: 'n / 2',
    });

    const liveClusters: MutantCluster[] = [{
      filePath: 'src/live.ts',
      startLine: 1,
      endLine: 11,
      mutants: [
        {
          id: 'm-eq',
          filePath: 'src/live.ts',
          mutatorName: 'StringLiteral',
          replacement: `""`,
          original: `'fast'`,
          status: 'Survived',
          statusReason: undefined,
          location: { start: { line: 1, column: 30 }, end: { line: 1, column: 36 } },
        },
        {
          id: 'm-sq',
          filePath: 'src/live.ts',
          mutatorName: 'ConditionalExpression',
          replacement: 'false',
          original: 's.length === 0',
          status: 'Survived',
          statusReason: undefined,
          location: { start: { line: 6, column: 7 }, end: { line: 6, column: 21 } },
        },
        {
          id: 'm-tomb',
          filePath: 'src/live.ts',
          mutatorName: 'ArithmeticOperator',
          replacement: 'n / 2',
          original: 'n * 2',
          status: 'Survived',
          statusReason: undefined,
          location: { start: { line: 10, column: 10 }, end: { line: 10, column: 15 } },
        },
        {
          id: 'm-miss',
          filePath: 'src/live.ts',
          mutatorName: 'ArithmeticOperator',
          replacement: 'n + 2',
          original: 'n * 2',
          status: 'Survived',
          statusReason: undefined,
          location: { start: { line: 10, column: 10 }, end: { line: 10, column: 15 } },
        },
      ],
    }];

    const liveRes = await classifySurvivingMutants({
      repoPath: dir,
      shardId: 'src/live.ts',
      clusters: liveClusters,
      sourceText: liveSource,
      rejectedFingerprints: [tombstonedFp],
      specQuestions,
      reachability,
    });

    expect(liveRes.tombstonedCount).toBe(1);
    expect(liveRes.counts).toEqual({
      MISSING_TEST: 1,
      EQUIVALENT_CANDIDATE: 1,
      SPEC_QUESTION: 1,
      UNREACHABLE_CANDIDATE: 0,
    });
    expect(liveRes.missingTestClusters).toHaveLength(1);
    expect(liveRes.missingTestClusters[0]!.mutants.map(m => m.id)).toEqual(['m-miss']);

    const deadRes = await classifySurvivingMutants({
      repoPath: dir,
      shardId: 'src/dead.ts',
      clusters: [{
        filePath: 'src/dead.ts',
        startLine: 1,
        endLine: 3,
        mutants: [{
          id: 'm-dead',
          filePath: 'src/dead.ts',
          mutatorName: 'ArithmeticOperator',
          replacement: 'x - 10',
          original: 'x + 10',
          status: 'NoCoverage',
          statusReason: undefined,
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 16 } },
        }],
      }],
      sourceText: await readFile(join(dir, 'src', 'dead.ts'), 'utf8'),
      reachability,
    });

    expect(deadRes.counts.UNREACHABLE_CANDIDATE).toBe(1);
    expect(deadRes.missingTestClusters).toHaveLength(0);
    expect(deadRes.classified[0]!.commitAgeBadge?.badge).toMatch(/^\d+d old \([0-9a-f]{7}\)$/);

    const evidencePath = join(dir, 'runs', 'r1', 'classified-evidence.json');
    await persistClassifiedEvidence(evidencePath, liveRes);
    await persistClassifiedEvidence(evidencePath, deadRes);
    const loaded = await loadClassifiedEvidence(evidencePath);
    expect(Object.keys(loaded!.shards).sort()).toEqual(['src/dead.ts', 'src/live.ts']);
  });
});

describe('lazydev start Milestone 2 crew integration', () => {
  it('routes only MISSING_TEST mutants to Surgeon, persists evidence atomically, keeps checkpoint < 1MiB, and resumes cleanly', async () => {
    const dir = await makeTempDir('m2-lazydev-crew-');
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, 'tests'), { recursive: true });
    await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
    await writeFile(join(dir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(dir, 'node_modules', '.bin', 'stryker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    await writeFile(join(dir, 'src', 'mod.ts'), `export * from './math.js';\n`, 'utf8');
    await writeFile(
      join(dir, 'src', 'math.ts'),
      [
        `export function requirePositive(x: number): number {`,
        `  if (x <= 0) throw new Error('must be positive');`,
        `  return x;`,
        `}`,
        `export function addOne(n: number): number {`,
        `  return n + 1;`,
        `}`,
      ].join('\n') + '\n',
      'utf8',
    );
    await writeFile(join(dir, 'src', 'dead.ts'), `export function dead(n: number): number {\n  return n * 3;\n}\n`, 'utf8');
    await writeFile(join(dir, 'tests', 'mod.test.ts'), `import { expect, it } from 'vitest'; it('mod', () => expect(1).toBe(1));\n`, 'utf8');
    await writeFile(join(dir, 'tests', 'math.test.ts'), `import { expect, it } from 'vitest'; it('math', () => expect(1).toBe(1));\n`, 'utf8');
    await writeFile(join(dir, 'tests', 'dead.test.ts'), `import { expect, it } from 'vitest'; it('dead', () => expect(1).toBe(1));\n`, 'utf8');
    await initGitRepo(dir);

    let gatekeeperPass = false;
    const seenMutantIds: string[][] = [];
    const strykerExec: StrykerExec = async (_cmd, args, options) => {
      const mutateIdx = args.indexOf('--mutate');
      const mutateSpec = mutateIdx >= 0 ? args[mutateIdx + 1]! : '';
      const file = mutateSpec.split(':')[0]!;
      const mutantsByFile: Record<string, Array<{ id: string; mutatorName: string; replacement: string; status: string; line: number }>> = {
        'src/mod.ts': [],
        'src/dead.ts': [
          { id: 'dead-1', mutatorName: 'ArithmeticOperator', replacement: 'n / 3', status: 'Survived', line: 2 },
        ],
        'src/math.ts': gatekeeperPass
          ? [
              { id: 'math-sq', mutatorName: 'ConditionalExpression', replacement: 'false', status: 'Killed', line: 2 },
              { id: 'math-miss', mutatorName: 'ArithmeticOperator', replacement: 'n - 1', status: 'Killed', line: 6 },
            ]
          : [
              { id: 'math-sq', mutatorName: 'ConditionalExpression', replacement: 'false', status: 'Survived', line: 2 },
              { id: 'math-miss', mutatorName: 'ArithmeticOperator', replacement: 'n - 1', status: 'Survived', line: 6 },
            ],
      };
      const entries = (mutantsByFile[file] ?? []).map(m => ({
        id: m.id,
        mutatorName: m.mutatorName,
        replacement: m.replacement,
        status: m.status,
        location: { start: { line: m.line, column: 3 }, end: { line: m.line, column: 10 } },
      }));
      const report = {
        schemaVersion: '1',
        files: {
          [file]: {
            language: 'typescript',
            source: await readFile(join(dir, file), 'utf8'),
            mutants: entries,
          },
        },
      };
      const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
      await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
      await writeFile(reportPath, JSON.stringify(report), 'utf8');
      const future = new Date(Date.now() + 1_000);
      await utimes(reportPath, future, future);
      return { stdout: '', stderr: '', code: 0 };
    };

    const runWorker: typeof runTirionWorker = async (opts) => {
      seenMutantIds.push(opts.context.mutants.map(m => m.id));
      gatekeeperPass = true;
      const testFile = join(opts.worktree.worktreePath, 'tests', 'math.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(
        testFile,
        existing + `it('addOne', () => expect(Number('2') + 1).toBe(3));\n`,
        'utf8',
      );
      return {
        attempt: opts.attempt,
        sessionId: 'sess-m2-1',
        outcomeStatus: 'completed',
        finalText: 'Added addOne test',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, estimatedUsdMicros: 5 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    const runsRoot = join(dir, 'runs');
    let stdout = '';
    let stderr = '';
    const io = {
      stdout: { write: (s: string) => { stdout += s; return true; } },
      stderr: { write: (s: string) => { stderr += s; return true; } },
    };

    const exitCode = await runLazydev(
      [
        'start',
        '--repo', dir,
        '--run-id', 'm2-e2e',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--target-project', 'test-proj',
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

    expect(stderr).toBe('');
    expect(exitCode, `stdout:\n${stdout}`).toBe(0);
    expect(stdout).toContain('LazyDev risk queue ready');

    // Only src/math.ts reached Surgeon, and ONLY with math-miss (never math-sq or dead-1)
    expect(seenMutantIds).toEqual([['math-miss']]);

    const runDir = join(runsRoot, 'm2-e2e');
    const specQuestions = JSON.parse(await readFile(join(runDir, 'spec_questions.json'), 'utf8')) as {
      specQuestions: SpecQuestion[];
    };
    expect(specQuestions.specQuestions.some(q => q.exportName === 'requirePositive')).toBe(true);

    const skipped = JSON.parse(await readFile(join(runDir, 'skipped.json'), 'utf8')) as { skipped: unknown[] };
    expect(Array.isArray(skipped.skipped)).toBe(true);

    const evidence = await loadClassifiedEvidence(join(runDir, 'classified-evidence.json'));
    expect(evidence?.shards['src/math.ts']?.counts.SPEC_QUESTION).toBe(1);
    expect(evidence?.shards['src/math.ts']?.counts.MISSING_TEST).toBe(1);
    expect(evidence?.shards['src/dead.ts']?.counts.UNREACHABLE_CANDIDATE).toBe(1);

    const ckptStat = await stat(join(runDir, 'nightshift-state.json'));
    expect(ckptStat.size).toBeLessThan(MAX_CHECKPOINT_BYTES);

    // Resume run should skip terminal shards cleanly and preserve persisted evidence
    const resumeCode = await runLazydev(
      [
        'start',
        '--repo', dir,
        '--resume', 'm2-e2e',
        '--runs-root', runsRoot,
        '--quality', 'external',
        '--target-project', 'test-proj',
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
    expect(seenMutantIds).toHaveLength(1);
  }, 20_000);
});
