import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyVitestReplayOutcome,
  mineCompatibleFixCommits,
  runHistoricalReplayForCandidate,
} from '../src/challenger/historicalReplay.js';

const execFileAsync = promisify(execFile);
const REPO_NODE_MODULES = resolve(process.cwd(), 'node_modules');

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function initTempGitRepo(root: string): Promise<string> {
  const repoDir = join(root, 'repo');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);

  await writeFile(join(repoDir, '.gitignore'), 'node_modules\n.nightshift-worktrees/\n', 'utf8');
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'replay-fixture', type: 'module', private: true }), 'utf8');
  await writeFile(join(repoDir, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a - b;\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'other.ts'), 'export const id = (x: number) => x;\n', 'utf8');
  await writeFile(
    join(repoDir, 'tests', 'calc.test.ts'),
    'import { expect, it } from "vitest";\nimport { add } from "../src/calc.js";\nit("existing add check", () => expect(add(1, 2)).toBe(3));\n',
    'utf8',
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: initial']);
  return repoDir;
}

describe('historicalReplay', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('mines up to 10 compatible single-file fix: commits and ignores multi-file or test-only commits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'replay-mine-'));
    tempDirs.push(root);
    const repoDir = await initTempGitRepo(root);

    // Multi-file fix (should be excluded)
    await writeFile(join(repoDir, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a + b + 1;\n', 'utf8');
    await writeFile(join(repoDir, 'src', 'other.ts'), 'export const id = (x: number) => x + 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'fix: multi-file change']);

    // Test-only fix (should be excluded)
    await writeFile(join(repoDir, 'tests', 'calc.test.ts'), '// test fix\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'fix: test only']);

    // 12 single-file fix: commits
    for (let i = 1; i <= 12; i += 1) {
      await writeFile(join(repoDir, 'src', 'other.ts'), `export const id = (x: number) => x + ${i + 10};\n`, 'utf8');
      await git(repoDir, ['add', 'src/other.ts']);
      await git(repoDir, ['commit', '-m', `fix: single file ${i}`]);
    }

    const mined = await mineCompatibleFixCommits({ repoPath: repoDir, maxCommits: 10 });
    expect(mined).toHaveLength(10);
    for (const commit of mined) {
      expect(commit.filePath).toBe('src/other.ts');
      expect(commit.subject).toMatch(/^fix:/);
      expect(commit.parentSha).toHaveLength(40);
    }
  });

  it('runs real Vitest in detached HEAD worktrees, reconstructs only target blob, excludes pre-existing tests, counts unique bug commits, and resumes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'replay-real-vitest-'));
    tempDirs.push(root);
    const repoDir = await initTempGitRepo(root);
    await symlink(REPO_NODE_MODULES, join(repoDir, 'node_modules'), 'dir');

    // Commit 1: genuine fix on src/calc.ts (a - b -> a + b)
    await writeFile(join(repoDir, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    await git(repoDir, ['add', 'src/calc.ts']);
    await git(repoDir, ['commit', '-m', 'fix: use addition in add']);

    // Commit 2: unrelated fix on src/other.ts + HEAD-only environment config file
    await writeFile(join(repoDir, 'src', 'other.ts'), 'export const id = (x: number) => x * 1;\n', 'utf8');
    await git(repoDir, ['add', 'src/other.ts']);
    await git(repoDir, ['commit', '-m', 'fix(other): normalize identity']);

    await writeFile(join(repoDir, 'head-env.json'), JSON.stringify({ headOnly: true }), 'utf8');
    await git(repoDir, ['add', 'head-env.json']);
    await git(repoDir, ['commit', '-m', 'chore: add HEAD environment marker']);

    const evidencePath = join(root, 'runs', 'r1', 'historical-replay.json');
    const candidateContent = [
      'import { readFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { add } from "../src/calc.js";',
      'it("existing add check", () => expect(add(1, 2)).toBe(3));',
      'it("newly introduced add 2+3", () => {',
      '  const env = JSON.parse(readFileSync("head-env.json", "utf8"));',
      '  expect(env.headOnly).toBe(true);',
      '  expect(add(2, 3)).toBe(5);',
      '});',
      'it("newly introduced add 5+5", () => expect(add(5, 5)).toBe(10));',
    ].join('\n') + '\n';

    const first = await runHistoricalReplayForCandidate({
      runId: 'r1',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'hash-1',
      candidateTests: [{ path: 'tests/calc.test.ts', content: candidateContent }],
      evidencePath,
    });

    expect(first.reusedFromResume).toBe(false);
    expect(first.evidence.headBaselinePassed).toBe(true);
    expect(first.evidence.newlyIntroducedTests).toEqual([
      { filePath: 'tests/calc.test.ts', testFullName: 'newly introduced add 2+3' },
      { filePath: 'tests/calc.test.ts', testFullName: 'newly introduced add 5+5' },
    ]);
    expect(first.evidence.totals).toEqual({
      mined: 2,
      replayed: 2,
      assertionRegressions: 2,
      uniqueBugCommits: 1,
      passedOnPreFix: 1,
      infraCompileFailures: 0,
      headBaselineFailed: 0,
    });

    const calcReplay = first.evidence.replays.find((r) => r.filePath === 'src/calc.ts')!;
    expect(calcReplay.outcome).toBe('ASSERTION_REGRESSION');
    expect(calcReplay.excludedFailures).toBe(1); // "existing add check" excluded!
    expect(calcReplay.matchedRegressions).toHaveLength(2);
    expect(calcReplay.matchedRegressions.map((m) => m.testFullName)).toEqual([
      'newly introduced add 2+3',
      'newly introduced add 5+5',
    ]);
    expect(calcReplay.matchedRegressions[0]!.commitSha).toBe(calcReplay.commitSha);
    expect(calcReplay.matchedRegressions[0]!.filePath).toBe('tests/calc.test.ts');

    // Original repo untouched and disposable worktrees cleaned up
    expect(await git(repoDir, ['status', '--short'])).toBe('');
    const wtList = await git(repoDir, ['worktree', 'list', '--porcelain']);
    expect(wtList.split('worktree ').length - 1).toBe(1);

    // Resume with matching diffHash and SHA-256 reuses persisted evidence without calling Vitest
    let calledOnResume = false;
    const resumed = await runHistoricalReplayForCandidate({
      runId: 'r1',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'hash-1',
      candidateTests: [{ path: 'tests/calc.test.ts', content: '// ignored on resume\n' }],
      evidencePath,
      expectedEvidenceSha256: first.ref.sha256,
      expectedEvidenceBytes: first.ref.bytes,
      runVitest: async () => {
        calledOnResume = true;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
    });
    expect(resumed.reusedFromResume).toBe(true);
    expect(calledOnResume).toBe(false);
    expect(resumed.evidence).toEqual(first.evidence);

    // Tampered evidence fails integrity check on resume
    await writeFile(evidencePath, `${await readFile(evidencePath, 'utf8')} `, 'utf8');
    await expect(runHistoricalReplayForCandidate({
      runId: 'r1',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'hash-1',
      candidateTests: [{ path: 'tests/calc.test.ts', content: '// test\n' }],
      evidencePath,
      expectedEvidenceSha256: first.ref.sha256,
    })).rejects.toThrow(/mismatch/i);
  }, 45_000);

  it('excludes false positives: generic FAIL, timeouts, setup errors, pre-existing failures, and failed HEAD baselines', async () => {
    // 1. Generic FAIL output without structured JSON assertion evidence
    expect(classifyVitestReplayOutcome({
      exitCode: 1,
      stdout: 'FAIL tests/a.test.ts\nTests 1 failed',
      stderr: '',
      timedOut: false,
    })).toMatchObject({ outcome: 'INFRA_COMPILE_FAILURE', regressionCount: 0 });

    // 2. Timeout
    expect(classifyVitestReplayOutcome({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
    })).toMatchObject({ outcome: 'INFRA_COMPILE_FAILURE', regressionCount: 0 });

    // 3. Setup / hook error
    expect(classifyVitestReplayOutcome({
      exitCode: 1,
      stdout: JSON.stringify({
        numTotalTests: 1,
        numFailedTests: 1,
        testResults: [{
          name: 'tests/a.test.ts',
          status: 'failed',
          message: 'beforeAll hook failed',
          assertionResults: [{ fullName: 'new test', status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2'] }],
        }],
      }),
      stderr: '',
      timedOut: false,
    })).toMatchObject({ outcome: 'INFRA_COMPILE_FAILURE', regressionCount: 0 });

    // 4. Unrelated pre-existing failing test in modified file (real Vitest)
    const root = await mkdtemp(join(tmpdir(), 'replay-fp-'));
    tempDirs.push(root);
    const repoDir = await initTempGitRepo(root);
    await symlink(REPO_NODE_MODULES, join(repoDir, 'node_modules'), 'dir');

    await writeFile(join(repoDir, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    await git(repoDir, ['add', 'src/calc.ts']);
    await git(repoDir, ['commit', '-m', 'fix: add']);

    // Candidate adds a tautological new test that passes on both HEAD and defective parent, while pre-existing test fails on parent
    const falsePositiveEvidence = join(root, 'runs', 'fp', 'historical-replay.json');
    const fpResult = await runHistoricalReplayForCandidate({
      runId: 'fp',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'fp-hash',
      candidateTests: [{
        path: 'tests/calc.test.ts',
        content: [
          'import { expect, it } from "vitest";',
          'import { add } from "../src/calc.js";',
          'it("existing add check", () => expect(add(1, 2)).toBe(3));',
          'it("tautology new test", () => expect(1 + 1).toBe(2));',
        ].join('\n') + '\n',
      }],
      evidencePath: falsePositiveEvidence,
    });
    expect(fpResult.evidence.headBaselinePassed).toBe(true);
    expect(fpResult.evidence.totals.assertionRegressions).toBe(0);
    expect(fpResult.evidence.totals.uniqueBugCommits).toBe(0);
    expect(fpResult.evidence.replays[0]?.excludedFailures).toBe(1);

    // 5. Candidate test that fails on HEAD cannot claim any historical regression
    const badHeadEvidence = join(root, 'runs', 'bad-head', 'historical-replay.json');
    const badHeadRes = await runHistoricalReplayForCandidate({
      runId: 'bad-head',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'bad-head-hash',
      candidateTests: [{
        path: 'tests/calc.test.ts',
        content: [
          'import { expect, it } from "vitest";',
          'import { add } from "../src/calc.js";',
          'it("existing add check", () => expect(add(1, 2)).toBe(3));',
          'it("broken on head", () => expect(add(2, 3)).toBe(999));',
        ].join('\n') + '\n',
      }],
      evidencePath: badHeadEvidence,
    });
    expect(badHeadRes.evidence.headBaselinePassed).toBe(false);
    expect(badHeadRes.evidence.totals.headBaselineFailed).toBe(1);
    expect(badHeadRes.evidence.totals.assertionRegressions).toBe(0);
    expect(badHeadRes.evidence.totals.uniqueBugCommits).toBe(0);
  }, 45_000);

  it('rejects unsafe paths, symlink blobs in parent commits, runner exceptions, and missing resume evidence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'replay-edge-'));
    tempDirs.push(root);
    const repoDir = await initTempGitRepo(root);

    // Commit a symlink target in parent commit, then replace with regular file in fix commit
    await symlink('/etc/passwd', join(repoDir, 'src', 'sym.ts'));
    await git(repoDir, ['add', 'src/sym.ts']);
    await git(repoDir, ['commit', '-m', 'chore: add symlink']);
    await rm(join(repoDir, 'src', 'sym.ts'));
    await writeFile(join(repoDir, 'src', 'sym.ts'), 'export const s = 1;\n', 'utf8');
    await git(repoDir, ['add', 'src/sym.ts']);
    await git(repoDir, ['commit', '-m', 'fix: replace symlink with real file']);

    expect(await mineCompatibleFixCommits({ repoPath: repoDir, maxCommits: 0 })).toEqual([]);
    expect(await mineCompatibleFixCommits({
      repoPath: repoDir,
      targetFiles: ['src/nonexistent.ts'],
      strictTargetOnly: true,
    })).toEqual([]);

    const evidencePath = join(root, 'runs', 'edge', 'historical-replay.json');
    await expect(runHistoricalReplayForCandidate({
      runId: 'edge',
      repoPath: repoDir,
      shardId: 'src/sym.ts',
      diffHash: 'h1',
      candidateTests: [{ path: 'src/calc.ts', content: '// prod file' }],
      evidencePath,
    })).rejects.toThrow(/non-test path/i);

    await expect(runHistoricalReplayForCandidate({
      runId: 'edge',
      repoPath: repoDir,
      shardId: 'src/sym.ts',
      diffHash: 'h1',
      candidateTests: [{ path: '../outside.test.ts', content: '// traversal' }],
      evidencePath,
    })).rejects.toThrow(/Unsafe candidate test path/i);

    await expect(runHistoricalReplayForCandidate({
      runId: 'edge',
      repoPath: repoDir,
      shardId: 'src/sym.ts',
      diffHash: 'h1',
      candidateTests: [{ path: 'tests/calc.test.ts', content: '// test' }],
      evidencePath,
      expectedEvidenceSha256: 'a'.repeat(64),
    })).rejects.toThrow(/missing/i);

    // Symlink blob in parent commit is rejected cleanly as INFRA_COMPILE_FAILURE
    let callIdx = 0;
    const symRes = await runHistoricalReplayForCandidate({
      runId: 'edge',
      repoPath: repoDir,
      shardId: 'src/sym.ts',
      diffHash: 'h-sym',
      strictTargetOnly: true,
      candidateTests: [{ path: 'tests/sym.test.ts', content: '// test' }],
      evidencePath,
      runVitest: async () => {
        callIdx += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            numTotalTests: 1,
            testResults: [{
              name: 'tests/sym.test.ts',
              status: 'passed',
              assertionResults: [{ fullName: 'sym test', status: 'passed', failureMessages: [] }],
            }],
          }),
          stderr: '',
          timedOut: false,
        };
      },
    });
    expect(callIdx).toBe(1); // Only HEAD baseline ran; symlink parent blob rejected before running Vitest
    expect(symRes.evidence.totals.infraCompileFailures).toBe(1);
    expect(symRes.evidence.replays[0]?.summary).toMatch(/symlink/i);
    const wtList = await git(repoDir, ['worktree', 'list', '--porcelain']);
    expect(wtList.split('worktree ').length - 1).toBe(1);
  });

  it('fails closed when pre-existing test inventory on HEAD fails, times out, or lacks JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'replay-preexisting-failclosed-'));
    tempDirs.push(root);
    const repoDir = await initTempGitRepo(root);
    await writeFile(join(repoDir, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    await git(repoDir, ['add', 'src/calc.ts']);
    await git(repoDir, ['commit', '-m', 'fix: add']);

    const makeEvidencePath = (tag: string) => join(root, 'runs', tag, 'historical-replay.json');

    // 1. Pre-existing HEAD inventory exits non-zero -> fail closed as HEAD_BASELINE_FAILED
    const failRes = await runHistoricalReplayForCandidate({
      runId: 'inv-fail',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'h-inv-fail',
      candidateTests: [{ path: 'tests/calc.test.ts', content: 'it("new", () => {});\n' }],
      evidencePath: makeEvidencePath('inv-fail'),
      runVitest: async () => ({ exitCode: 1, stdout: '', stderr: 'vitest crashed', timedOut: false }),
    });
    expect(failRes.evidence.headBaselinePassed).toBe(false);
    expect(failRes.evidence.totals.headBaselineFailed).toBe(1);
    expect(failRes.evidence.totals.assertionRegressions).toBe(0);
    expect(failRes.evidence.replays).toEqual([]);

    // 2. Pre-existing HEAD inventory times out -> fail closed as HEAD_BASELINE_FAILED
    const timeoutRes = await runHistoricalReplayForCandidate({
      runId: 'inv-timeout',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'h-inv-timeout',
      candidateTests: [{ path: 'tests/calc.test.ts', content: 'it("new", () => {});\n' }],
      evidencePath: makeEvidencePath('inv-timeout'),
      runVitest: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    });
    expect(timeoutRes.evidence.headBaselinePassed).toBe(false);
    expect(timeoutRes.evidence.totals.headBaselineFailed).toBe(1);
    expect(timeoutRes.evidence.replays).toEqual([]);

    // 3. Pre-existing HEAD inventory missing JSON -> fail closed as HEAD_BASELINE_FAILED
    const noJsonRes = await runHistoricalReplayForCandidate({
      runId: 'inv-nojson',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'h-inv-nojson',
      candidateTests: [{ path: 'tests/calc.test.ts', content: 'it("new", () => {});\n' }],
      evidencePath: makeEvidencePath('inv-nojson'),
      runVitest: async () => ({ exitCode: 0, stdout: 'not json at all', stderr: '', timedOut: false }),
    });
    expect(noJsonRes.evidence.headBaselinePassed).toBe(false);
    expect(noJsonRes.evidence.totals.headBaselineFailed).toBe(1);
    expect(noJsonRes.evidence.replays).toEqual([]);

    // 4. Pre-existing test path is a directory (non-ENOENT / non-file) -> fail closed
    await mkdir(join(repoDir, 'tests', 'dir.test.ts'), { recursive: true });
    await writeFile(join(repoDir, 'tests', 'dir.test.ts', 'placeholder.txt'), 'x', 'utf8');
    await git(repoDir, ['add', 'tests/dir.test.ts/placeholder.txt']);
    await git(repoDir, ['commit', '-m', 'chore: add dir named like test']);
    const dirRes = await runHistoricalReplayForCandidate({
      runId: 'inv-dir',
      repoPath: repoDir,
      shardId: 'src/calc.ts',
      diffHash: 'h-inv-dir',
      candidateTests: [{ path: 'tests/dir.test.ts', content: 'it("new", () => {});\n' }],
      evidencePath: makeEvidencePath('inv-dir'),
      runVitest: async () => ({ exitCode: 0, stdout: '{}', stderr: '', timedOut: false }),
    });
    expect(dirRes.evidence.headBaselinePassed).toBe(false);
    expect(dirRes.evidence.totals.headBaselineFailed).toBe(1);
    expect(dirRes.evidence.replays).toEqual([]);
  });
});
