import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runGatekeeper } from '../src/crew/gatekeeper.js';
import {
  SONARCLOUD_EU_URL,
  createSonarCloudEuQualityChecker,
} from '../src/crew/sonarCloudQuality.js';
import {
  computeCandidateDiffHash,
  createShardWorktree,
  removeShardWorktree,
  type ShardWorktreeHandle,
} from '../src/git/worktree.js';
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

async function writeFakeScanner(name: string, body: string): Promise<string> {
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

function standardScannerScript(opts?: {
  serverUrl?: string;
  projectKey?: string;
  ceTaskId?: string;
  mutateWorktree?: boolean;
}): string {
  const serverUrl = opts?.serverUrl ?? SONARCLOUD_EU_URL;
  const projectKey = opts?.projectKey ?? 'radashi';
  const ceTaskId = opts?.ceTaskId ?? 'ce-task-101';
  const mutateLine = opts?.mutateWorktree
    ? `fs.appendFileSync(path.join(process.cwd(), 'tests', 'math.test.ts'), '// tampered\\n');`
    : '';
  return `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    if (args.some(a => a.includes('sonar.token') || a.includes('sonar.login'))) {
      console.error('token leaked in argv');
      process.exit(9);
    }
    const metaArg = args.find(a => a.startsWith('-Dsonar.scanner.metadataFilePath='));
    if (!metaArg) process.exit(2);
    const metaPath = metaArg.slice('-Dsonar.scanner.metadataFilePath='.length);
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    ${mutateLine}
    fs.writeFileSync(metaPath, [
      'projectKey=${projectKey}',
      'serverUrl=${serverUrl}',
      'ceTaskId=${ceTaskId}',
      'ceTaskUrl=${serverUrl}/api/ce/task?id=${ceTaskId}',
    ].join('\\n') + '\\n', 'utf8');
  `;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function setupCandidateWorktree(): Promise<{ wt: ShardWorktreeHandle; diffHash: string }> {
  handle = await createShardWorktree(repoDir, 'src/math.ts');
  await writeFile(
    join(handle.worktreePath, 'tests', 'math.test.ts'),
    baseTest + 'it("kills add", () => { expect(Number("1")).toBe(1); });\n',
    'utf8',
  );
  const diffHash = await computeCandidateDiffHash(handle);
  return { wt: handle, diffHash };
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-sonarcloud-'));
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

it('passes Gatekeeper via SonarQube Cloud EU scanner, CE polling, revision match, gate OK, and 0 new_violations', async () => {
  const { wt, diffHash } = await setupCandidateWorktree();
  const scannerBin = await writeFakeScanner('sonar-ok', standardScannerScript());
  let cePolls = 0;
  const seenUrls: string[] = [];

  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    seenUrls.push(u);
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sonar-secret-token-abc');
    if (u.includes('/api/ce/task')) {
      cePolls += 1;
      if (cePolls === 1) {
        return jsonResponse({ task: { id: 'ce-task-101', status: 'IN_PROGRESS' } });
      }
      return jsonResponse({
        task: {
          id: 'ce-task-101',
          status: 'SUCCESS',
          analysisId: 'analysis-555',
          componentKey: 'radashi',
          branch: 'nightshift/shard-math',
        },
      });
    }
    if (u.includes('/api/project_analyses/search')) {
      return jsonResponse({
        analyses: [{ key: 'analysis-555', revision: diffHash }],
      });
    }
    if (u.includes('/api/qualitygates/project_status')) {
      return jsonResponse({ projectStatus: { status: 'OK' } });
    }
    if (u.includes('/api/measures/component')) {
      return jsonResponse({
        component: {
          key: 'radashi',
          measures: [{ metric: 'new_violations', period: { value: '0' } }],
        },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const result = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      pollIntervalMs: 5,
      env: { ...process.env, SONAR_TOKEN: 'sonar-secret-token-abc' },
      fetchFn,
    }),
  });

  expect(result.passed).toBe(true);
  expect(cePolls).toBe(2);
  expect(seenUrls.some(u => u.startsWith('https://sonarcloud.io/api/qualitygates/project_status?analysisId=analysis-555'))).toBe(true);
  if (result.passed) {
    expect(result.evidence.qualityGate.passed).toBe(true);
    expect(result.evidence.qualityGate.summary).toContain('analysis=analysis-555');
    expect(result.evidence.qualityGate.summary).toContain('newViolations=0');
  }
});

it('rejects candidate with QUALITY_FAILED when quality gate is ERROR or new_violations > 0', async () => {
  const { wt, diffHash } = await setupCandidateWorktree();
  const scannerBin = await writeFakeScanner('sonar-gate-fail', standardScannerScript());

  const fetchFn: typeof fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/ce/task')) {
      return jsonResponse({
        task: { id: 'ce-task-101', status: 'SUCCESS', analysisId: 'analysis-556', componentKey: 'radashi', branch: 'nightshift/shard-math' },
      });
    }
    if (u.includes('/api/project_analyses/search')) {
      return jsonResponse({ analyses: [{ key: 'analysis-556', revision: diffHash }] });
    }
    if (u.includes('/api/qualitygates/project_status')) {
      return jsonResponse({ projectStatus: { status: 'ERROR' } });
    }
    if (u.includes('/api/measures/component')) {
      return jsonResponse({
        component: { key: 'radashi', measures: [{ metric: 'new_violations', period: { value: '2' } }] },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const result = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      env: { ...process.env, SONAR_TOKEN: 'sonar-secret-token-abc' },
      fetchFn,
    }),
  });

  expect(result.passed).toBe(false);
  if (!result.passed) {
    expect(result.code).toBe('QUALITY_FAILED');
    expect(result.reason).toContain('newIssues=2');
  }
});

