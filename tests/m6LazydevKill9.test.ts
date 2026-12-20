import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLazydev } from '../scripts/lazydev.js';
import type { OctokitClient, OctokitPullSummary } from '../src/delivery/draftPr.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import type { VerifyCandidateResult } from '../src/verification/verifyCandidate.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const lazydevEntry = join(projectRoot, 'scripts', 'lazydev.ts');
const tsxLoaderUrl = pathToFileURL(join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function execAllowExit(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const res = await execFileAsync(file, args, options);
    return { stdout: res.stdout, stderr: res.stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 };
  }
}

async function writeExec(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  await chmod(filePath, 0o755);
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(filePath);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  throw new Error(`Timed out waiting for barrier file ${filePath}`);
}

async function createDisposableRepo(root: string): Promise<string> {
  const repoDir = join(root, 'repo');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'M6 Smoke']);
  await git(repoDir, ['config', 'user.email', 'm6@nightshift.local']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src/s1.ts'), 'export const s1 = (x: number) => (x > 0 ? x + 1 : 0);\n', 'utf8');
  await writeFile(join(repoDir, 'src/s2.ts'), 'export const s2 = (x: number) => (x > 0 ? x + 2 : 0);\n', 'utf8');
  await writeFile(join(repoDir, 'tests/s1.test.ts'), 'import { expect, it } from "vitest";\nit("s1", () => expect(1).toBe(1));\n', 'utf8');
  await writeFile(join(repoDir, 'tests/s2.test.ts'), 'import { expect, it } from "vitest";\nit("s2", () => expect(1).toBe(1));\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init two shards']);
  return repoDir;
}

