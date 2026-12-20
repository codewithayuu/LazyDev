import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli, type CliIO } from '../src/cli.js';
import { runGatekeeper } from '../src/crew/gatekeeper.js';
import { INTEGRATION_BRANCH, createShardWorktree, removeShardWorktree } from '../src/git/worktree.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import type { StrykerExec } from '../src/stryker/types.js';
import type { runTirionWorker } from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let binDir: string;
let statePath: string;
let logPath: string;

const sourceCode = 'export const fn = (x: number) => (x > 0 ? x + 1 : 0);\n';
const baseTest = 'import { expect, it } from "vitest";\nit("base", () => { expect(1).toBe(1); });\n';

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

function makeStrykerExec(status: 'Survived' | 'Killed'): StrykerExec {
  return async (_cmd, _args, options) => {
    const reportPath = join(options.cwd, 'reports', 'mutation', 'mutation.json');
    await mkdir(join(options.cwd, 'reports', 'mutation'), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      schemaVersion: '1.0',
      files: {
        'src/alpha.ts': {
          source: sourceCode,
          mutants: [{
            id: 'm1',
            mutatorName: 'ArithmeticOperator',
            replacement: 'x - 1',
            status,
            location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
          }],
        },
      },
    }), 'utf8');
    const future = new Date(Date.now() + 1_000);
    await utimes(reportPath, future, future);
    return { stdout: '', stderr: '', code: 0 };
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

let fakePnpm: string;
let fakeTirion: string;
let fakeQuality: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-shift-cli-'));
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
  await writeFile(join(repoDir, 'src', 'alpha.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), baseTest, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);

  await writeExec(join(repoDir, 'node_modules', '.bin'), 'stryker', 'process.exit(0);');
  await writeExec(join(repoDir, 'node_modules', '.bin'), 'vitest', 'process.exit(0);');
  fakePnpm = await writeExec(binDir, 'pnpm', `if (process.argv.includes('--version')) console.log('10.0.0');`);
  fakeTirion = await writeExec(binDir, 'tirion', `if (process.argv.includes('--version')) console.log('tirion 1.0.0');`);
  fakeQuality = await writeExec(
    binDir,
    'quality-ok',
    `console.log(JSON.stringify({
      projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT,
      diffHash: process.env.NIGHTSHIFT_DIFF_HASH,
      analysisId: 'cli-analysis-1',
      qualityGate: 'OK',
      newIssues: 0,
    }));`,
  );
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('rejects conflicting --shift --preflight and secret-like CLI flags with exit 2', async () => {
  const { io, stderr } = makeMemoryIO();
  expect(await runCli(['--shift', '--preflight'], io)).toBe(2);
  expect(stderr()).toContain('--shift and --preflight cannot be combined');

  const io2 = makeMemoryIO();
  expect(await runCli(['--shift', '--sonar-token', 'secret'], io2.io)).toBe(2);
  expect(io2.stderr()).toContain('Unknown flag: --sonar-token');
});

it('runs --preflight read-only without side effects and distinguishes verified vs configured checks', async () => {
  const { io, stdout, stderr } = makeMemoryIO();
  const code = await runCli(
    [
      '--preflight',
      '--repo', repoDir,
      '--quality', 'external',
      '--target-project', 'radashi',
      '--quality-cmd', fakeQuality,
    ],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      env: { ...process.env, SONAR_TOKEN: 'secret-never-printed-123' },
    },
  );

  expect(code).toBe(0);
  expect(stderr()).toBe('');
  expect(stdout()).toContain('[verified] git:');
  expect(stdout()).toContain('[verified] stryker-vitest:');
  expect(stdout()).toContain('[verified] pnpm:');
  expect(stdout()).toContain('[verified] tirion:');
  expect(stdout()).toContain('[configured] quality:');
  expect(stdout()).not.toContain('secret-never-printed-123');

  // Verify zero side effects
  expect(await exists(statePath)).toBe(false);
  expect(await exists(logPath)).toBe(false);
  expect(await exists(join(repoDir, '.nightshift-worktrees'))).toBe(false);
  expect(await exists(join(repoDir, 'reports'))).toBe(false);
});

it('fails --shift early with redacted error before side effects when prerequisites are missing', async () => {
  const badTirion = await writeExec(
    binDir,
    'tirion-bad',
    `console.error('auth failed with token super-secret-abc-999'); process.exit(1);`,
  );
  const { io, stderr } = makeMemoryIO();
  const code = await runCli(
    ['--shift', '--repo', repoDir],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: badTirion,
      store: new CheckpointStore(statePath),
      logger: new Logger({ path: logPath }),
      env: { ...process.env, SONAR_TOKEN: 'super-secret-abc-999' },
    },
  );

  expect(code).toBe(1);
  expect(stderr()).toContain('Preflight failed');
  expect(stderr()).toContain('[REDACTED]');
  expect(stderr()).not.toContain('super-secret-abc-999');
  expect(await exists(statePath)).toBe(false);
  expect(await exists(logPath)).toBe(false);
});

