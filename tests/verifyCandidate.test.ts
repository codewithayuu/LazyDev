import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { partitionAndPersistHoldout } from '../src/challenger/holdoutSplit.js';
import { createShardWorktree } from '../src/git/worktree.js';
import type { MutantCluster, StrykerExec } from '../src/stryker/types.js';
import {
  verifyCandidate,
  type SonarCandidateEvidence,
  type VerifyCandidateInput,
} from '../src/verification/verifyCandidate.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function initDisposableRepo(tempDirs: string[]): Promise<{
  dir: string;
  repoDir: string;
  runsRoot: string;
  sourceText: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'm5-verify-unit-'));
  tempDirs.push(dir);
  const repoDir = join(dir, 'repo');
  const runsRoot = join(dir, 'runs');

  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'M5 Test']);
  await git(repoDir, ['config', 'user.email', 'm5@test.local']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n.nightshift-worktrees/\n', 'utf8');
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'm5-fixture', private: true }), 'utf8');
  await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const buggySource = 'export function add(a: number, b: number): number { return a - b; }\n';
  await writeFile(join(repoDir, 'src', 'calc.ts'), buggySource, 'utf8');
  await writeFile(
    join(repoDir, 'tests', 'calc.test.ts'),
    'import { expect, it } from "vitest";\nimport { add } from "../src/calc.js";\nit("base", () => expect(add(2, 0)).toBe(2));\n',
    'utf8',
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: init buggy']);

  const fixedSource = 'export function add(a: number, b: number): number { return a + b; }\n';
  await writeFile(join(repoDir, 'src', 'calc.ts'), fixedSource, 'utf8');
  await git(repoDir, ['add', 'src/calc.ts']);
  await git(repoDir, ['commit', '-m', 'fix: add should sum a and b']);

  return { dir, repoDir, runsRoot, sourceText: fixedSource };
}

function makeCluster(): MutantCluster {
  return {
    filePath: 'src/calc.ts',
    startLine: 1,
    endLine: 1,
    mutants: [
      {
        id: 'm-dev-1',
        filePath: 'src/calc.ts',
        mutatorName: 'ArithmeticOperator',
        replacement: '-',
        original: '+',
        status: 'Survived',
        statusReason: undefined,
        location: { start: { line: 1, column: 61 }, end: { line: 1, column: 62 } },
      },
    ],
  };
}