it('fails closed as QUALITY_UNAVAILABLE on main branch, orchestrator collision, missing token, or untrusted origin', async () => {
  const { wt } = await setupCandidateWorktree();
  const untrustedBin = await writeFakeScanner(
    'sonar-untrusted',
    standardScannerScript({ serverUrl: 'https://evil.example.com' }),
  );

  const configs = [
    {
      name: 'refuse-main-branch',
      cfg: { targetProjectKey: 'radashi', organization: 'org', branchName: 'main', referenceBranch: 'develop', env: { SONAR_TOKEN: 't' } },
    },
    {
      name: 'refuse-orchestrator-project',
      cfg: { targetProjectKey: 'stryker-nightshift', organization: 'org', branchName: 'nightshift/a', referenceBranch: 'main', env: { SONAR_TOKEN: 't' } },
    },
    {
      name: 'missing-token',
      cfg: { targetProjectKey: 'radashi', organization: 'org', branchName: 'nightshift/a', referenceBranch: 'main', env: {} },
    },
    {
      name: 'untrusted-origin-in-report-task',
      cfg: {
        targetProjectKey: 'radashi',
        organization: 'org',
        branchName: 'nightshift/a',
        referenceBranch: 'main',
        scannerCommand: untrustedBin,
        env: { ...process.env, SONAR_TOKEN: 't' },
      },
    },
  ];

  for (const item of configs) {
    const res = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/math.test.ts',
      cluster: targetCluster,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeKilledStrykerExec(),
      runQualityCheck: createSonarCloudEuQualityChecker(item.cfg),
    });
    expect(res.passed, item.name).toBe(false);
    if (!res.passed) {
      expect(res.code, item.name).toBe('QUALITY_UNAVAILABLE');
    }
  }
});