it('executes full Omega --shift workflow, promotes verified patch, and skips terminal on restart', async () => {
  const store1 = new CheckpointStore(statePath);
  const logger1 = new Logger({ path: logPath });
  const runWorker: typeof runTirionWorker = async (opts) => {
    const testFile = join(opts.worktree.worktreePath, 'tests', 'alpha.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(testFile, existing + 'it("kills alpha", () => { expect(Number("1")).toBe(1); });\n', 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: 'sess_cli_1',
      outcomeStatus: 'completed',
      finalText: 'added test',
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured', inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0, estimatedUsdMicros: 1 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const io1 = makeMemoryIO();
  const code1 = await runCli(
    [
      '--shift',
      '--repo', repoDir,
      '--quality', 'external',
      '--target-project', 'radashi',
      '--quality-cmd', fakeQuality,
    ],
    io1.io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: store1,
      logger: logger1,
      strykerExec: makeStrykerExec('Survived'),
      gatekeeperStrykerExec: makeStrykerExec('Killed'),
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );

  expect(code1).toBe(0);
  expect(io1.stdout()).toContain('Shift complete (stryker-nightshift-full-crew): 1 verified, 0 deferred, 0 pending, 0 skipped.');
  const saved = await new CheckpointStore(statePath).load();
  expect(saved?.shards['src/alpha.ts']?.state).toBe('VERIFIED');
  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(saved?.shards['src/alpha.ts']?.commitSha);

  // Restart skips terminal with zero worker calls
  const workerSpy = vi.fn();
  const io2 = makeMemoryIO();
  const code2 = await runCli(
    [
      '--shift',
      '--repo', repoDir,
      '--quality', 'external',
      '--target-project', 'radashi',
      '--quality-cmd', fakeQuality,
    ],
    io2.io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: new CheckpointStore(statePath),
      logger: logger1,
      runWorker: workerSpy,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );

  expect(code2).toBe(0);
  expect(io2.stdout()).toContain('0 verified, 0 deferred, 0 pending, 1 skipped.');
  expect(workerSpy).not.toHaveBeenCalled();
});

it('exits 1 from --shift when a shard is deferred', async () => {
  const runWorker: typeof runTirionWorker = async (opts) => {
    const testFile = join(opts.worktree.worktreePath, 'tests', 'alpha.test.ts');
    const existing = await readFile(testFile, 'utf8');
    await writeFile(testFile, existing + `it("a${opts.attempt}", () => { expect(Number("1")).toBe(1); });\n`, 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: opts.sessionId ?? 'sess_defer',
      outcomeStatus: 'completed',
      finalText: 'edited',
      observedIdentity: {},
      usage: { status: 'unknown', reason: 'test' },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const { io, stdout } = makeMemoryIO();
  const code = await runCli(
    [
      '--shift',
      '--repo', repoDir,
      '--quality', 'external',
      '--target-project', 'radashi',
      '--quality-cmd', fakeQuality,
    ],
    io,
    {
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      store: new CheckpointStore(statePath),
      logger: new Logger({ path: logPath }),
      strykerExec: makeStrykerExec('Survived'),
      gatekeeperStrykerExec: makeStrykerExec('Survived'),
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );

  expect(code).toBe(1);
  expect(stdout()).toContain('0 verified, 1 deferred, 0 pending, 0 skipped.');
});

it('handles shebangless pnpm launcher in spaced path, continues checking on failed executable, and passes default Gatekeeper runTests path', async () => {
  const spacedDir = join(tempRoot, 'pnpm with spaces');
  await mkdir(spacedDir, { recursive: true });
  const shebanglessPnpm = join(spacedDir, 'pnpm');
  // Intentionally NO #! shebang line — reproduces official pnpm sh-shim ENOEXEC behavior
  await writeFile(
    shebanglessPnpm,
    [
      'if [ "$1" = "--version" ]; then',
      '  echo "10.29.3-shim"',
      '  exit 0',
      'fi',
      'if [ "$1" = "test" ]; then',
      '  echo "vitest ok"',
      '  exit 0',
      'fi',
      'exit 2',
    ].join('\n') + '\n',
    'utf8',
  );
  await chmod(shebanglessPnpm, 0o755);

  const io1 = makeMemoryIO();
  const code1 = await runCli(
    [
      '--preflight',
      '--repo', repoDir,
      '--quality', 'external',
      '--target-project', 'radashi',
      '--quality-cmd', fakeQuality,
    ],
    io1.io,
    {
      tirionBin: fakeTirion,
      env: { ...process.env, PATH: `${spacedDir}:${process.env.PATH ?? ''}` },
    },
  );
  expect(code1).toBe(0);
  expect(io1.stdout()).toContain('[verified] pnpm: pnpm 10.29.3-shim');

  // Failed pnpm executable still reports redacted error and continues checking tirion and quality
  const failingPnpm = join(spacedDir, 'pnpm-fail');
  await writeFile(
    failingPnpm,
    'echo "token=secret-pnpm-fail-777" >&2\nexit 1\n',
    'utf8',
  );
  await chmod(failingPnpm, 0o755);

  const io2 = makeMemoryIO();
  const code2 = await runCli(
    ['--preflight', '--repo', repoDir],
    io2.io,
    {
      pnpmBin: failingPnpm,
      tirionBin: fakeTirion,
      env: { ...process.env, SONAR_TOKEN: 'secret-pnpm-fail-777' },
    },
  );
  expect(code2).toBe(1);
  expect(io2.stdout()).toContain('[invalid] pnpm:');
  expect(io2.stdout()).toContain('[verified] tirion:');
  expect(io2.stdout()).toContain('[missing] quality:');
  expect(io2.stderr()).not.toContain('secret-pnpm-fail-777');
  expect(io2.stderr()).toContain('[REDACTED]');

  // Default Gatekeeper path (runTests omitted -> invokes runPnpmTest -> runPnpm(['test']))
  const wt = await createShardWorktree(repoDir, 'src/alpha.ts');
  const origPath = process.env.PATH;
  process.env.PATH = `${spacedDir}:${origPath ?? ''}`;
  try {
    const testPath = join(wt.worktreePath, 'tests', 'alpha.test.ts');
    const existing = await readFile(testPath, 'utf8');
    await writeFile(testPath, existing + 'it("kills alpha", () => { expect(Number("1")).toBe(1); });\n', 'utf8');

    const gateRes = await runGatekeeper({
      worktree: wt,
      expectedTestPath: 'tests/alpha.test.ts',
      cluster: {
        filePath: 'src/alpha.ts',
        startLine: 1,
        endLine: 1,
        mutants: [{
          id: 'm1',
          filePath: 'src/alpha.ts',
          mutatorName: 'ArithmeticOperator',
          original: 'x + 1',
          replacement: 'x - 1',
          status: 'Survived',
          statusReason: undefined,
          location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
        }],
      },
      strykerExec: makeStrykerExec('Killed'),
      runQualityCheck: async ({ diffHash }) => ({ passed: true, newIssues: 0, diffHash }),
    });
    if (!gateRes.passed) throw new Error(`${gateRes.code}: ${gateRes.reason}`);
    expect(gateRes.passed).toBe(true);
  } finally {
    process.env.PATH = origPath;
    await removeShardWorktree(repoDir, wt.worktreePath, wt.branchName).catch(() => undefined);
  }
});

it('wires report generation into --shift (success, deferred, restart) and supports offline --report without overwriting on missing/mismatched input', async () => {
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  const mdPath = join(tempRoot, 'runs', 'morning-report.md');
  const htmlPath = join(tempRoot, 'runs', 'morning-report.html');

  // Seed an older unrelated log entry prior to checkpoint creation
  await mkdir(join(tempRoot, 'runs'), { recursive: true });
  await writeFile(
    logPath,
    JSON.stringify({
      timestamp: '2020-01-01T00:00:00.000Z',
      level: 'WARN',
      event: 'shard-left-for-recovery',
      shard: 'src/prior-unrelated.ts',
      message: 'Old unrelated shift interruption',
    }) + '\n',
    'utf8',
  );

  // 1. Successful --shift writes reports and prints paths
  let gateCount = 0;
  const runWorker: typeof runTirionWorker = async (opts) => {
    const testPath = join(opts.worktree.worktreePath, 'tests', 'alpha.test.ts');
    const existing = await readFile(testPath, 'utf8');
    await writeFile(testPath, existing + 'it("kills alpha", () => { expect(Number("1")).toBe(1); });\n', 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: 'sim_sess_cli_ok',
      outcomeStatus: 'completed',
      finalText: 'added test',
      observedIdentity: { provider: 'openai_codex', effectiveModel: 'gpt-6-luna' },
      usage: { status: 'measured', inputTokens: 100, outputTokens: 25, reasoningOutputTokens: 0, estimatedUsdMicros: 500 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  const shiftOk = makeMemoryIO();
  const codeOk = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
    shiftOk.io,
    {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      store,
      logger,
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      strykerExec: makeStrykerExec('Survived'),
      gatekeeperStrykerExec: async (cmd, args, opts) => {
        gateCount += 1;
        return makeStrykerExec('Killed')(cmd, args, opts);
      },
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );
  expect(codeOk).toBe(0);
  expect(gateCount).toBe(1);
  expect(shiftOk.stdout()).toContain(`Morning report (Markdown): ${mdPath}`);
  expect(shiftOk.stdout()).toContain(`Morning report (HTML): ${htmlPath}`);

  const shiftMd = await readFile(mdPath, 'utf8');
  const shiftHtml = await readFile(htmlPath, 'utf8');
  expect(shiftMd).toContain('Execution Boundary (Simulated Run)');
  expect(shiftMd).not.toContain('src/prior-unrelated.ts');
  expect(shiftHtml).toContain('src/alpha.ts');

  // 2. Offline --report regenerates without calling stryker/tirion/quality/preflight
  const sentinelMd = await readFile(mdPath, 'utf8');
  await writeFile(mdPath, 'stale-marker\n', 'utf8');
  const reportOk = makeMemoryIO();
  const reportCode = await runCli(['--report', '--repo', repoDir], reportOk.io, {
    store,
    logger,
  });
  expect(reportCode).toBe(0);
  expect(reportOk.stdout()).toContain(`Morning report (Markdown): ${mdPath}`);
  expect(await readFile(mdPath, 'utf8')).toBe(sentinelMd);

  // 3. --report refuses mismatched --repo without overwriting existing valid reports
  const reportMismatch = makeMemoryIO();
  const mismatchCode = await runCli(['--report', '--repo', join(tempRoot, 'other-repo')], reportMismatch.io, {
    store,
    logger,
  });
  expect(mismatchCode).toBe(1);
  expect(reportMismatch.stderr()).toContain('Report generation failed:');
  expect(await readFile(mdPath, 'utf8')).toBe(sentinelMd);

  // 4. --report refuses missing checkpoint without overwriting existing valid reports
  const missingStore = new CheckpointStore(join(tempRoot, '.omega', 'missing.json'));
  const reportMissing = makeMemoryIO();
  const missingCode = await runCli(['--report'], reportMissing.io, {
    store: missingStore,
    logger,
  });
  expect(missingCode).toBe(1);
  expect(reportMissing.stderr()).toContain('No checkpoint found');
  expect(await readFile(mdPath, 'utf8')).toBe(sentinelMd);

  // 5. Deferred --shift still writes report with Needs Review and exits 1
  const defStatePath = join(tempRoot, '.omega', 'deferred-state.json');
  const defLogPath = join(tempRoot, 'runs-def', 'night-shift.log');
  const defIo = makeMemoryIO();
  const defCode = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
    defIo.io,
    {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      store: new CheckpointStore(defStatePath),
      logger: new Logger({ path: defLogPath }),
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      strykerExec: makeStrykerExec('Survived'),
      gatekeeperStrykerExec: makeStrykerExec('Survived'),
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );
  expect(defCode).toBe(1);
  const defMd = await readFile(join(tempRoot, 'runs-def', 'morning-report.md'), 'utf8');
  expect(defMd).toContain('Needs Review');
  expect(defMd).toContain('src/alpha.ts');

  // 6. Report write error reports clearly without masking shift summary
  const writeErrIo = makeMemoryIO();
  const badMdDir = join(tempRoot, 'dir-as-file');
  await mkdir(badMdDir, { recursive: true });
  const writeErrCode = await runCli(
    ['--shift', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi-sim', '--quality-cmd', fakeQuality],
    writeErrIo.io,
    {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      store,
      logger,
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      strykerExec: makeStrykerExec('Survived'),
      gatekeeperStrykerExec: makeStrykerExec('Killed'),
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      reportMarkdownPath: badMdDir,
    },
  );
  expect(writeErrCode).toBe(1);
  expect(writeErrIo.stdout()).toContain('Shift complete');
  expect(writeErrIo.stderr()).toContain('Morning report write failed:');
});

it('runs --repos <path1,path2> sequentially with isolated per-repo checkpoints/reports and supports --no-final-rescan', async () => {
  const repoB = join(tempRoot, 'repo-b');
  await mkdir(join(repoB, 'src'), { recursive: true });
  await mkdir(join(repoB, 'tests'), { recursive: true });
  await git(repoB, ['init', '-b', 'main']);
  await git(repoB, ['config', 'user.name', 'Test User']);
  await git(repoB, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoB, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoB, 'src', 'alpha.ts'), sourceCode, 'utf8');
  await writeFile(join(repoB, 'tests', 'alpha.test.ts'), baseTest, 'utf8');
  await git(repoB, ['add', '.']);
  await git(repoB, ['commit', '-m', 'init b']);
  await mkdir(join(repoB, 'node_modules', '.bin'), { recursive: true });
  await writeExec(join(repoB, 'node_modules', '.bin'), 'stryker', 'process.exit(0);');
  await writeExec(join(repoB, 'node_modules', '.bin'), 'vitest', 'process.exit(0);');

  const runWorker: typeof runTirionWorker = async (opts) => {
    const testPath = join(opts.worktree.worktreePath, opts.context.testPath);
    const prev = await readFile(testPath, 'utf8');
    await writeFile(testPath, prev + 'it("kills", () => { expect(Number("2")).toBe(2); });\n', 'utf8');
    return {
      attempt: opts.attempt,
      sessionId: 'sim_sess_multi',
      outcomeStatus: 'completed',
      finalText: 'ok',
      observedIdentity: {},
      usage: { status: 'measured', inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0, estimatedUsdMicros: 10 },
      verified: false,
      worktreePath: opts.worktree.worktreePath,
      args: [],
    };
  };

  // Reject combining --repo and --repos
  const badIo = makeMemoryIO();
  const badCode = await runCli(['--preflight', '--repo', repoDir, '--repos', `${repoDir},${repoB}`], badIo.io);
  expect(badCode).toBe(2);
  expect(badIo.stderr()).toContain('--repo and --repos cannot be combined');

  // Sequential --repos shift with --no-final-rescan
  const multiIo = makeMemoryIO();
  const baseStore = new CheckpointStore(join(tempRoot, 'multi-omega', 'nightshift-state.json'));
  const baseLogger = new Logger({ path: join(tempRoot, 'multi-runs', 'night-shift.log') });
  let strykerCalls = 0;

  const multiCode = await runCli(
    [
      '--shift',
      '--repos',
      `${repoDir},${repoB}`,
      '--no-final-rescan',
      '--quality',
      'external',
      '--target-project',
      'radashi-sim',
      '--quality-cmd',
      fakeQuality,
    ],
    multiIo.io,
    {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      store: baseStore,
      logger: baseLogger,
      pnpmBin: fakePnpm,
      tirionBin: fakeTirion,
      strykerExec: async (cmd, args, opts) => {
        strykerCalls += 1;
        return makeStrykerExec('Survived')(cmd, args, opts);
      },
      gatekeeperStrykerExec: makeStrykerExec('Killed'),
      runWorker,
      runTests: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    },
  );

  expect(multiCode).toBe(0);
  expect(multiIo.stdout()).toContain(`[1/2] Repository: ${repoDir}`);
  expect(multiIo.stdout()).toContain(`[2/2] Repository: ${repoB}`);
  // 1 baseline scan per repo = 2 strykerCalls (--no-final-rescan skipped final rescans)
  expect(strykerCalls).toBe(2);
});
