import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  formatMicrosAsUsd,
  isSafeRunId,
  runNightshiftLauncher,
  type LauncherIO,
  type NightshiftRunMetadata,
} from '../scripts/nightshift.js';
import { CheckpointStore } from '../src/state/checkpoint.js';

const execFileAsync = promisify(execFile);

function makeMemoryIO(): { io: LauncherIO; stdout: () => string; stderr: () => string } {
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

describe('npm run nightshift launcher', () => {
  let tempRoot: string;
  let repoDir: string;
  let runsRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-launcher-'));
    repoDir = join(tempRoot, 'target-repo');
    runsRoot = join(tempRoot, 'runs-root');
    await mkdir(join(repoDir, 'src'), { recursive: true });
    await writeFile(join(repoDir, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('validates safe run IDs and exact USD micro formatting', () => {
    expect(isSafeRunId('nightshift-20261217-010203-ab12cd')).toBe(true);
    expect(isSafeRunId('run_1.0')).toBe(true);
    expect(isSafeRunId('../escape')).toBe(false);
    expect(isSafeRunId('sub/dir')).toBe(false);
    expect(isSafeRunId('.hidden')).toBe(false);
    expect(isSafeRunId('..')).toBe(false);

    expect(formatMicrosAsUsd(5_000_000)).toBe('5');
    expect(formatMicrosAsUsd(2_500_000)).toBe('2.5');
    expect(formatMicrosAsUsd(123_456)).toBe('0.123456');
    expect(formatMicrosAsUsd(0)).toBe('0');
  });

  it('fails before paid work on missing config, unsafe run ID, or missing prerequisites', async () => {
    let spawned = false;
    const spawnFn = async () => {
      spawned = true;
      return { code: 0, signal: null };
    };

    // Missing --repo
    const io1 = makeMemoryIO();
    expect(await runNightshiftLauncher(['--quality', 'external', '--quality-cmd', 'echo'], io1.io, { runsRoot, spawnFn })).toBe(1);
    expect(io1.stderr()).toContain('Missing required --repo');
    expect(spawned).toBe(false);

    // Missing --quality
    const io2 = makeMemoryIO();
    expect(await runNightshiftLauncher(['--repo', repoDir], io2.io, { runsRoot, spawnFn })).toBe(1);
    expect(io2.stderr()).toContain('Missing required --quality');
    expect(spawned).toBe(false);

    // Missing --quality-cmd for external
    const io3 = makeMemoryIO();
    expect(await runNightshiftLauncher(['--repo', repoDir, '--quality', 'external'], io3.io, { runsRoot, spawnFn })).toBe(1);
    expect(io3.stderr()).toContain('Missing required --quality-cmd');
    expect(spawned).toBe(false);

    // Missing Sonar target fields for sonar-eu
    const io4 = makeMemoryIO();
    expect(await runNightshiftLauncher(['--repo', repoDir, '--quality', 'sonar-eu'], io4.io, { runsRoot, spawnFn })).toBe(1);
    expect(io4.stderr()).toContain('Missing required SonarQube Cloud EU target config');
    expect(spawned).toBe(false);

    // Unsafe --run-id rejected at parse time
    const io5 = makeMemoryIO();
    expect(await runNightshiftLauncher(['--repo', repoDir, '--quality', 'external', '--quality-cmd', 'true', '--run-id', '../evil'], io5.io, { runsRoot, spawnFn })).toBe(2);
    expect(io5.stderr()).toContain('safe filename');
    expect(spawned).toBe(false);

    // No runsRoot directory was created
    await expect(stat(runsRoot)).rejects.toThrow();
  });

  it('creates an isolated run directory, forwards flags, writes sanitized metadata, and propagates exit/signal status', async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const io = makeMemoryIO();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SONAR_TOKEN: 'super-secret-sonar-token-12345',
      OPENROUTER_API_KEY: 'sk-or-secret-key-99999',
    };

    const code = await runNightshiftLauncher(
      [
        '--repo', repoDir,
        '--quality', 'sonar-eu',
        '--target-project', 'radashi-nightshift',
        '--sonar-org', 'my-org',
        '--sonar-branch', 'nightshift/run-1',
        '--sonar-ref', 'main',
        '--max-shards', '3',
        '--budget-usd', '2.50',
        '--mutate', 'src/index.ts',
        '--run-id', 'shift-clean-01',
      ],
      io.io,
      {
        runsRoot,
        env,
        now: () => new Date('2026-12-17T06:00:00.000Z'),
        spawnFn: async (opts) => {
          calls.push({ args: opts.args, cwd: opts.cwd });
          return { code: 0, signal: null };
        },
      },
    );

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    const runDir = join(runsRoot, 'shift-clean-01');
    expect(calls[0]!.cwd).toBe(runDir);
    expect(calls[0]!.args).toContain('--shift');
    expect(calls[0]!.args).toContain('--repo');
    expect(calls[0]!.args).toContain(repoDir);
    expect(calls[0]!.args).toContain('--max-shards');
    expect(calls[0]!.args).toContain('3');
    expect(calls[0]!.args).toContain('--budget-usd');
    expect(calls[0]!.args).toContain('2.5');
    expect(calls[0]!.args).toContain('--mutate');
    expect(calls[0]!.args).toContain('src/index.ts');

    const meta = JSON.parse(await readFile(join(runDir, 'run-metadata.json'), 'utf8')) as NightshiftRunMetadata;
    expect(meta.runId).toBe('shift-clean-01');
    expect(meta.budgetUsdMicros).toBe(2_500_000);
    expect(meta.maxShards).toBe(3);
    expect(meta.lastExitCode).toBe(0);
    expect(meta.lastSignal).toBeNull();
    expect(JSON.stringify(meta)).not.toContain('super-secret-sonar-token-12345');
    expect(JSON.stringify(meta)).not.toContain('sk-or-secret-key-99999');

    expect(io.stdout()).toContain('Run ID: shift-clean-01');
    expect(io.stdout()).toContain(`Checkpoint: ${join(runDir, '.omega', 'nightshift-state.json')}`);
    expect(io.stdout()).toContain(`Morning report (HTML): ${join(runDir, 'runs', 'morning-report.html')}`);

    // Signal propagation on a second fresh run
    const sigIo = makeMemoryIO();
    const sigCode = await runNightshiftLauncher(
      [
        '--repo', repoDir,
        '--quality', 'external',
        '--quality-cmd', '/bin/true',
        '--run-id', 'shift-sig-02',
      ],
      sigIo.io,
      {
        runsRoot,
        spawnFn: async () => ({ code: null, signal: 'SIGTERM' }),
      },
    );
    expect(sigCode).toBe(143);
    expect(sigIo.stderr()).toContain('Nightshift interrupted by signal SIGTERM');
  });

  it('supports read-only --dry-run / --preflight without creating run directory', async () => {
    const calls: string[][] = [];
    const io = makeMemoryIO();
    const code = await runNightshiftLauncher(
      [
        '--dry-run',
        '--repo', repoDir,
        '--quality', 'external',
        '--quality-cmd', '/bin/true',
        '--budget-usd', '1.25',
        '--run-id', 'dry-run-01',
      ],
      io.io,
      {
        runsRoot,
        spawnFn: async (opts) => {
          calls.push(opts.args);
          return { code: 0, signal: null };
        },
      },
    );

    expect(code).toBe(0);
    expect(calls[0]).toContain('--preflight');
    expect(calls[0]).not.toContain('--shift');
    expect(calls[0]).toContain('--budget-usd');
    expect(calls[0]).toContain('1.25');
    expect(io.stdout()).toContain('Dry-run / preflight mode');
    await expect(stat(join(runsRoot, 'dry-run-01'))).rejects.toThrow();
  });

  it('resumes matching run preserving checkpoint and budget without accidental reset, and rejects configuration mismatch', async () => {
    const runDir = join(runsRoot, 'resume-run-01');
    const calls: string[][] = [];

    // Initial run
    await runNightshiftLauncher(
      [
        '--repo', repoDir,
        '--quality', 'external',
        '--quality-cmd', '/bin/true',
        '--budget-usd', '4.00',
        '--max-shards', '2',
        '--run-id', 'resume-run-01',
      ],
      makeMemoryIO().io,
      {
        runsRoot,
        spawnFn: async (opts) => {
          calls.push(opts.args);
          // Simulate persisted checkpoint from run 1 with 1 verified shard
          const store = new CheckpointStore(join(opts.cwd, '.omega', 'nightshift-state.json'));
          await store.loadOrInit(['src/index.ts'], { repoPath: repoDir });
          const s1 = await store.transition('src/index.ts', 'SCANNED', {});
          const s2 = await store.transition('src/index.ts', 'TRIAGED', {}, { revision: s1.revision });
          const s3 = await store.transition('src/index.ts', 'PATCHING', { attempts: 1 }, { revision: s2.revision });
          await store.transition('src/index.ts', 'VERIFIED', { commitSha: 'abc1234' }, { revision: s3.revision });
          return { code: 1, signal: null };
        },
      },
    );

    // Resume WITHOUT --budget-usd or --repo: inherits budget 4 and repoDir, preserves checkpoint!
    const resumeIo = makeMemoryIO();
    const resumeCode = await runNightshiftLauncher(
      ['--resume', 'resume-run-01'],
      resumeIo.io,
      {
        runsRoot,
        spawnFn: async (opts) => {
          calls.push(opts.args);
          // Verify checkpoint is still intact in opts.cwd
          const store = new CheckpointStore(join(opts.cwd, '.omega', 'nightshift-state.json'));
          const cp = await store.load();
          expect(cp?.shards['src/index.ts']?.state).toBe('VERIFIED');
          return { code: 0, signal: null };
        },
      },
    );
    expect(resumeCode).toBe(0);
    expect(calls[1]).toContain('--budget-usd');
    expect(calls[1]).toContain('4');
    expect(calls[1]).toContain('--max-shards');
    expect(calls[1]).toContain('2');

    // Configuration mismatch: different budget on resume fails before spawn
    const mismatchBudgetIo = makeMemoryIO();
    expect(
      await runNightshiftLauncher(
        ['--resume', 'resume-run-01', '--budget-usd', '10.00'],
        mismatchBudgetIo.io,
        {
          runsRoot,
          spawnFn: async () => {
            throw new Error('should not spawn on mismatch');
          },
        },
      ),
    ).toBe(1);
    expect(mismatchBudgetIo.stderr()).toContain('Configuration mismatch on --resume for --budget-usd');

    // Configuration mismatch: different repo on resume fails before spawn
    const mismatchRepoIo = makeMemoryIO();
    expect(
      await runNightshiftLauncher(
        ['--resume', 'resume-run-01', '--repo', tempRoot],
        mismatchRepoIo.io,
        {
          runsRoot,
          spawnFn: async () => {
            throw new Error('should not spawn on mismatch');
          },
        },
      ),
    ).toBe(1);
    expect(mismatchRepoIo.stderr()).toContain('Configuration mismatch on --resume for --repo');

    // Secret-free error output
    const secretIo = makeMemoryIO();
    const secretEnv = { ...process.env, SONAR_TOKEN: 'tok_secret_value_xyz' };
    await runNightshiftLauncher(
      ['--resume', 'resume-run-01', '--quality-cmd', 'tok_secret_value_xyz'],
      secretIo.io,
      { runsRoot, env: secretEnv },
    );
    expect(secretIo.stderr()).not.toContain('tok_secret_value_xyz');
    expect(secretIo.stderr()).toContain('[REDACTED]');
    expect(runDir).toBeTruthy();
  });

  it('executes real foreground --preflight failure on missing prerequisites without leaks', async () => {
    const projectRoot = join(import.meta.dirname, '..');
    const launcherScript = join(projectRoot, 'scripts', 'nightshift.ts');
    const tsxLoader = pathToFileURL(join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    let exitCode = 0;
    let stdout = '';
    let stderr = '';
    try {
      const res = await execFileAsync(
        process.execPath,
        [
          '--import',
          tsxLoader,
          launcherScript,
          '--dry-run',
          '--repo',
          repoDir,
          '--quality',
          'external',
          '--quality-cmd',
          '/nonexistent/quality-checker-bin',
        ],
        {
          cwd: projectRoot,
          env: { ...process.env, SONAR_TOKEN: 'do-not-leak-me' },
          encoding: 'utf8',
        },
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      exitCode = e.code ?? 1;
      stdout = e.stdout ?? '';
      stderr = e.stderr ?? '';
    }
    expect(exitCode).toBe(1);
    expect(stdout).toContain('Dry-run / preflight mode');
    expect(stderr).toContain('Preflight failed:');
    expect(stdout + stderr).not.toContain('do-not-leak-me');
  });
});
