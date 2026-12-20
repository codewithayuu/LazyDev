import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runGatekeeper } from '../src/crew/gatekeeper.js';
import {
  LIVE_SONAR_INTEGRATION_DEPENDENCY,
  checkVortexReadiness,
  createExternalQualityChecker,
} from '../src/crew/qualityAdapter.js';
import { createShardWorktree, removeShardWorktree, type ShardWorktreeHandle } from '../src/git/worktree.js';
import type { MutantCluster, StrykerExec } from '../src/stryker/types.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let binDir: string;
let handle: ShardWorktreeHandle | undefined;

const sourceCode = 'export const add = (a: number, b: number) => (a > 0 ? a + b : 0);\n';
const baseTest = 'import { expect, it } from "vitest";\nit("base", () => { expect(1).toBe(1); });\n';

const targetCluster: MutantCluster = {
  filePath: 'src/math.ts',
  startLine: 1,
  endLine: 1,
  mutants: [
    {
      id: 'm1',
      filePath: 'src/math.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'a + b',
      replacement: 'a - b',
      status: 'Survived',
      statusReason: undefined,
      location: { start: { line: 1, column: 55 }, end: { line: 1, column: 60 } },
    },
  ],
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function writeFakeScript(name: string, body: string): Promise<string> {
  const filePath = join(binDir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${body}\n`, 'utf8');
  await chmod(filePath, 0o755);
  return filePath;
}

function makeKilledStrykerExec(): StrykerExec {
  return async (_cmd, _args, options) => {
    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(
      reportPath,
      JSON.stringify({
        schemaVersion: '1.0',
        files: {
          'src/math.ts': {
            source: sourceCode,
            mutants: [
              {
                id: 'k1',
                mutatorName: 'ArithmeticOperator',
                replacement: 'a - b',
                status: 'Killed',
                location: { start: { line: 1, column: 55 }, end: { line: 1, column: 60 } },
              },
            ],
          },
        },
      }),
      'utf8',
    );
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };
}

async function setupCandidateWorktree(): Promise<ShardWorktreeHandle> {
  handle = await createShardWorktree(repoDir, 'src/math.ts');
  await writeFile(
    join(handle.worktreePath, 'tests', 'math.test.ts'),
    baseTest + 'it("kills add", () => { expect(Number("1")).toBe(1); });\n',
    'utf8',
  );
  return handle;
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-quality-'));
  repoDir = join(tempRoot, 'repo');
  binDir = join(tempRoot, 'bin');
  handle = undefined;
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await mkdir(binDir, { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'math.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'tests', 'math.test.ts'), baseTest, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);

  const strykerBin = join(repoDir, 'node_modules', '.bin', 'stryker');
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });
  await writeFile(strykerBin, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(strykerBin, 0o755);
});

afterEach(async () => {
  if (handle) {
    await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName).catch(() => undefined);
  }
  await rm(tempRoot, { recursive: true, force: true });
});

it('checkVortexReadiness reports readiness only, enforces project separation, and redacts secrets', async () => {
  const readyBin = await writeFakeScript(
    'tirion-ready',
    `console.log(JSON.stringify({ ready: true, projectKey: 'radashi', serverUrl: 'https://sonar.example' }));`,
  );
  const ready = await checkVortexReadiness({
    cwd: repoDir,
    targetProjectKey: 'radashi',
    tirionBin: readyBin,
  });
  expect(ready.ready).toBe(true);
  expect(ready.directPerPatchAnalysisAvailable).toBe(false);
  expect(ready.missingCapability).toBe(LIVE_SONAR_INTEGRATION_DEPENDENCY);
  expect(ready.projectKey).toBe('radashi');

  const collision = await checkVortexReadiness({
    cwd: repoDir,
    targetProjectKey: 'stryker-nightshift',
    tirionBin: readyBin,
  });
  expect(collision.ready).toBe(false);
  expect(collision.reason).toContain('collides');

  const mismatch = await checkVortexReadiness({
    cwd: repoDir,
    targetProjectKey: 'other-project',
    tirionBin: readyBin,
  });
  expect(mismatch.ready).toBe(false);
  expect(mismatch.reason).toContain('does not match');

  const secretFailBin = await writeFakeScript(
    'tirion-fail',
    `console.error('Auth failed for token super-secret-sonar-token-123'); process.exit(1);`,
  );
  const failed = await checkVortexReadiness({
    cwd: repoDir,
    targetProjectKey: 'radashi',
    tirionBin: secretFailBin,
    env: { ...process.env, SONAR_TOKEN: 'super-secret-sonar-token-123' },
  });
  expect(failed.ready).toBe(false);
  expect(failed.reason).not.toContain('super-secret-sonar-token-123');
  expect(failed.reason).toContain('[REDACTED]');
});

it('passes Gatekeeper with authoritative candidate-bound external evidence in isolated worktree cwd', async () => {
  const wt = await setupCandidateWorktree();
  const checkerBin = await writeFakeScript(
    'quality-ok',
    `
    const fs = require('node:fs');
    const path = require('node:path');
    if (fs.realpathSync(process.cwd()) !== fs.realpathSync(process.env.NIGHTSHIFT_WORKTREE_PATH)) {
      console.error('unexpected cwd');
      process.exit(2);
    }
    console.log(JSON.stringify({
      projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT,
      diffHash: process.env.NIGHTSHIFT_DIFF_HASH,
      analysisId: 'AY-analysis-9001',
      qualityGate: 'OK',
      newIssues: 0,
      summary: 'clean patch',
    }));
    `,
  );

  const result = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createExternalQualityChecker({
      command: checkerBin,
      targetProjectKey: 'radashi',
    }),
  });

  expect(result.passed).toBe(true);
  if (result.passed) {
    expect(result.evidence.qualityGate.passed).toBe(true);
    expect(result.evidence.qualityGate.summary).toContain('analysis=AY-analysis-9001');
    expect(result.evidence.qualityGate.summary).toContain('project=radashi');
  }
});

it('rejects candidate when qualityGate is ERROR or newIssues > 0 even if passed=true is claimed', async () => {
  const wt = await setupCandidateWorktree();
  const checkerBin = await writeFakeScript(
    'quality-issues',
    `console.log(JSON.stringify({
      projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT,
      diffHash: process.env.NIGHTSHIFT_DIFF_HASH,
      analysisId: 'AY-analysis-9002',
      qualityGate: 'ERROR',
      newIssues: 2,
      passed: true,
    }));`,
  );

  const result = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createExternalQualityChecker({
      command: checkerBin,
      targetProjectKey: 'radashi',
    }),
  });

  expect(result.passed).toBe(false);
  if (!result.passed) {
    expect(result.code).toBe('QUALITY_FAILED');
    expect(result.reason).toContain('newIssues=2');
  }
});

it('fails closed as QUALITY_UNAVAILABLE on project mismatch, orchestrator collision, diffHash mismatch, and incomplete evidence', async () => {
  const wt = await setupCandidateWorktree();

  const cases = [
    {
      name: 'project-mismatch',
      body: `console.log(JSON.stringify({ projectKey: 'wrong-proj', diffHash: process.env.NIGHTSHIFT_DIFF_HASH, analysisId: 'a1', qualityGate: 'OK', newIssues: 0 }));`,
    },
    {
      name: 'orchestrator-collision',
      body: `console.log(JSON.stringify({ projectKey: 'stryker-nightshift', diffHash: process.env.NIGHTSHIFT_DIFF_HASH, analysisId: 'a2', qualityGate: 'OK', newIssues: 0 }));`,
    },
    {
      name: 'diff-mismatch',
      body: `console.log(JSON.stringify({ projectKey: 'radashi', diffHash: 'stale-hash', analysisId: 'a3', qualityGate: 'OK', newIssues: 0 }));`,
    },
    {
      name: 'missing-analysis-id',
      body: `console.log(JSON.stringify({ projectKey: 'radashi', diffHash: process.env.NIGHTSHIFT_DIFF_HASH, qualityGate: 'OK', newIssues: 0 }));`,
    },
    {
      name: 'prose-instead-of-json',
      body: `console.log('SonarQube looks good, 0 issues!');`,
    },
  ];

  for (const c of cases) {
    const bin = await writeFakeScript(c.name, c.body);
    const res = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/math.test.ts',
      cluster: targetCluster,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeKilledStrykerExec(),
      runQualityCheck: createExternalQualityChecker({
        command: bin,
        targetProjectKey: 'radashi',
      }),
    });
    expect(res.passed, c.name).toBe(false);
    if (!res.passed) {
      expect(res.code, c.name).toBe('QUALITY_UNAVAILABLE');
    }
  }
});

it('fails closed on subprocess timeout, secret-bearing error exit, and unconfigured command', async () => {
  const wt = await setupCandidateWorktree();

  const unconfigured = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createExternalQualityChecker({
      targetProjectKey: 'radashi',
      env: {},
    }),
  });
  expect(unconfigured.passed).toBe(false);
  if (!unconfigured.passed) {
    expect(unconfigured.code).toBe('QUALITY_UNAVAILABLE');
    expect(unconfigured.reason).toContain('No external quality checker command configured');
  }

  const slowBin = await writeFakeScript(
    'quality-slow',
    `setTimeout(() => console.log('{}'), 5000);`,
  );
  const timedOut = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createExternalQualityChecker({
      command: slowBin,
      targetProjectKey: 'radashi',
      timeoutMs: 80,
    }),
  });
  expect(timedOut.passed).toBe(false);
  if (!timedOut.passed) {
    expect(timedOut.code).toBe('QUALITY_UNAVAILABLE');
    expect(timedOut.reason).toContain('timed out');
  }

  const secretBin = await writeFakeScript(
    'quality-secret-fail',
    `console.error('Authorization: Bearer secret-bearer-xyz-999 rejected'); process.exit(1);`,
  );
  const redacted = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createExternalQualityChecker({
      command: secretBin,
      targetProjectKey: 'radashi',
      env: { ...process.env, SONAR_TOKEN: 'secret-bearer-xyz-999' },
    }),
  });
  expect(redacted.passed).toBe(false);
  if (!redacted.passed) {
    expect(redacted.code).toBe('QUALITY_UNAVAILABLE');
    expect(redacted.reason).not.toContain('secret-bearer-xyz-999');
    expect(redacted.reason).toContain('[REDACTED]');
  }
});
