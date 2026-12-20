import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, type CliIO } from '../src/cli.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);
import { buildMorningReportData, type NightshiftCheckpoint } from '../src/report/evidence.js';
import {
  buildPrTitle,
  openDraftPr,
  renderPrSummaryMarkdown,
  sendWebhookDigest,
} from '../src/report/prSummary.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';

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

describe('prSummary, --open-draft-pr, and --webhook-url', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nightshift-pr-summary-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function sampleCheckpoint(repoPath: string): NightshiftCheckpoint {
    return {
      version: 1,
      repoPath,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T01:00:00.000Z',
      shards: {
        'src/array/alphabetical.ts': {
          id: 'src/array/alphabetical.ts',
          state: 'VERIFIED',
          clusters: [],
          attempts: 1,
          commitSha: 'abc1234',
          statusCounts: { total: 10, killed: 8, survived: 2, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:30:00.000Z',
          surgeonState: {
            clusters: {
              c1: {
                clusterKey: 'c1',
                testPath: 'tests/array/alphabetical.test.ts',
                attempts: 1,
                verified: true,
                commitSha: 'abc1234',
                verifiedEvidence: {
                  killedMutants: [{ id: 'm1', mutatorName: 'EqualityOperator', line: 10, replacement: 'a <= b' }],
                  vitestSummary: '10 passed',
                  qualityGatePassed: true,
                  qualityGateSummary: 'PASSED',
                  diffHash: 'sha256:1',
                },
              },
            },
          },
        },
        'src/string/camel.ts': {
          id: 'src/string/camel.ts',
          state: 'DEFERRED_TO_HUMAN',
          clusters: [],
          attempts: 2,
          lastError: 'MAX_RETRIES_EXCEEDED',
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:45:00.000Z',
        },
      },
    };
  }

  it('renders GitHub-ready pr-summary.md with verified commits, module breakdown, and deferred items', () => {
    const data = buildMorningReportData({
      checkpoint: sampleCheckpoint('/tmp/radashi'),
      now: () => new Date('2026-12-17T06:00:00.000Z'),
    });

    const title = buildPrTitle(data);
    expect(title).toContain('kill 1 surviving mutants across 1 verified shards');

    const md = renderPrSummaryMarkdown(data);
    expect(md).toContain(`# ${title}`);
    expect(md).toContain('## Verified Commits on `nightshift/mutants-killed`');
    expect(md).toContain('`src/array/alphabetical.ts`');
    expect(md).toContain('## Module Breakdown');
    expect(md).toContain('`src/array`');
    expect(md).toContain('## Deferred / Needs Human Attention');
    expect(md).toContain('`src/string/camel.ts`');
    expect(md).toContain('## Quality-Gate Proof');
  });

  it('handles openDraftPr success and graceful failure when gh is missing/unauthenticated', async () => {
    const okExec = vi.fn(async () => ({
      stdout: 'https://github.com/org/repo/pull/42\n',
      stderr: '',
    }));
    const okRes = await openDraftPr({
      repoPath: tempDir,
      headBranch: 'nightshift/mutants-killed',
      baseBranch: 'main',
      title: 'chore(tests): kill mutants',
      bodyFilePath: join(tempDir, 'pr-summary.md'),
      execFn: okExec,
    });
    expect(okRes).toEqual({ ok: true, url: 'https://github.com/org/repo/pull/42' });
    expect(okExec).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['pr', 'create', '--draft', '--head', 'nightshift/mutants-killed', '--base', 'main']),
      expect.objectContaining({ cwd: tempDir }),
    );

    const failExec = vi.fn(async () => {
      throw new Error('gh: command not found token=secret-gh-123');
    });
    const failRes = await openDraftPr({
      repoPath: tempDir,
      headBranch: 'nightshift/mutants-killed',
      title: 'chore(tests): kill mutants',
      bodyFilePath: join(tempDir, 'pr-summary.md'),
      execFn: failExec,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).not.toContain('secret-gh-123');
    expect(failRes.error).toContain('[REDACTED]');
  });

  it('sends Slack/Discord-compatible webhook digest and handles network/HTTP failures gracefully', async () => {
    const data = buildMorningReportData({ checkpoint: sampleCheckpoint('/tmp/radashi') });

    const okFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const okRes = await sendWebhookDigest({
      webhookUrl: 'https://discord.com/api/webhooks/123/abc',
      data,
      fetchFn: okFetch as unknown as typeof fetch,
    });
    expect(okRes).toEqual({ ok: true, status: 204 });
    expect(okFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse((okFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as {
      content: string;
      text: string;
    };
    expect(body.content).toContain('Stryker Nightshift');
    expect(body.text).toBe(body.content);

    const httpFailFetch = vi.fn(async () => new Response('bad', { status: 500 }));
    const httpFailRes = await sendWebhookDigest({
      webhookUrl: 'https://hooks.slack.com/services/T/B/X',
      data,
      fetchFn: httpFailFetch as unknown as typeof fetch,
    });
    expect(httpFailRes).toEqual({ ok: false, status: 500, error: 'Webhook returned HTTP 500' });

    const netFailFetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED Bearer super-secret-jwt');
    });
    const netFailRes = await sendWebhookDigest({
      webhookUrl: 'https://hooks.slack.com/services/T/B/X',
      data,
      fetchFn: netFailFetch as unknown as typeof fetch,
    });
    expect(netFailRes.ok).toBe(false);
    expect(netFailRes.error).not.toContain('super-secret-jwt');
  });

  it('writes pr-summary.md during --report CLI mode and validates --webhook-url', async () => {
    const statePath = join(tempDir, 'state.json');
    const logPath = join(tempDir, 'runs', 'night-shift.log');
    const mdPath = join(tempDir, 'runs', 'morning-report.md');
    const htmlPath = join(tempDir, 'runs', 'morning-report.html');
    const prPath = join(tempDir, 'runs', 'pr-summary.md');

    await writeFile(statePath, JSON.stringify(sampleCheckpoint(tempDir)), 'utf8');
    const store = new CheckpointStore(statePath);
    const logger = new Logger({ path: logPath });

    const { io, stdout } = makeMemoryIO();
    const code = await runCli(['--report', '--repo', tempDir], io, {
      store,
      logger,
      reportMarkdownPath: mdPath,
      reportHtmlPath: htmlPath,
      reportPrSummaryPath: prPath,
    });
    expect(code).toBe(0);
    expect(stdout()).toContain(`PR summary (Markdown): ${prPath}`);
    const prContent = await readFile(prPath, 'utf8');
    expect(prContent).toContain('src/array/alphabetical.ts');

    const badIo = makeMemoryIO();
    const badCode = await runCli(['--shift', '--webhook-url', 'ftp://invalid.local'], badIo.io);
    expect(badCode).toBe(2);
    expect(badIo.stderr()).toContain('--webhook-url must be a valid http(s) URL');
  });

  it('executes --open-draft-pr, --webhook-url, and --quiet during --shift without crashing on delivery errors', async () => {
    const repoDir = join(tempDir, 'repo');
    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(join(repoDir, 'tests'), { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
    await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'test-repo', private: true, scripts: { test: 'vitest run' } }), 'utf8');
    await writeFile(join(repoDir, 'src/a.ts'), 'export const a = (x: number) => (x > 0 ? x + 1 : 0);\n', 'utf8');
    await writeFile(join(repoDir, 'tests/a.test.ts'), 'import { expect, it } from "vitest"; it("base", () => expect(1).toBe(1));\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const fakeBinDir = join(tempDir, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeTirion = join(fakeBinDir, 'tirion');
    await writeFile(fakeTirion, '#!/usr/bin/env node\nconsole.log("tirion 0.5.0");\n', 'utf8');
    await chmod(fakeTirion, 0o755);
    const fakePnpm = join(fakeBinDir, 'pnpm');
    await writeFile(fakePnpm, '#!/usr/bin/env node\nconsole.log("10.0.0");\n', 'utf8');
    await chmod(fakePnpm, 0o755);
    await mkdir(join(repoDir, 'node_modules/.bin'), { recursive: true });
    await writeFile(join(repoDir, 'node_modules/.bin/stryker'), '#!/usr/bin/env node\n', 'utf8');
    await chmod(join(repoDir, 'node_modules/.bin/stryker'), 0o755);
    await writeFile(join(repoDir, 'node_modules/.bin/vitest'), '#!/usr/bin/env node\n', 'utf8');
    await chmod(join(repoDir, 'node_modules/.bin/vitest'), 0o755);

    const fakeQuality = join(fakeBinDir, 'quality-sim');
    await writeFile(fakeQuality, '#!/usr/bin/env node\nconsole.log("{}");\n', 'utf8');
    await chmod(fakeQuality, 0o755);

    const makeStrykerExec = (status: 'Survived' | 'Killed'): StrykerExec => async (_cmd, _args, opts) => {
      const cwd = opts?.cwd ?? repoDir;
      const reportPath = join(cwd, 'reports/mutation/mutation.json');
      await mkdir(join(cwd, 'reports/mutation'), { recursive: true });
      const report = {
        schemaVersion: '1.0',
        files: {
          'src/a.ts': {
            source: 'export const a = (x: number) => (x > 0 ? x + 1 : 0);\n',
            mutants: [
              {
                id: 'm1',
                mutatorName: 'ArithmeticOperator',
                replacement: 'x - 1',
                status,
                location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
              },
            ],
          },
        },
      };
      await writeFile(reportPath, JSON.stringify(report), 'utf8');
      const future = new Date(Date.now() + 2000);
      await utimes(reportPath, future, future);
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const runWorker: typeof runTirionWorker = async (opts) => {
      const testFile = join(opts.worktree.worktreePath, 'tests/a.test.ts');
      const existing = await readFile(testFile, 'utf8');
      await writeFile(testFile, existing + 'it("kills", () => expect(Number("2")).toBe(2));\n', 'utf8');
      return {
        attempt: opts.attempt,
        sessionId: 'sess_cli_1',
        outcomeStatus: 'completed',
        observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna', reasoningEffort: 'high' },
        finalText: 'added test',
        verified: false,
        usage: { status: 'measured', inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, estimatedUsdMicros: 500 },
        worktreePath: opts.worktree.worktreePath,
        args: [],
      };
    };

    const store = new CheckpointStore(join(tempDir, 'state.json'));
    const logger = new Logger({ path: join(tempDir, 'runs/night-shift.log') });
    const execGhFn = vi.fn(async () => ({ stdout: 'https://github.com/org/repo/pull/99\n', stderr: '' }));
    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
    const { io, stdout, stderr } = makeMemoryIO();

    const code = await runCli(
      [
        '--shift',
        '--repo',
        repoDir,
        '--quality',
        'external',
        '--quality-cmd',
        fakeQuality,
        '--target-project',
        'demo-target',
        '--no-final-rescan',
        '--open-draft-pr',
        '--webhook-url',
        'https://hooks.example.test/digest',
        '--quiet',
      ],
      io,
      {
        store,
        logger,
        pnpmBin: fakePnpm,
        tirionBin: fakeTirion,
        execGhFn,
        fetchFn: fetchFn as unknown as typeof fetch,
        reportMarkdownPath: join(tempDir, 'runs/morning-report.md'),
        reportHtmlPath: join(tempDir, 'runs/morning-report.html'),
        reportPrSummaryPath: join(tempDir, 'runs/pr-summary.md'),
        strykerExec: makeStrykerExec('Survived'),
        gatekeeperStrykerExec: makeStrykerExec('Killed'),
        runWorker,
        runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
        runQualityCheck: async (ctx) => ({ passed: true, summary: 'PASSED', newIssues: 0, diffHash: ctx.diffHash }),
      },
    );

    const cp = await store.load();
    expect(cp?.shards['src/a.ts']?.lastError).toBeUndefined();
    expect(stderr()).toBe('');
    expect(stdout()).toContain('Draft PR opened: https://github.com/org/repo/pull/99');
    expect(code).toBe(0);
    expect(execGhFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(stdout()).toContain('Draft PR opened: https://github.com/org/repo/pull/99');
    expect(stdout()).toContain('Webhook digest sent (HTTP 200).');
    expect(stdout()).not.toContain('[Scout]');
  });
});