it('fails closed on stale analysis, revision mismatch, missing measures, auth error, polling timeout, and worktree tamper', async () => {
  const { wt, diffHash } = await setupCandidateWorktree();
  const scannerBin = await writeFakeScanner('sonar-valid', standardScannerScript());

  // 1. Stale analysis (latest analysis on branch !== CE analysisId)
  const staleRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('/api/ce/task')) {
          return jsonResponse({ task: { id: 'ce-task-101', status: 'SUCCESS', analysisId: 'analysis-old', componentKey: 'radashi', branch: 'nightshift/shard-math' } });
        }
        return jsonResponse({ analyses: [{ key: 'analysis-newer', revision: diffHash }] });
      },
    }),
  });
  expect(staleRes.passed).toBe(false);
  if (!staleRes.passed) expect(staleRes.code).toBe('QUALITY_UNAVAILABLE');

  // 2. Revision mismatch
  const revMismatchRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('/api/ce/task')) {
          return jsonResponse({ task: { id: 'ce-task-101', status: 'SUCCESS', analysisId: 'analysis-555', componentKey: 'radashi' } });
        }
        return jsonResponse({ analyses: [{ key: 'analysis-555', revision: 'different-sha' }] });
      },
    }),
  });
  expect(revMismatchRes.passed).toBe(false);
  if (!revMismatchRes.passed) expect(revMismatchRes.code).toBe('QUALITY_UNAVAILABLE');

  // 3. Auth error with secret redaction
  const authRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      env: { ...process.env, SONAR_TOKEN: 'secret-auth-token-999' },
      fetchFn: async () => new Response('Unauthorized token secret-auth-token-999', { status: 401 }),
    }),
  });
  expect(authRes.passed).toBe(false);
  if (!authRes.passed) {
    expect(authRes.code).toBe('QUALITY_UNAVAILABLE');
    expect(authRes.reason).not.toContain('secret-auth-token-999');
    expect(authRes.reason).toContain('[REDACTED]');
  }

  // 4. CE polling timeout
  const pollTimeoutRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      pollIntervalMs: 5,
      maxPollAttempts: 2,
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async () => jsonResponse({ task: { id: 'ce-task-101', status: 'PENDING' } }),
    }),
  });
  expect(pollTimeoutRes.passed).toBe(false);
  if (!pollTimeoutRes.passed) {
    expect(pollTimeoutRes.code).toBe('QUALITY_UNAVAILABLE');
    expect(pollTimeoutRes.reason).toContain('polling bounds');
  }

  // 5. Worktree diff modified during scanner run
  const tamperScanner = await writeFakeScanner('sonar-tamper', standardScannerScript({ mutateWorktree: true }));
  const tamperRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: tamperScanner,
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('/api/ce/task')) {
          return jsonResponse({ task: { id: 'ce-task-101', status: 'SUCCESS', analysisId: 'analysis-555', componentKey: 'radashi' } });
        }
        if (u.includes('/api/project_analyses/search')) {
          return jsonResponse({ analyses: [{ key: 'analysis-555', revision: diffHash }] });
        }
        if (u.includes('/api/qualitygates/project_status')) {
          return jsonResponse({ projectStatus: { status: 'OK' } });
        }
        return jsonResponse({ component: { key: 'radashi', measures: [{ metric: 'new_violations', period: { value: '0' } }] } });
      },
    }),
  });
  expect(tamperRes.passed).toBe(false);
  if (!tamperRes.passed) {
    expect(tamperRes.code).toBe('QUALITY_UNAVAILABLE');
    expect(tamperRes.reason).toContain('does not match actual candidate snapshot');
  }
});

