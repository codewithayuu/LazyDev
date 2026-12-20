import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOPSY_HTML_TEMPLATE,
  MAX_AUTOPSY_TEMPLATE_BYTES,
  buildAutopsySummary,
  renderAutopsyHtml,
  sanitizeSafeUrl,
  writeAutopsyHtml,
} from '../src/delivery/autopsy.js';
import {
  buildDraftPrMarkdown,
  deliverDraftPr,
  remoteMatchesOwnerRepo,
  type OctokitClient,
  type OctokitPullSummary,
} from '../src/delivery/draftPr.js';
import { resolveVerifiedPromotion } from '../src/delivery/verifiedPromotion.js';
import { CheckpointStore } from '../src/state/checkpoint.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('M6 autopsy HTML & Draft PR delivery', () => {
  let tempRoot: string;
  let runsRoot: string;
  const runId = 'run-m6-unit';
  let runDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-m6-unit-'));
    runsRoot = join(tempRoot, 'runs');
    runDir = join(runsRoot, runId);
    await mkdir(runDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('keeps the static HTML+SVG template under 8KB and sanitizes unsafe URLs', () => {
    expect(Buffer.byteLength(AUTOPSY_HTML_TEMPLATE, 'utf8')).toBeLessThan(MAX_AUTOPSY_TEMPLATE_BYTES);
    expect(AUTOPSY_HTML_TEMPLATE).toContain('{{TIMELINE_SVG}}');
    expect(sanitizeSafeUrl('https://github.com/org/repo/pull/1')).toBe('https://github.com/org/repo/pull/1');
    expect(sanitizeSafeUrl('http://localhost:3000/test')).toBe('http://localhost:3000/test');
    expect(sanitizeSafeUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeSafeUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(sanitizeSafeUrl('vbscript:msgbox(1)')).toBeUndefined();
    expect(sanitizeSafeUrl('   ')).toBeUndefined();
  });

  it('builds honest autopsy summary and atomic HTML with receipt, timeline, redline, and expandable evidence', async () => {
    const store = new CheckpointStore(join(runDir, 'nightshift-state.json'));
    await store.loadOrInit(['src/a.ts', 'src/b.ts'], { repoPath: '/tmp/disposable-repo' });
    await store.transition('src/a.ts', 'SCANNED', {
      surgeonState: {
        totalCostUsdMicros: 25_000,
        clusters: {
          c1: {
            attemptRecords: [
              { attempt: 1, gateCode: 'FLAKE_DETECTED', stopReason: 'Flaky test with token=SECRET_TOKEN_123' },
            ],
          },
        },
      },
    });
    await store.transition('src/a.ts', 'TRIAGED');
    await store.transition('src/a.ts', 'PATCHING');
    await store.transition('src/a.ts', 'VERIFIED', { commitSha: 'abcdef1234567890' });
    await store.transition('src/b.ts', 'SCANNED');
    await store.transition('src/b.ts', 'DEFERRED_TO_HUMAN', { lastError: 'Unreachable export' });

    const verificationPayload = {
      version: 1,
      runId,
      updatedAt: '2026-12-20T01:00:00.000Z',
      shards: {
        'src/a.ts': {
          c1: {
            shardId: 'src/a.ts',
            clusterKey: 'c1',
            diffHash: 'hash1',
            candidateCommitSha: 'abcdef1234567890',
            candidateTreeSha: 'tree123',
            baseSha: 'base123',
            branchName: 'nightshift/mutants-killed',
            expectedTestPath: 'tests/a.test.ts',
            executionBoundary: 'simulated',
            cleanHeadVitest: { passed: true, summary: 'ok' },
            flakeRuns: [
              { run: 1, seed: 42, passed: true },
              { run: 2, seed: 42, passed: true },
            ],
            testToMutant: [
              {
                mutantId: 'm1',
                mutatorName: 'ArithmeticOperator',
                line: 10,
                replacement: 'a - b',
                status: 'Killed',
                killedByTests: ['adds two numbers'],
              },
            ],
            testToCommit: [
              { commitSha: '1122334455', commitSubject: 'fix: overflow', testNames: ['adds two numbers'] },
            ],
            afterTouchedFileScore: {
              filePath: 'src/a.ts',
              total: 5,
              killed: 5,
              survived: 0,
              timeout: 0,
              noCoverage: 0,
              compileError: 0,
              ignored: 0,
              mutationScore: 100,
            },
            blindHoldoutKillRate: 100,
            blindHoldoutTotal: 2,
            blindHoldoutKilled: 2,
            finalUnseenEvaluated: true,
            finalUnseenKillRate: 100,
            finalUnseenTotal: 1,
            finalUnseenKilled: 1,
            historicalBugsCaught: 1,
            historicalAssertionRegressions: 0,
            sonar: {
              projectKey: 'org_proj',
              branchName: 'nightshift/mutants-killed',
              analysisId: 'AX-999',
              revision: 'abcdef12',
              qualityGateStatus: 'OK',
              newIssues: 0,
              newHotspots: 0,
              issues: [],
              hotspots: [],
              summary: 'OK',
            },
            verifiedAt: '2026-12-20T01:00:00.000Z',
          },
        },
      },
    };
    const verRaw = JSON.stringify(verificationPayload);
    await writeFile(join(runDir, 'verification-evidence.json'), verRaw, 'utf8');
    await store.recordVerificationRef({
      path: join(runDir, 'verification-evidence.json'),
      sha256: sha256(verRaw),
      bytes: Buffer.byteLength(verRaw, 'utf8'),
    });

    await writeFile(
      join(runDir, 'caught_cheats.json'),
      JSON.stringify([
        {
          timestamp: '2026-12-20T00:30:00.000Z',
          shardId: 'src/a.ts',
          patchHash: 'ph1',
          ruleId: 'TEST_ONLY_SKIP',
          evidenceSnippet: 'it.skip',
          reason: 'Attempted to skip test with SONAR_TOKEN=SECRET_TOKEN_123',
        },
      ]),
      'utf8',
    );
    await writeFile(
      join(runDir, 'spec_questions.json'),
      JSON.stringify({
        version: 1,
        specQuestions: [
          { id: 'sq-1', file: 'src/b.ts', question: 'Should NaN throw?', resolved: false },
        ],
      }),
      'utf8',
    );
    await writeFile(
      join(runDir, 'skipped.json'),
      JSON.stringify({
        version: 1,
        skipped: [{ file: 'src/c.ts', reasonCode: 'UNREACHABLE', reason: 'Dead export' }],
      }),
      'utf8',
    );
    await writeFile(
      join(runDir, 'night-shift.log'),
      `${JSON.stringify({ timestamp: '2026-12-20T00:10:00.000Z', level: 'WARN', event: 'sigkill-recovery', message: 'Resumed after SIGKILL' })}\n`,
      'utf8',
    );

    const env = { SONAR_TOKEN: 'SECRET_TOKEN_123' } as NodeJS.ProcessEnv;
    const written = await writeAutopsyHtml({ runId, runsRoot, env });

    expect(written.ref.sha256).toBe(sha256(written.html));
    expect(written.summary.receipt.devKills).toBe(1);
    expect(written.summary.receipt.blindHoldoutPercent).toBe(100);
    expect(written.summary.receipt.historicalBugsCaught).toBe(1);
    expect(written.summary.receipt.cheatsBlocked).toBe(1);
    expect(written.summary.receipt.costUsd).toBeCloseTo(0.025, 5);
    expect(written.summary.receipt.sonarQualityGate).toBe('OK');
    expect(written.summary.timeline.shiftCount).toBe(2);
    expect(written.summary.timeline.sigkillPins).toHaveLength(1);
    expect(written.summary.timeline.cheatPins).toHaveLength(1);
    expect(written.summary.timeline.tombstonesBypassed).toHaveLength(1);
    expect(written.summary.whatWentWrong.flakes).toHaveLength(1);
    expect(written.summary.whatWentWrong.unresolvedSpecQuestions).toHaveLength(1);
    expect(written.html).not.toContain('SECRET_TOKEN_123');
    expect(written.html).toContain('<svg');
    expect(written.html).toContain('<details>');
    expect(written.html).toContain('night-shift-autopsy-summary');

    const diskHtml = await readFile(written.htmlPath, 'utf8');
    expect(diskHtml).toBe(written.html);
  });

  it('delivers ONE Draft PR idempotently via injectable Octokit and never auto-merges', async () => {
    const summary = await buildAutopsySummary({ runId, runsRoot });
    summary.receipt.devKills = 2;
    summary.evidence.acceptedTests.push({
      shardId: 'src/a.ts',
      testPath: 'tests/a.test.ts',
      commitSha: 'abcdef123456',
      devMutantsKilled: [{ id: 'm1', mutatorName: 'Bool', line: 1, killedByTests: ['t1'] }],
      holdoutKilled: 1,
      holdoutTotal: 1,
      historicalCommits: [],
    });

    const headSha = 'a'.repeat(40);
    const openPrs: OctokitPullSummary[] = [];
    const listSpy = vi.fn(async () => ({ data: openPrs }));
    const createSpy = vi.fn(async (params: { title: string; head: string; base: string; body: string; draft: boolean }) => {
      expect(params.draft).toBe(true);
      const created: OctokitPullSummary = {
        number: 42,
        html_url: 'https://github.com/org/repo/pull/42',
        state: 'open',
        draft: true,
        head: { ref: params.head, sha: headSha, repo: { owner: { login: 'org' } } },
        base: { ref: params.base, repo: { owner: { login: 'org' } } },
      };
      openPrs.push(created);
      return { data: created };
    });
    const updateSpy = vi.fn(async (params: { pull_number: number }) => ({
      data: {
        number: params.pull_number,
        html_url: 'https://github.com/org/repo/pull/42',
        state: 'open',
        draft: true,
        head: { ref: 'nightshift/mutants-killed', sha: headSha, repo: { owner: { login: 'org' } } },
        base: { ref: 'main', repo: { owner: { login: 'org' } } },
      },
    }));

    const octokit: OctokitClient = {
      rest: { pulls: { list: listSpy, create: createSpy, update: updateSpy } },
    };

    const first = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.action).toBe('created');
      expect(first.prNumber).toBe(42);
      expect(first.headSha).toBe(headSha);
    }
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Second call with existingDraftPrRef skips duplicate API call.
    const skipped = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit,
      existingDraftPrRef: first.ok ? first.ref : undefined,
    });
    expect(skipped.ok).toBe(true);
    if (skipped.ok) {
      expect(skipped.action).toBe('skipped_idempotent');
    }
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(0);

    // Changed evidence invalidates cache and updates existing Draft PR.
    summary.receipt.devKills = 3;
    const updatedEvidence = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit,
      existingDraftPrRef: first.ok ? first.ref : undefined,
    });
    expect(updatedEvidence.ok).toBe(true);
    if (updatedEvidence.ok) {
      expect(updatedEvidence.action).toBe('updated');
    }
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Call without cached ref updates the single existing open PR instead of creating a second one.
    const updated = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit,
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.action).toBe('updated');
    }
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(2);
  });

  it('refuses non-draft PRs, wrong-base PRs, wrong owner, and wrong head SHA in Octokit responses', async () => {
    const summary = await buildAutopsySummary({ runId, runsRoot });
    summary.receipt.devKills = 1;
    const headSha = 'b'.repeat(40);

    // Existing open non-draft PR must never be updated or labeled as draft.
    const nonDraftUpdate = vi.fn();
    const nonDraftRes = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit: {
        rest: {
          pulls: {
            list: vi.fn(async () => ({
              data: [{
                number: 9,
                html_url: 'https://github.com/org/repo/pull/9',
                state: 'open',
                draft: false,
                head: { ref: 'nightshift/mutants-killed', sha: headSha, repo: { owner: { login: 'org' } } },
                base: { ref: 'main', repo: { owner: { login: 'org' } } },
              }],
            })),
            create: vi.fn(),
            update: nonDraftUpdate,
          },
        },
      },
    });
    expect(nonDraftRes.ok).toBe(false);
    expect(nonDraftUpdate).not.toHaveBeenCalled();

    // Wrong-base PR returned by list is never updated; create must still return base=main & draft=true.
    const wrongBaseUpdate = vi.fn();
    const wrongBaseCreate = vi.fn(async () => ({
      data: {
        number: 10,
        html_url: 'https://github.com/org/repo/pull/10',
        state: 'open',
        draft: true,
        head: { ref: 'nightshift/mutants-killed', sha: headSha, repo: { owner: { login: 'org' } } },
        base: { ref: 'develop', repo: { owner: { login: 'org' } } },
      },
    }));
    const wrongBaseRes = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit: {
        rest: {
          pulls: {
            list: vi.fn(async () => ({
              data: [{
                number: 8,
                html_url: 'https://github.com/org/repo/pull/8',
                state: 'open',
                draft: true,
                head: { ref: 'nightshift/mutants-killed', sha: headSha, repo: { owner: { login: 'org' } } },
                base: { ref: 'develop', repo: { owner: { login: 'org' } } },
              }],
            })),
            create: wrongBaseCreate,
            update: wrongBaseUpdate,
          },
        },
      },
    });
    expect(wrongBaseUpdate).not.toHaveBeenCalled();
    expect(wrongBaseRes.ok).toBe(false);

    // Wrong owner in response is rejected.
    const wrongOwnerRes = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit: {
        rest: {
          pulls: {
            list: vi.fn(async () => ({ data: [] })),
            create: vi.fn(async () => ({
              data: {
                number: 11,
                html_url: 'https://github.com/other/repo/pull/11',
                state: 'open',
                draft: true,
                head: { ref: 'nightshift/mutants-killed', sha: headSha, repo: { owner: { login: 'other' } } },
                base: { ref: 'main', repo: { owner: { login: 'other' } } },
              },
            })),
            update: vi.fn(),
          },
        },
      },
    });
    expect(wrongOwnerRes.ok).toBe(false);

    // Wrong head SHA in response is rejected.
    const wrongShaRes = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: headSha,
      summary,
      octokit: {
        rest: {
          pulls: {
            list: vi.fn(async () => ({ data: [] })),
            create: vi.fn(async () => ({
              data: {
                number: 12,
                html_url: 'https://github.com/org/repo/pull/12',
                state: 'open',
                draft: true,
                head: { ref: 'nightshift/mutants-killed', sha: 'c'.repeat(40), repo: { owner: { login: 'org' } } },
                base: { ref: 'main', repo: { owner: { login: 'org' } } },
              },
            })),
            update: vi.fn(),
          },
        },
      },
    });
    expect(wrongShaRes.ok).toBe(false);
  });

  it('builds Markdown links to runs/<runId>/ evidence with configurable evidence base', async () => {
    const summary = await buildAutopsySummary({ runId, runsRoot });
    const defaultMd = buildDraftPrMarkdown(summary, {
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
    });
    expect(defaultMd).toContain('[Autopsy HTML](runs/run-m6-unit/night-shift-autopsy.html)');
    expect(defaultMd).toContain('[Verification Evidence](runs/run-m6-unit/verification-evidence.json)');

    const customMd = buildDraftPrMarkdown(summary, {
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      evidenceBaseUrl: 'https://ci.example.com/artifacts/',
    });
    expect(customMd).toContain('[Autopsy HTML](https://ci.example.com/artifacts/runs/run-m6-unit/night-shift-autopsy.html)');

    const unsafeMd = buildDraftPrMarkdown(summary, {
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      evidenceBaseUrl: 'javascript:alert(1)',
    });
    expect(unsafeMd).not.toContain('javascript:');
    expect(unsafeMd).toContain('[Autopsy HTML](runs/run-m6-unit/night-shift-autopsy.html)');
  });

  it('verifies and fast-forward publishes exact feature branch to disposable bare Git remote only on opt-in', async () => {
    expect(remoteMatchesOwnerRepo('https://github.com/acme/demo.git', 'acme', 'demo')).toBe(true);
    expect(remoteMatchesOwnerRepo('git@github.com:acme/demo.git', 'acme', 'demo')).toBe(true);
    expect(remoteMatchesOwnerRepo('/tmp/other/repo.git', 'acme', 'demo')).toBe(false);

    const bareDir = join(tempRoot, 'acme', 'demo.git');
    const repoDir = join(tempRoot, 'work');
    await mkdir(bareDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await git(bareDir, ['init', '--bare']);
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Tester']);
    await git(repoDir, ['config', 'user.email', 'test@nightshift.local']);
    await writeFile(join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init main']);
    await git(repoDir, ['remote', 'add', 'origin', bareDir]);
    await git(repoDir, ['push', '-u', 'origin', 'main']);
    const mainShaBefore = await git(repoDir, ['rev-parse', 'refs/heads/main']);

    await git(repoDir, ['checkout', '-b', 'nightshift/mutants-killed']);
    await writeFile(join(repoDir, 'a.test.ts'), 'export const t = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'test: kill mutant']);
    const featureSha = await git(repoDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed']);

    const summary = await buildAutopsySummary({ runId, runsRoot });
    summary.receipt.devKills = 1;

    const octokit: OctokitClient = {
      rest: {
        pulls: {
          list: vi.fn(async () => ({ data: [] })),
          create: vi.fn(async (params) => ({
            data: {
              number: 55,
              html_url: 'https://github.com/acme/demo/pull/55',
              state: 'open',
              draft: true,
              head: { ref: params.head, sha: featureSha, repo: { owner: { login: 'acme' } } },
              base: { ref: params.base, repo: { owner: { login: 'acme' } } },
            },
          })),
          update: vi.fn(),
        },
      },
    };

    // Without publishFeatureBranch opt-in, missing remote branch is refused.
    const noOptIn = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: featureSha,
      summary,
      octokit,
    });
    expect(noOptIn.ok).toBe(false);

    // Mismatched owner/repo vs configured remote is refused even with opt-in.
    const wrongRemote = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'other-org',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: featureSha,
      publishFeatureBranch: true,
      summary,
      octokit,
    });
    expect(wrongRemote.ok).toBe(false);

    // With opt-in and matching remote, fast-forward pushes exact SHA and creates Draft PR.
    const published = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: featureSha,
      publishFeatureBranch: true,
      summary,
      octokit,
    });
    expect(published.ok).toBe(true);
    if (published.ok) {
      expect(published.headSha).toBe(featureSha);
    }
    const bareFeatureSha = await git(bareDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed']);
    expect(bareFeatureSha).toBe(featureSha);
    expect(await git(repoDir, ['rev-parse', 'refs/heads/main'])).toBe(mainShaBefore);

    // Diverged remote branch (non-fast-forward) must be refused (never force-pushed).
    await git(repoDir, ['reset', '--hard', mainShaBefore]);
    await writeFile(join(repoDir, 'b.test.ts'), 'export const t2 = 2;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'diverged commit']);
    const divergedSha = await git(repoDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed']);
    const diverged = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: divergedSha,
      publishFeatureBranch: true,
      summary,
      octokit,
    });
    expect(diverged.ok).toBe(false);
    expect(await git(bareDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed'])).toBe(featureSha);
  });

  it('rejects invalid feature branches, empty work, missing token, and redacts API errors', async () => {
    const emptySummary = await buildAutopsySummary({ runId, runsRoot });
    const validSha = 'c'.repeat(40);
    const badBranch = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'main',
      expectedHeadSha: validSha,
      summary: emptySummary,
    });
    expect(badBranch.ok).toBe(false);

    const noWork = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      expectedHeadSha: validSha,
      summary: emptySummary,
    });
    expect(noWork.ok).toBe(false);

    emptySummary.receipt.devKills = 1;
    const noToken = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      expectedHeadSha: validSha,
      summary: emptySummary,
      env: {},
    });
    expect(noToken.ok).toBe(false);

    const failFetch = await deliverDraftPr({
      runId,
      runsRoot,
      owner: 'org',
      repo: 'repo',
      headBranch: 'nightshift/mutants-killed',
      expectedHeadSha: validSha,
      summary: emptySummary,
      githubToken: 'ghp_SUPERSECRET_TOKEN',
      fetchFn: vi.fn(async () => new Response('bad token ghp_SUPERSECRET_TOKEN', { status: 401 })) as unknown as typeof fetch,
      env: { GITHUB_TOKEN: 'ghp_SUPERSECRET_TOKEN' },
    });
    expect(failFetch.ok).toBe(false);
    if (!failFetch.ok) {
      expect(failFetch.error).not.toContain('ghp_SUPERSECRET_TOKEN');
    }

    const html = renderAutopsyHtml(emptySummary);
    expect(html).toContain('Night Shift Autopsy');
  });

  it('fails closed before cache/push/PR on missing expectedHeadSha, wrong integration branch, mismatched pushurl, and mismatched existing PR SHA', async () => {
    const bareDir = join(tempRoot, 'acme', 'demo.git');
    const repoDir = join(tempRoot, 'work-sec');
    await mkdir(bareDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await git(bareDir, ['init', '--bare']);
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Tester']);
    await git(repoDir, ['config', 'user.email', 'test@nightshift.local']);
    await writeFile(join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init main']);
    await git(repoDir, ['remote', 'add', 'origin', bareDir]);
    await git(repoDir, ['push', '-u', 'origin', 'main']);
    await git(repoDir, ['checkout', '-b', 'nightshift/mutants-killed']);
    await writeFile(join(repoDir, 'a.test.ts'), 'export const t = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'verified']);
    const verifiedSha = await git(repoDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed']);

    const summary = await buildAutopsySummary({ runId, runsRoot });
    summary.receipt.devKills = 1;

    const listSpy = vi.fn(async () => ({ data: [] as OctokitPullSummary[] }));
    const createSpy = vi.fn(async () => ({
      data: {
        number: 99,
        html_url: 'https://github.com/acme/demo/pull/99',
        state: 'open',
        draft: true,
        head: { ref: 'nightshift/mutants-killed', sha: verifiedSha, repo: { owner: { login: 'acme' } } },
        base: { ref: 'main', repo: { owner: { login: 'acme' } } },
      },
    }));
    const updateSpy = vi.fn();
    const octokit: OctokitClient = {
      rest: { pulls: { list: listSpy, create: createSpy, update: updateSpy } },
    };

    const first = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: verifiedSha,
      publishFeatureBranch: true,
      summary,
      octokit,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    listSpy.mockClear();
    createSpy.mockClear();
    updateSpy.mockClear();

    // Missing expectedHeadSha must fail closed before cache or PR API.
    const missingSha = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      existingDraftPrRef: first.ref,
      summary,
      octokit,
    });
    expect(missingSha.ok).toBe(false);
    expect(listSpy).not.toHaveBeenCalled();

    // Wrong integration branch must fail closed before cache or PR API.
    const wrongBranch = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/other-branch',
      baseBranch: 'main',
      expectedHeadSha: verifiedSha,
      existingDraftPrRef: first.ref,
      summary,
      octokit,
    });
    expect(wrongBranch.ok).toBe(false);
    expect(listSpy).not.toHaveBeenCalled();

    // Mismatched pushurl with embedded credentials must fail closed and never leak credentials.
    await git(repoDir, ['remote', 'set-url', '--push', 'origin', 'https://bot:SECRET_PUSH_PASS@github.com/evil/repo.git']);
    const badPushUrl = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: verifiedSha,
      publishFeatureBranch: true,
      summary,
      octokit,
    });
    expect(badPushUrl.ok).toBe(false);
    if (!badPushUrl.ok) {
      expect(badPushUrl.error).not.toContain('SECRET_PUSH_PASS');
    }
    expect(listSpy).not.toHaveBeenCalled();

    // Restore valid pushurl and verify existing PR with mismatched head SHA is rejected BEFORE pulls.update.
    await git(repoDir, ['remote', 'set-url', '--push', 'origin', bareDir]);
    const staleSha = 'd'.repeat(40);
    const mismatchUpdateSpy = vi.fn();
    const mismatchPr = await deliverDraftPr({
      runId,
      runsRoot,
      repoPath: repoDir,
      owner: 'acme',
      repo: 'demo',
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      expectedHeadSha: verifiedSha,
      summary,
      octokit: {
        rest: {
          pulls: {
            list: vi.fn(async () => ({
              data: [{
                number: 99,
                html_url: 'https://github.com/acme/demo/pull/99',
                state: 'open',
                draft: true,
                head: { ref: 'nightshift/mutants-killed', sha: staleSha, repo: { owner: { login: 'acme' } } },
                base: { ref: 'main', repo: { owner: { login: 'acme' } } },
              }],
            })),
            create: vi.fn(),
            update: mismatchUpdateSpy,
          },
        },
      },
    });
    expect(mismatchPr.ok).toBe(false);
    expect(mismatchUpdateSpy).not.toHaveBeenCalled();
  });

  it('derives exact last verified promoted commit SHA from checkpoint and M5 evidence and fails closed on tampering', async () => {
    const repoDir = join(tempRoot, 'promo-repo');
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Tester']);
    await git(repoDir, ['config', 'user.email', 'test@nightshift.local']);
    await writeFile(join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    await git(repoDir, ['checkout', '-b', 'nightshift/mutants-killed']);
    await writeFile(join(repoDir, 's1.test.ts'), 'export const t1 = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 's1']);
    const sha1 = await git(repoDir, ['rev-parse', 'HEAD']);
    await writeFile(join(repoDir, 's2.test.ts'), 'export const t2 = 2;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 's2']);
    const sha2 = await git(repoDir, ['rev-parse', 'HEAD']);

    const store = new CheckpointStore(join(runsRoot, runId, 'nightshift-state.json'));
    await store.loadOrInit(['src/s1.ts', 'src/s2.ts'], { repoPath: repoDir });
    await store.transition('src/s1.ts', 'SCANNED');
    await store.transition('src/s1.ts', 'TRIAGED');
    await store.transition('src/s1.ts', 'PATCHING');
    await store.transition('src/s1.ts', 'VERIFIED', { commitSha: sha1 });
    await store.transition('src/s2.ts', 'SCANNED');
    await store.transition('src/s2.ts', 'TRIAGED');
    await store.transition('src/s2.ts', 'PATCHING');
    await store.transition('src/s2.ts', 'VERIFIED', { commitSha: sha2 });

    const evPath = join(runsRoot, runId, 'verification-evidence.json');
    const evRaw = JSON.stringify({
      version: 1,
      runId,
      updatedAt: '2026-12-20T00:02:00.000Z',
      shards: {
        'src/s1.ts': { c1: { candidateCommitSha: sha1, verifiedAt: '2026-12-20T00:01:00.000Z' } },
        'src/s2.ts': { c1: { candidateCommitSha: sha2, verifiedAt: '2026-12-20T00:02:00.000Z' } },
      },
    });
    await writeFile(evPath, evRaw, 'utf8');
    await store.recordVerificationRef({
      path: evPath,
      sha256: sha256(evRaw),
      bytes: Buffer.byteLength(evRaw, 'utf8'),
    });

    const cp = (await store.load())!;
    const resolved = await resolveVerifiedPromotion({ checkpoint: cp, runId, repoPath: repoDir });
    expect(resolved).toEqual({
      integrationBranch: 'nightshift/mutants-killed',
      expectedHeadSha: sha2,
    });

    await expect(
      resolveVerifiedPromotion({
        checkpoint: cp,
        runId,
        repoPath: repoDir,
        requestedFeatureBranch: 'main',
      }),
    ).rejects.toThrow(/does not match verified integration branch/);

    await writeFile(evPath, `${evRaw} `, 'utf8');
    await expect(
      resolveVerifiedPromotion({ checkpoint: cp, runId, repoPath: repoDir }),
    ).rejects.toThrow(/byte size mismatch|SHA-256 mismatch/);
  });
});