function makeStrykerExec(sourceText: string, statusById: Record<string, 'Killed' | 'Survived'>): StrykerExec {
  return async (_cmd, _args, opts) => {
    const reportPath = join(opts.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(opts.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(
      reportPath,
      JSON.stringify({
        schemaVersion: '1',
        thresholds: { high: 80, low: 60, break: null },
        testFiles: {
          'tests/calc.test.ts': {
            tests: [{ id: 't-1', name: 'adds positive numbers' }],
          },
        },
        files: {
          'src/calc.ts': {
            language: 'typescript',
            source: sourceText,
            mutants: [
              {
                id: 'm-dev-1',
                mutatorName: 'ArithmeticOperator',
                replacement: '-',
                status: statusById['m-dev-1'] ?? 'Killed',
                killedBy: statusById['m-dev-1'] === 'Survived' ? [] : ['t-1'],
                testsCompleted: 2,
                location: { start: { line: 1, column: 61 }, end: { line: 1, column: 62 } },
              },
              {
                id: 'm-sealed-1',
                mutatorName: 'ArithmeticOperator',
                replacement: '*',
                status: statusById['m-sealed-1'] ?? 'Killed',
                location: { start: { line: 1, column: 61 }, end: { line: 1, column: 62 } },
              },
              {
                id: 'm-final-1',
                mutatorName: 'ArithmeticOperator',
                replacement: '/',
                status: statusById['m-final-1'] ?? 'Killed',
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

describe('verifyCandidate (M5)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('verifies clean HEAD, 2x shuffle seed=42, scoped Stryker, Sonar EU, sealed holdout, finalUnseen once, and historical replay', async () => {
    const { repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const cluster = makeCluster();
    const fullCluster: MutantCluster = {
      ...cluster,
      mutants: [
        ...cluster.mutants,
        { ...cluster.mutants[0]!, id: 'm-dev-2', replacement: '0' },
        { ...cluster.mutants[0]!, id: 'm-dev-3', replacement: '1' },
        { ...cluster.mutants[0]!, id: 'm-dev-4', replacement: '2' },
        { ...cluster.mutants[0]!, id: 'm-sealed-1', replacement: '*' },
        { ...cluster.mutants[0]!, id: 'm-final-1', replacement: '/' },
      ],
    };

    const split = await partitionAndPersistHoldout({
      runId: 'm5-unit-1',
      runsRoot,
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      missingTestClusters: [fullCluster],
    });

    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const testPath = join(wt.worktreePath, 'tests', 'calc.test.ts');
    const existing = await readFile(testPath, 'utf8');
    await writeFile(testPath, `${existing}it("adds positive numbers", () => expect(add(2, 3)).toBe(5));\n`, 'utf8');

    const { inspectCandidateSnapshot } = await import('../src/git/worktree.js');
    const snap = await inspectCandidateSnapshot(wt);

    const vitestCalls: string[][] = [];
    const strykerCalls: string[][] = [];

    const baseInput: VerifyCandidateInput = {
      repoPath: repoDir,
      runId: 'm5-unit-1',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster,
      clusterKey: 'ck-1',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      enableHoldoutSplit: true,
      sealedHoldoutRef: split.manifestRef,
      enableHistoricalReplay: true,
      guardTokens: split.guardTokens,
      runVitestFn: async ({ args }) => {
        vitestCalls.push([...args]);
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, totalTests: 2, passedTests: 2 };
      },
      strykerExec: async (cmd, args, opts) => {
        strykerCalls.push([...args]);
        return makeStrykerExec(sourceText, { 'm-dev-1': 'Killed', 'm-sealed-1': 'Killed', 'm-final-1': 'Killed' })(cmd, args, opts);
      },
      runSonarEuFn: async ({ candidateCommitSha, branchName }): Promise<SonarCandidateEvidence> => ({
        projectKey: 'radashi-org_radashi',
        branchName,
        analysisId: 'AY-analysis-123',
        revision: candidateCommitSha,
        qualityGateStatus: 'OK',
        newIssues: 0,
        newHotspots: 0,
        issues: [],
        hotspots: [],
        summary: 'OK',
      }),
      runReplayVitest: async ({ worktreePath }) => {
        const src = await readFile(join(worktreePath, 'src', 'calc.ts'), 'utf8');
        const testContent = await readFile(join(worktreePath, 'tests', 'calc.test.ts'), 'utf8');
        const hasNewTest = testContent.includes('adds positive numbers');
        const failed = hasNewTest && src.includes('return a - b;');
        const assertions = [
          { fullName: 'base', title: 'base', status: 'passed' as const, failureMessages: [] as string[] },
          ...(hasNewTest
            ? [{
                fullName: 'adds positive numbers',
                title: 'adds positive numbers',
                status: (failed ? 'failed' : 'passed') as 'failed' | 'passed',
                failureMessages: failed ? ['AssertionError: expected -1 to be 5'] : [],
              }]
            : []),
        ];
        return {
          exitCode: failed ? 1 : 0,
          stdout: JSON.stringify({
            numTotalTests: assertions.length,
            numFailedTests: failed ? 1 : 0,
            testResults: [{
              name: join(worktreePath, 'tests', 'calc.test.ts'),
              status: failed ? 'failed' : 'passed',
              assertionResults: assertions,
            }],
          }),
          stderr: '',
          timedOut: false,
        };
      },
    };

    const res = await verifyCandidate(baseInput);
    expect(res.passed).toBe(true);
    if (!res.passed) return;

    expect(vitestCalls).toEqual([
      [],
      ['--sequence.shuffle', '--sequence.seed=42'],
      ['--sequence.shuffle', '--sequence.seed=42'],
    ]);
    expect(strykerCalls[0]).toContain('--incremental');
    expect(strykerCalls[0]).toContain('--force');
    expect(strykerCalls[0]).toContain('src/calc.ts:1-1');

    expect(res.evidence.testToMutant[0]?.killedByTests).toContain('adds positive numbers');
    expect(res.evidence.afterTouchedFileScore.mutationScore).toBe(100);
    expect(res.evidence.sonar.analysisId).toBe('AY-analysis-123');
    expect(res.evidence.historicalBugsCaught).toBe(1);
    expect(res.evidence.testToCommit[0]?.testNames).toContain('adds positive numbers');
    expect(res.evidence.finalUnseenEvaluated).toBe(true);
    expect(res.evidence.executionBoundary).toBe('simulated');
    expect(res.candidateCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(res.candidateCommitSha).not.toBe(snap.diffHash);
    expect(res.evidence.candidateCommitSha).toBe(res.candidateCommitSha);
    expect(res.evidence.sonar.revision).toBe(res.candidateCommitSha);
    expect(await git(repoDir, ['rev-parse', 'nightshift/mutants-killed'])).toBe(wt.baseSha);

    // Second call with expectedEvidenceSha256 must not re-evaluate finalUnseen
    const strykerCallsBeforeSecond = strykerCalls.length;
    const res2 = await verifyCandidate({
      ...baseInput,
      expectedEvidenceSha256: res.evidenceRef.sha256,
      expectedEvidenceBytes: res.evidenceRef.bytes,
    });
    expect(res2.passed).toBe(true);
    expect(strykerCalls.length - strykerCallsBeforeSecond).toBeLessThan(strykerCallsBeforeSecond);
  });

  it('rejects flakes on repeated --sequence.shuffle --sequence.seed=42 runs and recommends vi.useFakeTimers', async () => {
    const { repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const testPath = join(wt.worktreePath, 'tests', 'calc.test.ts');
    await writeFile(testPath, `${await readFile(testPath, 'utf8')}it("flaky", () => expect(1).toBe(1));\n`, 'utf8');
    const { inspectCandidateSnapshot } = await import('../src/git/worktree.js');
    const snap = await inspectCandidateSnapshot(wt);

    let callIdx = 0;
    const res = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-flake',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-flake',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runVitestFn: async () => {
        callIdx += 1;
        if (callIdx === 3) {
          return { exitCode: 1, stdout: '', stderr: 'Timer flake on shuffle #2', timedOut: false };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
      runSonarEuFn: async ({ candidateCommitSha }) => ({
        projectKey: 'p',
        branchName: wt.branchName,
        analysisId: 'a1',
        revision: candidateCommitSha,
        qualityGateStatus: 'OK',
        newIssues: 0,
        newHotspots: 0,
        issues: [],
        hotspots: [],
        summary: 'OK',
      }),
    });

    expect(res.passed).toBe(false);
    if (res.passed) return;
    expect(res.code).toBe('FLAKE_DETECTED');
    expect(res.retryable).toBe(true);
    expect(res.structuredFeedback).toContain('vi.useFakeTimers()');
  });

  it('fails closed when qualityMode is external (no external adapter bypass)', async () => {
    const { repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const testPath = join(wt.worktreePath, 'tests', 'calc.test.ts');
    await writeFile(testPath, `${await readFile(testPath, 'utf8')}it("t", () => expect(add(1, 2)).toBe(3));\n`, 'utf8');
    const { inspectCandidateSnapshot } = await import('../src/git/worktree.js');
    const snap = await inspectCandidateSnapshot(wt);

    const res = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-ext-reject',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-ext',
      diffHash: snap.diffHash,
      qualityMode: 'external',
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });

    expect(res.passed).toBe(false);
    if (res.passed) return;
    expect(res.code).toBe('SONAR_UNAVAILABLE');
    expect(res.retryable).toBe(false);
  });

  it('runs real SonarScanner + EU Web API flow and returns structured Sonar feedback on issues/hotspots', async () => {
    const { dir, repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const testPath = join(wt.worktreePath, 'tests', 'calc.test.ts');
    await writeFile(testPath, `${await readFile(testPath, 'utf8')}it("t", () => expect(add(1, 2)).toBe(3));\n`, 'utf8');
    const { inspectCandidateSnapshot } = await import('../src/git/worktree.js');
    const snap = await inspectCandidateSnapshot(wt);

    const revCapturePath = join(dir, 'captured-revision.txt');
    const fakeScanner = join(dir, 'fake-sonar-scanner.sh');
    await writeFile(
      fakeScanner,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  case "$arg" in',
        '    -Dsonar.scanner.metadataFilePath=*) META="${arg#-Dsonar.scanner.metadataFilePath=}" ;;',
        '    -Dsonar.scm.revision=*) REV="${arg#-Dsonar.scm.revision=}" ;;',
        '  esac',
        'done',
        `printf '%s' "$REV" > "${revCapturePath}"`,
        'cat <<EOF > "$META"',
        'projectKey=target-proj',
        'serverUrl=https://sonarcloud.io',
        'ceTaskId=CE-999',
        'ceTaskUrl=https://sonarcloud.io/api/ce/task?id=CE-999',
        'EOF',
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/ce/task')) {
        return new Response(JSON.stringify({
          task: { id: 'CE-999', status: 'SUCCESS', analysisId: 'AY-LIVE-1', componentKey: 'target-proj', branch: wt.branchName },
        }), { status: 200 });
      }
      if (url.includes('/api/project_analyses/search')) {
        const capturedRev = (await readFile(revCapturePath, 'utf8')).trim();
        return new Response(JSON.stringify({
          analyses: [{ key: 'AY-LIVE-1', revision: capturedRev }],
        }), { status: 200 });
      }
      if (url.includes('/api/qualitygates/project_status')) {
        return new Response(JSON.stringify({ projectStatus: { status: 'ERROR' } }), { status: 200 });
      }
      if (url.includes('/api/issues/search')) {
        return new Response(JSON.stringify({
          total: 1,
          issues: [{ rule: 'typescript:S1854', severity: 'MAJOR', component: 'tests/calc.test.ts', line: 4, message: 'Remove useless assignment' }],
        }), { status: 200 });
      }
      if (url.includes('/api/hotspots/search')) {
        return new Response(JSON.stringify({
          paging: { total: 1 },
          hotspots: [{ ruleKey: 'typescript:S2245', vulnerabilityProbability: 'MEDIUM', component: 'tests/calc.test.ts', line: 5, message: 'Use safe RNG' }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const res = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-sonar-eu-api',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-sonar',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      sonarConfig: {
        targetProjectKey: 'target-proj',
        organization: 'target-org',
        branchName: wt.branchName,
        referenceBranch: 'main',
        scannerCommand: fakeScanner,
      },
      env: { ...process.env, SONAR_TOKEN: 'squ_test_token_123456' },
      fetchFn: fakeFetch,
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });

    expect(res.passed).toBe(false);
    if (res.passed) return;
    expect(res.code).toBe('SONAR_QUALITY_FAILED');
    expect(res.retryable).toBe(true);
    expect(res.structuredFeedback).toContain('typescript:S1854');
    expect(res.structuredFeedback).toContain('typescript:S2245');
    expect(res.structuredFeedback).not.toContain('squ_test_token_123456');

    const capturedRev = (await readFile(revCapturePath, 'utf8')).trim();
    expect(capturedRev).toMatch(/^[0-9a-f]{40}$/);
    expect(capturedRev).not.toBe(snap.diffHash);
    expect(await git(repoDir, ['rev-list', '--parents', '-n', '1', capturedRev])).toBe(`${capturedRev} ${wt.baseSha}`);
    expect(await git(repoDir, ['rev-parse', 'nightshift/mutants-killed'])).toBe(wt.baseSha);
  });

  it('rejects Sonar revision equal to diffHash instead of commit SHA and rejects post-scan worktree tampering', async () => {
    const { repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const testPath = join(wt.worktreePath, 'tests', 'calc.test.ts');
    await writeFile(testPath, `${await readFile(testPath, 'utf8')}it("t", () => expect(add(1, 2)).toBe(3));\n`, 'utf8');
    const { inspectCandidateSnapshot } = await import('../src/git/worktree.js');
    const snap = await inspectCandidateSnapshot(wt);

    const diffHashInsteadOfCommit = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-diffhash-rev',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-diffhash-rev',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runSonarEuFn: async ({ diffHash }) => ({
        projectKey: 'p',
        branchName: wt.branchName,
        analysisId: 'AY-DIFFHASH',
        revision: diffHash,
        qualityGateStatus: 'OK',
        newIssues: 0,
        newHotspots: 0,
        issues: [],
        hotspots: [],
        summary: 'OK',
      }),
    });
    expect(diffHashInsteadOfCommit.passed).toBe(false);
    if (!diffHashInsteadOfCommit.passed) {
      expect(diffHashInsteadOfCommit.code).toBe('SONAR_QUALITY_FAILED');
    }

    const tamperedAfterScan = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-tamper-after-scan',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-tamper',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runSonarEuFn: async ({ candidateCommitSha }) => {
        await writeFile(testPath, `${await readFile(testPath, 'utf8')}// mutated after scan\n`, 'utf8');
        return {
          projectKey: 'p',
          branchName: wt.branchName,
          analysisId: 'AY-TAMPER',
          revision: candidateCommitSha,
          qualityGateStatus: 'OK',
          newIssues: 0,
          newHotspots: 0,
          issues: [],
          hotspots: [],
          summary: 'OK',
        };
      },
    });
    expect(tamperedAfterScan.passed).toBe(false);
    if (!tamperedAfterScan.passed) {
      expect(tamperedAfterScan.code).toBe('INVALID_CANDIDATE');
    }
    expect(await git(repoDir, ['rev-parse', 'nightshift/mutants-killed'])).toBe(wt.baseSha);
  });

  it('rejects non-feature branch and non-test file repairs', async () => {
    const { repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const res = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-invalid',
      runsRoot,
      worktree: { ...wt, branchName: 'main' },
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-invalid',
      diffHash: 'abc',
      qualityMode: 'sonar-eu',
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });
    expect(res.passed).toBe(false);
    if (!res.passed) expect(res.code).toBe('INVALID_CANDIDATE');

    const nonTestRes = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-invalid-path',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'src/calc.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-invalid-2',
      diffHash: 'abc',
      qualityMode: 'sonar-eu',
    });
    expect(nonTestRes.passed).toBe(false);
    if (!nonTestRes.passed) expect(nonTestRes.code).toBe('INVALID_CANDIDATE');
  });

  it('rejects clean HEAD failure, survived mutant, Sonar timeout, and mismatched Sonar revision', async () => {
    const { repoDir, runsRoot, sourceText } = await initDisposableRepo(tempDirs);
    const wt = await createShardWorktree(repoDir, 'src/calc.ts');
    const testPath = join(wt.worktreePath, 'tests', 'calc.test.ts');
    await writeFile(testPath, `${await readFile(testPath, 'utf8')}it("t", () => expect(add(1, 2)).toBe(3));\n`, 'utf8');
    const { inspectCandidateSnapshot } = await import('../src/git/worktree.js');
    const snap = await inspectCandidateSnapshot(wt);

    const cleanFail = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-clean-fail',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-clean-fail',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      runVitestFn: async () => ({ exitCode: 1, stdout: '', stderr: 'Assertion failed', timedOut: false }),
    });
    expect(cleanFail.passed).toBe(false);
    if (!cleanFail.passed) expect(cleanFail.code).toBe('CLEAN_HEAD_FAILED');

    const survivedRes = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-survived',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-survived',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Survived' }),
    });
    expect(survivedRes.passed).toBe(false);
    if (!survivedRes.passed) expect(survivedRes.code).toBe('MUTANT_SURVIVED');

    const timeoutRes = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-sonar-timeout',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-timeout',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runSonarEuFn: async () => {
        throw new Error('SonarScanner timed out after 120000ms');
      },
    });
    expect(timeoutRes.passed).toBe(false);
    if (!timeoutRes.passed) {
      expect(timeoutRes.code).toBe('SONAR_TIMEOUT');
      expect(timeoutRes.retryable).toBe(true);
    }

    const staleSonarRes = await verifyCandidate({
      repoPath: repoDir,
      runId: 'm5-sonar-stale',
      runsRoot,
      worktree: wt,
      expectedTestPath: 'tests/calc.test.ts',
      cluster: makeCluster(),
      clusterKey: 'ck-stale',
      diffHash: snap.diffHash,
      qualityMode: 'sonar-eu',
      runVitestFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeStrykerExec(sourceText, { 'm-dev-1': 'Killed' }),
      runSonarEuFn: async () => ({
        projectKey: 'p',
        branchName: wt.branchName,
        analysisId: 'AY-STALE',
        revision: 'different-diff-hash',
        qualityGateStatus: 'OK',
        newIssues: 0,
        newHotspots: 0,
        issues: [],
        hotspots: [],
        summary: 'OK',
      }),
    });
    expect(staleSonarRes.passed).toBe(false);
    if (!staleSonarRes.passed) expect(staleSonarRes.code).toBe('SONAR_QUALITY_FAILED');
  });
});