describe('M6 end-to-end kill -9 smoke & resume without duplicate delivery', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('survives SIGKILL mid-shard #2, resumes with lazydev start --resume, and caches autopsyRef without re-running shard #1', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-m6-kill9-'));
    tempDirs.push(tempRoot);
    const repoDir = await createDisposableRepo(tempRoot);
    const runsRoot = join(tempRoot, 'runs');
    const binDir = join(tempRoot, 'bin');
    const callsLog = join(tempRoot, 'calls.jsonl');
    const barrierFile = join(tempRoot, 's2-barrier.flag');
    const barrierDoneFlag = join(tempRoot, 's2-barrier.done');
    const runId = 'm6-kill9-smoke';

    await writeExec(
      join(binDir, 'quality-sim'),
      `#!/usr/bin/env node
      console.log(JSON.stringify({
        projectKey: 'target-demo-proj',
        diffHash: process.env.NIGHTSHIFT_DIFF_HASH || 'diff',
        analysisId: 'sim-analysis-1',
        passed: true,
        qualityGate: 'OK',
        newIssues: 0,
        newHotspots: 0,
        summary: 'OK',
      }));
      `,
    );
    await writeExec(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\nprocess.exit(0);\n');
    await writeExec(
      join(binDir, 'pnpm'),
      `#!/usr/bin/env node
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('10.0.0-sim'); process.exit(0); }
      console.log('vitest sim passed');
      process.exit(0);
      `,
    );
    await writeExec(
      join(repoDir, 'node_modules', '.bin', 'stryker'),
      `#!/usr/bin/env node
      const { appendFileSync, mkdirSync, writeFileSync, utimesSync } = require('node:fs');
      const { join } = require('node:path');
      const args = process.argv.slice(2);
      const mutate = args[args.indexOf('--mutate') + 1] || '';
      const [filePart] = mutate.split(':');
      const isScoped = mutate.includes(':');
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'stryker', run: process.env.SIM_RUN, mutate, isScoped }) + '\\n');
      const idx = filePart.includes('s1') ? 1 : 2;
      const src = 'export const s' + idx + ' = (x: number) => (x > 0 ? x + ' + idx + ' : 0);\\n';
      const reportPath = join(process.cwd(), 'reports', 'mutation', 'mutation.json');
      mkdirSync(join(process.cwd(), 'reports', 'mutation'), { recursive: true });
      writeFileSync(reportPath, JSON.stringify({
        schemaVersion: '1.0',
        files: {
          [filePart]: {
            source: src,
            mutants: [{
              id: 'm-' + idx,
              mutatorName: 'ArithmeticOperator',
              replacement: 'x - ' + idx,
              status: isScoped ? 'Killed' : 'Survived',
              location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
            }],
          },
        },
      }), 'utf8');
      const future = new Date(Date.now() + 1000);
      utimesSync(reportPath, future, future);
      `,
    );
    await writeExec(
      join(binDir, 'tirion'),
      `#!/usr/bin/env node
      const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('tirion 0.5.0-sim'); process.exit(0); }
      const cdIdx = args.indexOf('--cd');
      const workDir = cdIdx >= 0 && args[cdIdx + 1] ? args[cdIdx + 1] : process.cwd();
      const isS2 = workDir.includes('src-s2-ts');
      const shardId = isS2 ? 'src/s2.ts' : 'src/s1.ts';
      const num = isS2 ? '2' : '1';
      const runTag = existsSync(${JSON.stringify(barrierDoneFlag)}) ? 'run2' : 'run1';
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'tirion', run: runTag, shardId }) + '\\n');
      if (isS2 && !existsSync(${JSON.stringify(barrierDoneFlag)})) {
        writeFileSync(${JSON.stringify(barrierDoneFlag)}, 'done', 'utf8');
        writeFileSync(${JSON.stringify(barrierFile)}, 'ready', 'utf8');
        setTimeout(() => {}, 60000);
      } else {
        const testPath = join(workDir, 'tests/s' + num + '.test.ts');
        const prev = readFileSync(testPath, 'utf8');
        writeFileSync(testPath, prev + 'it("kills ' + num + '", () => expect(Number("' + num + '")).toBe(' + num + '));\\n', 'utf8');
        console.log(JSON.stringify({
          provider: 'openai_codex',
          effective_model: 'gpt-6-luna',
          reasoning_effort: 'max',
          outcome: { status: 'completed' },
          session_id: 'sim_sess_' + num,
          exit_code: 0,
          final_text: 'patched ' + shardId,
          usage: { input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 0, estimated_usd_micros: 1 },
        }));
      }
      `,
    );

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TIRION_VORTEX_BASE_URL: 'http://127.0.0.1:4000',
      TIRION_VORTEX_API_KEY: 'sim-key',
    };

    const child1 = spawn(
      process.execPath,
      [
        '--import', tsxLoaderUrl, lazydevEntry,
        'start', '--repo', repoDir, '--quality', 'external',
        '--target-project', 'target-demo-proj',
        '--quality-cmd', join(binDir, 'quality-sim'),
        '--runs-root', runsRoot, '--run-id', runId, '--no-final-rescan',
      ],
      { cwd: projectRoot, env: { ...baseEnv, SIM_RUN: 'run1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let childOut = '';
    let childErr = '';
    child1.stdout?.on('data', (d: Buffer) => { childOut += d.toString('utf8'); });
    child1.stderr?.on('data', (d: Buffer) => { childErr += d.toString('utf8'); });

    try {
      await waitForFile(barrierFile, 15_000);
    } catch (err) {
      child1.kill('SIGKILL');
      const log = await readFile(callsLog, 'utf8').catch(() => '');
      throw new Error(`${(err as Error).message}\nCALLS:\n${log}\nSTDOUT:\n${childOut}\nSTDERR:\n${childErr}`);
    }
    child1.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child1.once('exit', () => resolveExit()));

    const resumeArgs = [
      '--import', tsxLoaderUrl, lazydevEntry,
      'start', '--repo', repoDir, '--quality', 'external',
      '--target-project', 'target-demo-proj',
      '--quality-cmd', join(binDir, 'quality-sim'),
      '--runs-root', runsRoot, '--resume', runId, '--no-final-rescan',
    ];
    const run2 = await execAllowExit(process.execPath, resumeArgs, {
      cwd: projectRoot,
      env: { ...baseEnv, SIM_RUN: 'run2' },
      timeout: 30_000,
    });
    expect(run2.stdout).toContain('Autopsy HTML:');

    const cpAfterRun2 = await new CheckpointStore(join(runsRoot, runId, 'nightshift-state.json')).load();
    expect(cpAfterRun2?.autopsyRef).toBeDefined();
    const autopsyPath = cpAfterRun2!.autopsyRef!.path;
    const autopsyStat = await stat(autopsyPath);
    expect(autopsyStat.size).toBeGreaterThan(200);

    // Ensure shard #1 was not re-executed in run2.
    const calls = (await readFile(callsLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { tool: string; run: string; shardId?: string });
    const run2S1Tirion = calls.filter((c) => c.run === 'run2' && c.tool === 'tirion' && c.shardId === 'src/s1.ts');
    expect(run2S1Tirion).toHaveLength(0);

    // Third resume run should use cached autopsyRef without overwriting.
    const mtimeBefore = autopsyStat.mtimeMs;
    await utimes(autopsyPath, new Date(mtimeBefore), new Date(mtimeBefore));
    const run3 = await execAllowExit(process.execPath, resumeArgs, {
      cwd: projectRoot,
      env: { ...baseEnv, SIM_RUN: 'run3' },
      timeout: 30_000,
    });
    expect(run3.stdout).toContain('Autopsy HTML (cached):');
  }, 60_000);

  it('wires Draft PR delivery through lazydev start and skips duplicate delivery on resume', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-m6-pr-'));
    tempDirs.push(tempRoot);
    const bareDir = join(tempRoot, 'acme', 'demo.git');
    await mkdir(bareDir, { recursive: true });
    await git(bareDir, ['init', '--bare']);
    const repoDir = await createDisposableRepo(tempRoot);
    await git(repoDir, ['remote', 'add', 'origin', bareDir]);
    await git(repoDir, ['push', '-u', 'origin', 'main']);
    await git(repoDir, ['checkout', '-b', 'nightshift/mutants-killed']);
    await writeFile(join(repoDir, 'tests/s1.test.ts'), 'import { expect, it } from "vitest";\nit("s1", () => expect(2).toBe(2));\n', 'utf8');
    await git(repoDir, ['add', 'tests/s1.test.ts']);
    await git(repoDir, ['commit', '-m', 'test: verified s1 kill']);
    const featureSha = await git(repoDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed']);
    await git(repoDir, ['checkout', 'main']);
    const runsRoot = join(tempRoot, 'runs');
    const runId = 'm6-pr-idempotent';

    const openPrs: OctokitPullSummary[] = [];
    const listSpy = vi.fn(async () => ({ data: openPrs }));
    const createSpy = vi.fn(async (params: { head: string; base: string }) => {
      const pr: OctokitPullSummary = {
        number: 77,
        html_url: 'https://github.com/acme/demo/pull/77',
        state: 'open',
        draft: true,
        head: { ref: params.head, sha: featureSha, repo: { owner: { login: 'acme' } } },
        base: { ref: params.base, repo: { owner: { login: 'acme' } } },
      };
      openPrs.push(pr);
      return { data: pr };
    });
    const updateSpy = vi.fn(async () => ({
      data: {
        number: 77,
        html_url: 'https://github.com/acme/demo/pull/77',
        state: 'open',
        draft: true,
        head: { ref: 'nightshift/mutants-killed', sha: featureSha, repo: { owner: { login: 'acme' } } },
        base: { ref: 'main', repo: { owner: { login: 'acme' } } },
      },
    }));
    const octokit: OctokitClient = {
      rest: { pulls: { list: listSpy, create: createSpy, update: updateSpy } },
    };

    const mockRunCli = vi.fn(async (_args: readonly string[], _io: unknown, deps: { store?: CheckpointStore; verificationEvidencePath?: string }) => {
      const store = deps.store!;
      await store.loadOrInit(['src/s1.ts'], { repoPath: repoDir });
      await store.transition('src/s1.ts', 'SCANNED');
      await store.transition('src/s1.ts', 'TRIAGED');
      await store.transition('src/s1.ts', 'PATCHING');
      await store.transition('src/s1.ts', 'VERIFIED', { commitSha: featureSha });
      const evPath = deps.verificationEvidencePath!;
      const evPayload = {
        version: 1,
        runId,
        updatedAt: '2026-12-20T00:00:00.000Z',
        shards: {
          'src/s1.ts': {
            c1: {
              shardId: 'src/s1.ts',
              clusterKey: 'c1',
              diffHash: 'h1',
              candidateCommitSha: featureSha,
              candidateTreeSha: 't1',
              baseSha: 'b1',
              branchName: 'nightshift/mutants-killed',
              expectedTestPath: 'tests/s1.test.ts',
              executionBoundary: 'simulated',
              cleanHeadVitest: { passed: true, summary: 'ok' },
              flakeRuns: [{ run: 1, seed: 42, passed: true }],
              testToMutant: [{ mutantId: 'm1', mutatorName: 'Bool', line: 1, replacement: 'false', status: 'Killed', killedByTests: ['s1'] }],
              testToCommit: [],
              afterTouchedFileScore: { filePath: 'src/s1.ts', total: 1, killed: 1, survived: 0, timeout: 0, noCoverage: 0, compileError: 0, ignored: 0, mutationScore: 100 },
              blindHoldoutKillRate: 100,
              blindHoldoutTotal: 1,
              blindHoldoutKilled: 1,
              finalUnseenEvaluated: false,
              finalUnseenKillRate: null,
              finalUnseenTotal: 0,
              finalUnseenKilled: 0,
              historicalBugsCaught: 0,
              historicalAssertionRegressions: 0,
              sonar: { projectKey: 'p', branchName: 'b', analysisId: 'A1', revision: 'r', qualityGateStatus: 'OK', newIssues: 0, newHotspots: 0, issues: [], hotspots: [], summary: 'OK' },
              verifiedAt: '2026-12-20T00:00:00.000Z',
            },
          },
        },
      } as unknown as Record<string, unknown>;
      void (null as unknown as VerifyCandidateResult);
      const raw = JSON.stringify(evPayload);
      await writeFile(evPath, raw, 'utf8');
      const { createHash } = await import('node:crypto');
      await store.recordVerificationRef({
        path: evPath,
        sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
        bytes: Buffer.byteLength(raw, 'utf8'),
      });
      return 0;
    });

    let out1 = '';
    const io1 = {
      stdout: { write: (c: string | Uint8Array) => { out1 += String(c); return true; } },
      stderr: { write: () => true },
    };
    const code1 = await runLazydev(
      [
        'start', '--repo', repoDir, '--quality', 'external', '--quality-cmd', 'true',
        '--runs-root', runsRoot, '--run-id', runId,
        '--open-draft-pr', '--publish-feature-branch', '--feature-branch', 'nightshift/mutants-killed',
        '--github-owner', 'acme', '--github-repo', 'demo',
      ],
      io1,
      { runCliFn: mockRunCli as never, octokit },
    );
    expect(code1).toBe(0);
    expect(out1).toContain('Draft PR (created): https://github.com/acme/demo/pull/77');
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(await git(bareDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed'])).toBe(featureSha);

    const cp = await new CheckpointStore(join(runsRoot, runId, 'nightshift-state.json')).load();
    expect(cp?.autopsyRef).toBeDefined();
    expect(cp?.draftPrRef).toBeDefined();

    // Resume should skip duplicate Draft PR delivery and reuse cached autopsy.
    let out2 = '';
    const io2 = {
      stdout: { write: (c: string | Uint8Array) => { out2 += String(c); return true; } },
      stderr: { write: () => true },
    };
    const code2 = await runLazydev(
      [
        'start', '--repo', repoDir, '--quality', 'external', '--quality-cmd', 'true',
        '--runs-root', runsRoot, '--resume', runId,
        '--open-draft-pr', '--feature-branch', 'nightshift/mutants-killed',
        '--github-owner', 'acme', '--github-repo', 'demo',
      ],
      io2,
      { runCliFn: vi.fn(async () => 0) as never, octokit },
    );
    expect(code2).toBe(0);
    expect(out2).toContain('Autopsy HTML (cached):');
    expect(out2).toContain('Draft PR (skipped_idempotent): https://github.com/acme/demo/pull/77');
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(0);

    // Regression: a later unverified commit on nightshift/mutants-killed after M5
    // must fail closed on resume with NO push and NO PR API call even with cached receipt.
    await git(repoDir, ['checkout', 'nightshift/mutants-killed']);
    await writeFile(join(repoDir, 'tests/unverified.test.ts'), 'export const unverified = true;\n', 'utf8');
    await git(repoDir, ['add', 'tests/unverified.test.ts']);
    await git(repoDir, ['commit', '-m', 'unverified post-M5 commit']);
    await git(repoDir, ['checkout', 'main']);

    listSpy.mockClear();
    createSpy.mockClear();
    updateSpy.mockClear();

    let out3 = '';
    let err3 = '';
    const io3 = {
      stdout: { write: (c: string | Uint8Array) => { out3 += String(c); return true; } },
      stderr: { write: (c: string | Uint8Array) => { err3 += String(c); return true; } },
    };
    const code3 = await runLazydev(
      [
        'start', '--repo', repoDir, '--quality', 'external', '--quality-cmd', 'true',
        '--runs-root', runsRoot, '--resume', runId,
        '--open-draft-pr', '--publish-feature-branch', '--feature-branch', 'nightshift/mutants-killed',
        '--github-owner', 'acme', '--github-repo', 'demo',
      ],
      io3,
      { runCliFn: vi.fn(async () => 0) as never, octokit },
    );
    expect(code3).toBe(0);
    expect(out3).not.toContain('Draft PR (');
    expect(err3).toContain('Draft PR skipped:');
    expect(err3).toContain(featureSha);
    expect(listSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await git(bareDir, ['rev-parse', 'refs/heads/nightshift/mutants-killed'])).toBe(featureSha);
  });
});
