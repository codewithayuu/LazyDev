import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runLazydev } from '../scripts/lazydev.js';
import type { PersistedSurgeonState } from '../src/crew/surgeon.js';
import { MAX_CHECKPOINT_BYTES, type Checkpoint } from '../src/state/checkpoint.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { PersistedVerificationEvidence } from '../src/verification/verifyCandidate.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function initM5CrewRepo(tempDirs: string[]): Promise<{
  dir: string;
  repoDir: string;
  runsRoot: string;
  sourceText: string;
  fakeScanner: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'lazydev-m5-crew-'));
  tempDirs.push(dir);
  const repoDir = join(dir, 'repo');
  const runsRoot = join(dir, 'runs');

  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'LazyDev M5']);
  await git(repoDir, ['config', 'user.email', 'm5@lazydev.local']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n.nightshift-worktrees/\n', 'utf8');
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'm5-crew-fixture', private: true }), 'utf8');
  await writeFile(join(repoDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8');
  await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const fakeScanner = join(dir, 'sonar-scanner.sh');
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
      'cat <<EOF > "$META"',
      'projectKey=m5-target-proj',
      'serverUrl=https://sonarcloud.io',
      'ceTaskId=CE-M5-1',
      'ceTaskUrl=https://sonarcloud.io/api/ce/task?id=CE-M5-1',
      'EOF',
      'exit 0',
    ].join('\n'),
    { mode: 0o755 },
  );

  const buggySource = 'export function sum(a: number, b: number): number { return a - b; }\n';
  await writeFile(join(repoDir, 'src', 'index.ts'), "export * from './calc.js';\n", 'utf8');
  await writeFile(join(repoDir, 'src', 'calc.ts'), buggySource, 'utf8');
  await writeFile(
    join(repoDir, 'tests', 'calc.test.ts'),
    'import { expect, it } from "vitest";\nimport { sum } from "../src/calc.js";\nit("base", () => expect(sum(2, 0)).toBe(2));\n',
    'utf8',
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: init buggy']);

  const fixedSource = 'export function sum(a: number, b: number): number { return a + b; }\n';
  await writeFile(join(repoDir, 'src', 'calc.ts'), fixedSource, 'utf8');
  await git(repoDir, ['add', 'src/calc.ts']);
  await git(repoDir, ['commit', '-m', 'fix: sum should add a and b']);

  return { dir, repoDir, runsRoot, sourceText: fixedSource, fakeScanner };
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
        testFiles: {
          'tests/calc.test.ts': {
            tests: [{ id: 't-sum', name: 'sums positive numbers' }],
          },
        },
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
                killedBy: killedIds.has('m-1') ? ['t-sum'] : [],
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

function makeSonarFetch(opts: {
  getGateStatus: () => 'OK' | 'ERROR';
  getIssues: () => unknown[];
}): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.includes('/api/ce/task')) {
      return new Response(JSON.stringify({
        task: { id: 'CE-M5-1', status: 'SUCCESS', analysisId: 'AY-M5-ANALYSIS', componentKey: 'm5-target-proj', branch: 'nightshift/mutants-killed' },
      }), { status: 200 });
    }
    if (url.includes('/api/project_analyses/search')) {
      return new Response(JSON.stringify({
        analyses: [{ key: 'AY-M5-ANALYSIS', revision: 'dummy' }],
      }), { status: 200 });
    }
    if (url.includes('/api/qualitygates/project_status')) {
      return new Response(JSON.stringify({ projectStatus: { status: opts.getGateStatus() } }), { status: 200 });
    }
    if (url.includes('/api/measures/component')) {
      return new Response(JSON.stringify({
        component: { key: 'm5-target-proj', measures: [{ metric: 'new_violations', value: String(opts.getIssues().length) }] },
      }), { status: 200 });
    }
    if (url.includes('/api/issues/search')) {
      const issues = opts.getIssues();
      return new Response(JSON.stringify({ total: issues.length, issues }), { status: 200 });
    }
    if (url.includes('/api/hotspots/search')) {
      return new Response(JSON.stringify({ paging: { total: 0 }, hotspots: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
}

describe('lazydev start Milestone 5 crew integration', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('persists PENDING_FIX on M5 Sonar failure with no promotion/[CHECKPOINT_SAVED], retries Tirion once (120s) with structured feedback, then verifies and promotes', async () => {
    const { repoDir, runsRoot, sourceText, fakeScanner } = await initM5CrewRepo(tempDirs);
    const killedIds = new Set<string>();
    const strykerExec = makeStrykerExec(sourceText, killedIds);

    let m5Calls = 0;
    const seenFeedback: Array<string | undefined> = [];
    const seenTimeouts: Array<number | undefined> = [];

    const runWorker: typeof runTirionWorker = async (opts) => {
      seenFeedback.push(opts.feedback);
      seenTimeouts.push(opts.timeoutSec);
      killedIds.add('m-1');
      const testFile = join(opts.worktree.worktreePath, 'tests', 'calc.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(testFile, `${existing}it("sums positive numbers", () => expect(sum(2, 3)).toBe(5));\n`, 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: `sess-m5-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: `attempt ${opts.attempt}`,
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, estimatedUsdMicros: 5 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    const m5Fetch = makeSonarFetch({ getGateStatus: () => 'OK', getIssues: () => [] });

    let stdout = '';
    let stderr = '';
    const exitCode = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--runs-root', runsRoot,
        '--run-id', 'm5-retry-pass',
        '--mutate', 'src/calc.ts',
        '--quality', 'sonar-eu',
        '--sonar-project', 'm5-target-proj',
        '--sonar-org', 'm5-org',
        '--sonar-branch', 'nightshift/mutants-killed',
        '--sonar-ref', 'main',
      ],
      { stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: (s) => { stderr += s; return true; } } },
      {
        env: { ...process.env, SONAR_TOKEN: 'squ_m5_secret_token' },
        cliDeps: {
          scannerCommand: fakeScanner,
          fetchFn: m5Fetch,
          strykerExec,
          runWorker,
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          enableHoldoutSplit: false,
          runVerificationVitest: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, totalTests: 2, passedTests: 2 }),
          runSonarEuFn: async ({ candidateCommitSha, branchName }) => {
            m5Calls += 1;
            if (m5Calls === 1) {
              return {
                projectKey: 'm5-target-proj',
                branchName,
                analysisId: 'AY-FAIL-1',
                revision: candidateCommitSha,
                qualityGateStatus: 'ERROR',
                newIssues: 1,
                newHotspots: 0,
                issues: [{ rule: 'typescript:S1854', severity: 'MAJOR', component: 'tests/calc.test.ts', line: 4, message: 'Remove dead variable' }],
                hotspots: [],
                summary: 'ERROR',
              };
            }
            return {
              projectKey: 'm5-target-proj',
              branchName,
              analysisId: 'AY-PASS-2',
              revision: candidateCommitSha,
              qualityGateStatus: 'OK',
              newIssues: 0,
              newHotspots: 0,
              issues: [],
              hotspots: [],
              summary: 'OK',
            };
          },
          runReplayVitest: async ({ worktreePath }) => {
            const src = await readFile(join(worktreePath, 'src', 'calc.ts'), 'utf8');
            const testContent = await readFile(join(worktreePath, 'tests', 'calc.test.ts'), 'utf8');
            const hasNewTest = testContent.includes('sums positive numbers');
            const failed = hasNewTest && src.includes('return a - b;');
            const assertions = [
              { fullName: 'base', title: 'base', status: 'passed' as const, failureMessages: [] as string[] },
              ...(hasNewTest
                ? [{
                    fullName: 'sums positive numbers',
                    title: 'sums positive numbers',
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
        },
      },
    );

    expect(exitCode, `out=${stdout}\nerr=${stderr}`).toBe(0);
    expect(m5Calls).toBe(2);
    expect(seenFeedback[0]).toBeUndefined();
    expect(seenFeedback[1]).toContain('typescript:S1854');
    expect(seenFeedback[1]).toContain('Remove dead variable');
    expect(seenTimeouts[1]).toBe(120);

    const runDir = join(runsRoot, 'm5-retry-pass');
    const logText = await readFile(join(runDir, 'night-shift.log'), 'utf8');
    expect(logText).toContain('M5 verification failed (SONAR_QUALITY_FAILED)');
    expect(logText).toContain('[CHECKPOINT_SAVED]');
    expect(logText.indexOf('M5 verification failed')).toBeLessThan(logText.indexOf('[CHECKPOINT_SAVED]'));

    const cpRaw = await readFile(join(runDir, 'nightshift-state.json'), 'utf8');
    expect(Buffer.byteLength(cpRaw, 'utf8')).toBeLessThan(MAX_CHECKPOINT_BYTES);
    const cp = JSON.parse(cpRaw) as Checkpoint;
    expect(cp.shards['src/calc.ts']?.state).toBe('VERIFIED');
    expect(cp.verificationRef?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const evidenceDoc = JSON.parse(await readFile(join(runDir, 'verification-evidence.json'), 'utf8')) as PersistedVerificationEvidence;
    const ev = Object.values(evidenceDoc.shards['src/calc.ts'] ?? {})[0]!;
    expect(ev.sonar.analysisId).toBe('AY-PASS-2');
    expect(ev.sonar.revision).toBe(ev.candidateCommitSha);
    expect(ev.historicalBugsCaught).toBe(1);
    expect(ev.testToMutant[0]?.killedByTests).toContain('sums positive numbers');

    // Promoted commit exists on feature branch nightshift/mutants-killed and matches exact prepared commit
    const branchHead = await git(repoDir, ['rev-parse', 'nightshift/mutants-killed']);
    expect(branchHead).toBe(cp.shards['src/calc.ts']?.commitSha);
    expect(branchHead).toBe(ev.candidateCommitSha);

    // Run summary and reports surface Measured After (touched files) and Execution Boundary provenance
    expect(stdout).toContain('Execution Boundary: simulated');
    expect(stdout).toContain('Measured After (touched files): 100.00% (measured)');
    const reportMd = await readFile(join(runDir, 'morning-report.md'), 'utf8');
    const prMd = await readFile(join(runDir, 'pr-summary.md'), 'utf8');
    expect(reportMd).toContain('Measured After (Touched Files) | 100.00%');
    expect(reportMd).toContain('Execution Boundary | Simulated');
    expect(prMd).toContain('**Measured After (Touched Files):** 100.00%');
    expect(prMd).toContain('Execution Boundary: **simulated**');
  }, 30_000);

  it('defers when M5 fails twice (max 1 retry) and resumes cleanly from persisted PENDING_FIX', async () => {
    const { repoDir, runsRoot, sourceText, fakeScanner } = await initM5CrewRepo(tempDirs);
    const killedIds = new Set<string>();
    const strykerExec = makeStrykerExec(sourceText, killedIds);

    const runWorker: typeof runTirionWorker = async (opts) => {
      killedIds.add('m-1');
      const testFile = join(opts.worktree.worktreePath, 'tests', 'calc.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(testFile, `${existing}it("sums positive numbers", () => expect(sum(2, 3)).toBe(5));\n`, 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: `sess-defer-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: 'ok',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 50, outputTokens: 20, reasoningOutputTokens: 0, estimatedUsdMicros: 2 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    let stdout = '';
    const code = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--runs-root', runsRoot,
        '--run-id', 'm5-defer-2',
        '--mutate', 'src/calc.ts',
        '--quality', 'sonar-eu',
        '--sonar-project', 'm5-target-proj',
        '--sonar-org', 'm5-org',
        '--sonar-branch', 'nightshift/mutants-killed',
        '--sonar-ref', 'main',
      ],
      { stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: () => true } },
      {
        env: { ...process.env, SONAR_TOKEN: 'squ_m5_secret_token' },
        cliDeps: {
          scannerCommand: fakeScanner,
          fetchFn: makeSonarFetch({ getGateStatus: () => 'OK', getIssues: () => [] }),
          strykerExec,
          runWorker,
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          enableHoldoutSplit: false,
          runVerificationVitest: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runSonarEuFn: async ({ candidateCommitSha, branchName }) => ({
            projectKey: 'm5-target-proj',
            branchName,
            analysisId: 'AY-ALWAYS-ERR',
            revision: candidateCommitSha,
            qualityGateStatus: 'ERROR',
            newIssues: 1,
            newHotspots: 0,
            issues: [{ rule: 'typescript:S1111', severity: 'CRITICAL', component: 'tests/calc.test.ts', line: 3, message: 'Persistent issue' }],
            hotspots: [],
            summary: 'ERROR',
          }),
        },
      },
    );

    expect(code).toBe(1);
    expect(stdout).toContain('DEFERRED');
    const runDir = join(runsRoot, 'm5-defer-2');
    const logText = await readFile(join(runDir, 'night-shift.log'), 'utf8');
    expect(logText).not.toContain('[CHECKPOINT_SAVED]');

    const cp = JSON.parse(await readFile(join(runDir, 'nightshift-state.json'), 'utf8')) as Checkpoint;
    expect(cp.shards['src/calc.ts']?.state).toBe('DEFERRED_TO_HUMAN');
    const surgeonState = cp.shards['src/calc.ts']?.surgeonState as PersistedSurgeonState;
    expect(surgeonState.phase).toBe('PENDING_FIX');
    expect(surgeonState.pendingFix?.code).toBe('SONAR_QUALITY_FAILED');

    // Also verify resume from an interrupted PENDING_FIX (attempt 1) completes retry and promotes
    const { CheckpointStore } = await import('../src/state/checkpoint.js');
    const resumeRunId = 'm5-resume-pending-fix';
    const resumeStore = new CheckpointStore(join(runsRoot, resumeRunId, 'nightshift-state.json'));
    // First run with a worker that throws on attempt 2? Simpler: run attempt 1, fail M5, then simulate crash by mutating cp back to PATCHING/attempt 1 with PENDING_FIX
    // Instead, copy m5-defer-2 state into m5-resume-pending-fix with attempt=1 and PATCHING state!
    const shard = cp.shards['src/calc.ts']!;
    const cKey = Object.keys(surgeonState.clusters ?? {})[0]!;
    const patchedState: PersistedSurgeonState = {
      ...surgeonState,
      phase: 'PENDING_FIX',
      clusters: {
        [cKey]: {
          ...surgeonState.clusters![cKey]!,
          attempts: 1,
        },
      },
    };
    const { writeAtomicJson } = await import('../src/utils/atomicJson.js');
    const { sealedHoldoutRef: _omitHoldout, historicalReplayRef: _omitReplay, ...cpBase } = cp;
    await writeAtomicJson(resumeStore.path, {
      ...cpBase,
      shards: {
        'src/calc.ts': {
          ...shard,
          state: 'PATCHING',
          attempts: 1,
          lastError: undefined,
          surgeonState: patchedState,
        },
      },
    });
    // Copy queue.json as well so resume finds it
    await writeFile(
      join(runsRoot, resumeRunId, 'queue.json'),
      await readFile(join(runDir, 'queue.json'), 'utf8'),
      'utf8',
    );
    const { createHash } = await import('node:crypto');
    const qRaw = await readFile(join(runsRoot, resumeRunId, 'queue.json'), 'utf8');
    const qSha = createHash('sha256').update(qRaw, 'utf8').digest('hex');
    await resumeStore.recordQueueRef({ path: join(runsRoot, resumeRunId, 'queue.json'), sha256: qSha, bytes: Buffer.byteLength(qRaw, 'utf8') });

    const resumeFeedback: Array<string | undefined> = [];
    const resumeCode = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--runs-root', runsRoot,
        '--resume', resumeRunId,
        '--mutate', 'src/calc.ts',
        '--quality', 'sonar-eu',
        '--sonar-project', 'm5-target-proj',
        '--sonar-org', 'm5-org',
        '--sonar-branch', 'nightshift/mutants-killed',
        '--sonar-ref', 'main',
      ],
      { stdout: { write: () => true }, stderr: { write: () => true } },
      {
        env: { ...process.env, SONAR_TOKEN: 'squ_m5_secret_token' },
        cliDeps: {
          scannerCommand: fakeScanner,
          fetchFn: makeSonarFetch({ getGateStatus: () => 'OK', getIssues: () => [] }),
          strykerExec,
          runWorker: async (opts) => {
            resumeFeedback.push(opts.feedback);
            return runWorker(opts);
          },
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          enableHoldoutSplit: false,
          runVerificationVitest: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runSonarEuFn: async ({ candidateCommitSha, branchName }) => ({
            projectKey: 'm5-target-proj',
            branchName,
            analysisId: 'AY-RESUMED-OK',
            revision: candidateCommitSha,
            qualityGateStatus: 'OK',
            newIssues: 0,
            newHotspots: 0,
            issues: [],
            hotspots: [],
            summary: 'OK',
          }),
        },
      },
    );

    expect(resumeCode).toBe(0);
    expect(resumeFeedback[0]).toContain('typescript:S1111');
    const resumedCp = await resumeStore.load();
    expect(resumedCp?.shards['src/calc.ts']?.state).toBe('VERIFIED');
  }, 30_000);

  it('rejects Sonar SHA mismatch with no promotion and no [CHECKPOINT_SAVED]', async () => {
    const { repoDir, runsRoot, sourceText, fakeScanner } = await initM5CrewRepo(tempDirs);
    const baseHead = await git(repoDir, ['rev-parse', 'HEAD']);
    const killedIds = new Set<string>();
    const strykerExec = makeStrykerExec(sourceText, killedIds);

    const runWorker: typeof runTirionWorker = async (opts) => {
      killedIds.add('m-1');
      const testFile = join(opts.worktree.worktreePath, 'tests', 'calc.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(testFile, `${existing}it("sums positive numbers", () => expect(sum(2, 3)).toBe(5));\n`, 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: `sess-mismatch-${opts.attempt}`,
        outcomeStatus: 'completed',
        finalText: 'ok',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
        usage: { status: 'measured', inputTokens: 40, outputTokens: 15, reasoningOutputTokens: 0, estimatedUsdMicros: 2 },
        verified: false,
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    let stdout = '';
    const exitCode = await runLazydev(
      [
        'start',
        '--repo', repoDir,
        '--runs-root', runsRoot,
        '--run-id', 'm5-sha-mismatch',
        '--mutate', 'src/calc.ts',
        '--quality', 'sonar-eu',
        '--sonar-project', 'm5-target-proj',
        '--sonar-org', 'm5-org',
        '--sonar-branch', 'nightshift/mutants-killed',
        '--sonar-ref', 'main',
      ],
      { stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: () => true } },
      {
        env: { ...process.env, SONAR_TOKEN: 'squ_m5_secret_token' },
        cliDeps: {
          scannerCommand: fakeScanner,
          fetchFn: makeSonarFetch({ getGateStatus: () => 'OK', getIssues: () => [] }),
          strykerExec,
          runWorker,
          runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
          runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          enableHoldoutSplit: false,
          runVerificationVitest: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
          runSonarEuFn: async ({ diffHash, branchName }) => ({
            projectKey: 'm5-target-proj',
            branchName,
            analysisId: 'AY-WRONG-SHA',
            revision: diffHash,
            qualityGateStatus: 'OK',
            newIssues: 0,
            newHotspots: 0,
            issues: [],
            hotspots: [],
            summary: 'OK',
          }),
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toContain('DEFERRED');
    const runDir = join(runsRoot, 'm5-sha-mismatch');
    const logText = await readFile(join(runDir, 'night-shift.log'), 'utf8');
    expect(logText).not.toContain('[CHECKPOINT_SAVED]');
    expect(await git(repoDir, ['rev-parse', 'nightshift/mutants-killed'])).toBe(baseHead);
  }, 30_000);
});