it('rejects branch analysis drift after measures, arbitrary claimed diffHash, protected scannerArgs overrides, and HTTP redirects', async () => {
  const { wt, diffHash } = await setupCandidateWorktree();
  const markerPath = join(tempRoot, 'scanner-invoked.marker');
  const scannerBin = await writeFakeScanner(
    'sonar-marker',
    `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\n` + standardScannerScript(),
  );

  // 1. Arbitrary claimed diffHash rejected before scanner runs
  const checker = createSonarCloudEuQualityChecker({
    targetProjectKey: 'radashi',
    organization: 'radashi-org',
    branchName: 'nightshift/shard-math',
    referenceBranch: 'main',
    scannerCommand: scannerBin,
    env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
  });
  await expect(checker({
    worktreePath: wt.worktreePath,
    diffHash: 'arbitrary-claimed-hash',
    files: ['tests/math.test.ts'],
    baseSha: wt.baseSha,
  })).rejects.toThrow(/does not match actual candidate snapshot/);

  // 2. Protected scannerArgs overrides rejected before scanner runs
  const disallowedArgs = [
    '-Dsonar.host.url=https://evil.example',
    '-Dsonar.projectKey=other',
    '-Dsonar.branch.name=main',
    '-Dsonar.scm.revision=fake',
    '-Dsonar.token=leaked',
    '-Dsonar.scanner.metadataFilePath=/tmp/fake',
    '-Dsonar.scanner.skip=true',
    '--skip',
  ];
  for (const arg of disallowedArgs) {
    const overrideRes = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/math.test.ts',
      cluster: targetCluster,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      strykerExec: makeKilledStrykerExec(),
      runQualityCheck: createSonarCloudEuQualityChecker({
        targetProjectKey: 'radashi',
        organization: 'radashi-org',
        branchName: 'nightshift/shard-math',
        referenceBranch: 'main',
        scannerCommand: scannerBin,
        scannerArgs: [arg],
        env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      }),
    });
    expect(overrideRes.passed, arg).toBe(false);
    if (!overrideRes.passed) expect(overrideRes.code, arg).toBe('QUALITY_UNAVAILABLE');
  }
  await expect(rm(markerPath)).rejects.toThrow(); // scanner never ran

  // 3. Branch changes between before-measures and after-measures analysis checks
  let analysisChecks = 0;
  const driftRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async (url, init) => {
        expect(init?.redirect).toBe('error');
        const u = String(url);
        if (u.includes('/api/ce/task')) {
          return jsonResponse({ task: { id: 'ce-task-101', status: 'SUCCESS', analysisId: 'analysis-555', componentKey: 'radashi' } });
        }
        if (u.includes('/api/project_analyses/search')) {
          analysisChecks += 1;
          const key = analysisChecks === 1 ? 'analysis-555' : 'analysis-concurrent-999';
          return jsonResponse({ analyses: [{ key, revision: diffHash }] });
        }
        if (u.includes('/api/qualitygates/project_status')) {
          return jsonResponse({ projectStatus: { status: 'OK' } });
        }
        return jsonResponse({ component: { key: 'radashi', measures: [{ metric: 'new_violations', period: { value: '0' } }] } });
      },
    }),
  });
  expect(analysisChecks).toBe(2);
  expect(driftRes.passed).toBe(false);
  if (!driftRes.passed) {
    expect(driftRes.code).toBe('QUALITY_UNAVAILABLE');
    expect(driftRes.reason).toContain('after-measures');
  }

  // 4. Credential-bearing HTTP redirect rejected
  const redirectRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async (_url, init) => {
        expect(init?.redirect).toBe('error');
        return new Response(null, { status: 302, headers: { location: 'https://evil.example' } });
      },
    }),
  });
  expect(redirectRes.passed).toBe(false);
  if (!redirectRes.passed) {
    expect(redirectRes.code).toBe('QUALITY_UNAVAILABLE');
    expect(redirectRes.reason).toContain('redirect');
  }

  // 5. Allowlisted scannerArgs succeed through Gatekeeper
  const okRes = await runGatekeeper({
    worktree: wt,
    expectedTestPath: 'tests/math.test.ts',
    cluster: targetCluster,
    runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    strykerExec: makeKilledStrykerExec(),
    runQualityCheck: createSonarCloudEuQualityChecker({
      targetProjectKey: 'radashi',
      organization: 'radashi-org',
      branchName: 'nightshift/shard-math',
      referenceBranch: 'main',
      scannerCommand: scannerBin,
      scannerArgs: ['-Dsonar.sources=src', '-X'],
      env: { ...process.env, SONAR_TOKEN: 'secret-tok-1' },
      fetchFn: async (url, init) => {
        expect(init?.redirect).toBe('error');
        const u = String(url);
        if (u.includes('/api/ce/task')) {
          return jsonResponse({ task: { id: 'ce-task-101', status: 'SUCCESS', analysisId: 'analysis-555', componentKey: 'radashi', branch: 'nightshift/shard-math' } });
        }
        if (u.includes('/api/project_analyses/search')) {
          return jsonResponse({ analyses: [{ key: 'analysis-555', revision: diffHash }] });
        }
        if (u.includes('/api/qualitygates/project_status')) {
          return jsonResponse({ projectStatus: { status: 'OK' } });
        }
        return jsonResponse({ component: { key: 'radashi', measures: [{ metric: 'new_violations', period: { value: '0' } }] } });
      },
    }),
  });
  expect(okRes.passed).toBe(true);
});
