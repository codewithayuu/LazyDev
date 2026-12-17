import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCli, type CliIO } from '../src/cli.js';
import { inspectRecoveryInventory } from '../src/git/recovery.js';
import { createShardWorktree, removeShardWorktree } from '../src/git/worktree.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { ExecutionLockError, resolveExecutionLockPaths, withExecutionLock } from '../src/state/lock.js';
import { Logger } from '../src/state/logger.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let statePath: string;
let logPath: string;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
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

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-lock-rec-'));
  repoDir = join(tempRoot, 'repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');

  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  await writeFile(join(repoDir, 'tests', 'a.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('enforces cross-process exclusion, allows read-only preflight, releases on normal/error exit, and reacquires after SIGKILL even with surviving child', async () => {
  const lockPaths = await resolveExecutionLockPaths(repoDir, statePath);
  const holderScript = `
    import { spawn } from 'node:child_process';
    import { acquireExecutionLock } from ${JSON.stringify(join(process.cwd(), 'dist', 'src', 'state', 'lock.js').replace('/dist/src/', '/src/').replace('.js', '.ts'))};
  `;
  void holderScript;

  const scriptPath = join(tempRoot, 'hold-lock.mts');
  await writeFile(
    scriptPath,
    `
    import { spawn } from 'node:child_process';
    import { acquireExecutionLock } from ${JSON.stringify(join(process.cwd(), 'src', 'state', 'lock.ts'))};
    const lockPath = process.argv[2];
    const mode = process.argv[3];
    const lock = await acquireExecutionLock(lockPath, { mode: 'shift', repoPath: ${JSON.stringify(repoDir)} });
    // Spawn a child process that outlives SIGKILL to verify child cannot retain lock ownership
    if (mode === 'sigkill-with-child') {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500);'], { detached: true, stdio: 'ignore' });
      child.unref();
    }
    process.stdout.write('LOCKED\\n');
    if (mode === 'normal') {
      setTimeout(async () => { await lock.release(); process.exit(0); }, 80);
    } else {
      setInterval(() => {}, 1000);
    }
    `,
    'utf8',
  );

  // 1. Hold lock in separate Node process -> concurrent acquisition fails closed, read-only preflight succeeds
  const holder1 = spawn(process.execPath, ['--import', 'tsx', scriptPath, lockPaths[0]!, 'sigkill-with-child'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let out = '';
    let err = '';
    holder1.stdout.on('data', (d) => {
      out += String(d);
      if (out.includes('LOCKED')) resolvePromise();
    });
    holder1.stderr.on('data', (d) => { err += String(d); });
    holder1.on('error', rejectPromise);
    holder1.on('exit', (code) => {
      if (!out.includes('LOCKED')) rejectPromise(new Error(`Holder exited early: ${code}: ${err}`));
    });
  });

  await expect(
    withExecutionLock({ lockPaths, mode: 'scan', repoPath: repoDir }, async () => 'nope'),
  ).rejects.toThrow(ExecutionLockError);

  // Read-only --preflight and --help succeed without blocking on lock
  const binDir = join(tempRoot, 'bin');
  await mkdir(binDir, { recursive: true });
  const fakePnpm = join(binDir, 'pnpm');
  const fakeTirion = join(binDir, 'tirion');
  const fakeQuality = join(binDir, 'q');
  await writeFile(fakePnpm, '#!/usr/bin/env node\nconsole.log("10.0.0");\n', 'utf8');
  await writeFile(fakeTirion, '#!/usr/bin/env node\nconsole.log("1.0.0");\n', 'utf8');
  await writeFile(fakeQuality, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
  await chmod(fakePnpm, 0o755);
  await chmod(fakeTirion, 0o755);
  await chmod(fakeQuality, 0o755);
  await mkdir(join(repoDir, 'node_modules', '.bin'), { recursive: true });
  await writeFile(join(repoDir, 'node_modules', '.bin', 'stryker'), '#!/usr/bin/env node\n', 'utf8');
  await writeFile(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\n', 'utf8');
  await chmod(join(repoDir, 'node_modules', '.bin', 'stryker'), 0o755);
  await chmod(join(repoDir, 'node_modules', '.bin', 'vitest'), 0o755);

  const preIO = makeMemoryIO();
  const preCode = await runCli(
    ['--preflight', '--repo', repoDir, '--quality', 'external', '--target-project', 'radashi', '--quality-cmd', fakeQuality],
    preIO.io,
    { pnpmBin: fakePnpm, tirionBin: fakeTirion },
  );
  expect(preCode).toBe(0);

  // 2. SIGKILL holder1 -> immediate reacquire succeeds (even though detached child is alive)
  holder1.kill('SIGKILL');
  await new Promise<void>(resolvePromise => holder1.once('exit', () => resolvePromise()));

  const reacquired = await withExecutionLock({ lockPaths, mode: 'shift', repoPath: repoDir }, async () => 'ok-after-sigkill');
  expect(reacquired).toBe('ok-after-sigkill');

  // 3. Failure release frees lock immediately for next holder
  await expect(
    withExecutionLock({ lockPaths, mode: 'shift', repoPath: repoDir }, async () => {
      throw new Error('boom');
    }),
  ).rejects.toThrow('boom');
  expect(await withExecutionLock({ lockPaths, mode: 'shift', repoPath: repoDir }, async () => 'ok-after-error')).toBe('ok-after-error');

  // 4. Normal release from separate Node process frees lock
  const holder2 = spawn(process.execPath, ['--import', 'tsx', scriptPath, lockPaths[0]!, 'normal'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>(resolvePromise => holder2.once('exit', () => resolvePromise()));
  expect(await withExecutionLock({ lockPaths, mode: 'scan', repoPath: repoDir }, async () => 'ok-after-normal')).toBe('ok-after-normal');
});

it('elects strictly one holder among simultaneous separate-process contenders after SIGKILL with no lost lock, and rejects missing common-dir when required', async () => {
  const nonGitDir = join(tempRoot, 'not-a-git-repo');
  await mkdir(nonGitDir, { recursive: true });
  await expect(
    resolveExecutionLockPaths(nonGitDir, statePath, { requireRepoLock: true }),
  ).rejects.toThrow(ExecutionLockError);

  const lockPaths = await resolveExecutionLockPaths(repoDir, statePath, { requireRepoLock: true });
  const contenderScript = join(tempRoot, 'contend.mts');
  await writeFile(
    contenderScript,
    `
    import { acquireExecutionLock } from ${JSON.stringify(join(process.cwd(), 'src', 'state', 'lock.ts'))};
    const lockPath = process.argv[2];
    const mode = process.argv[3];
    try {
      const lock = await acquireExecutionLock(lockPath, { mode: 'shift', repoPath: ${JSON.stringify(repoDir)} });
      process.stdout.write('WON\\n');
      if (mode === 'hold') {
        process.stdin.resume();
        process.stdin.on('end', async () => { await lock.release(); process.exit(0); });
      }
    } catch (err) {
      process.stdout.write('REJECTED:' + (err?.code ?? 'ERR') + '\\n');
      process.exit(10);
    }
    `,
    'utf8',
  );

  // Hold lock and SIGKILL owner
  const initial = spawn(process.execPath, ['--import', 'tsx', contenderScript, lockPaths[0]!, 'hold'], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let out = '';
    initial.stdout.on('data', (d) => {
      out += String(d);
      if (out.includes('WON')) resolvePromise();
    });
    initial.on('exit', (c) => { if (!out.includes('WON')) rejectPromise(new Error(`init exit ${c}`)); });
  });
  initial.kill('SIGKILL');
  await new Promise<void>(resolvePromise => initial.once('exit', () => resolvePromise()));

  // Launch 5 simultaneous contenders after SIGKILL
  const contenders = Array.from({ length: 5 }, () =>
    spawn(process.execPath, ['--import', 'tsx', contenderScript, lockPaths[0]!, 'hold'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );

  const results = await Promise.all(contenders.map(child => new Promise<{ child: typeof child; status: string }>((resolvePromise) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += String(d);
      if (out.includes('WON')) resolvePromise({ child, status: 'WON' });
    });
    child.once('exit', () => {
      if (!out.includes('WON')) resolvePromise({ child, status: out.trim() || 'REJECTED' });
    });
  })));

  const winners = results.filter(r => r.status === 'WON');
  const losers = results.filter(r => r.status !== 'WON');
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(4);
  for (const loser of losers) {
    expect(loser.status).toContain('REJECTED:LOCK_HELD');
  }

  // While the single winner holds the lock, another attempt still fails closed (no lost replacement lock)
  await expect(
    withExecutionLock({ lockPaths, mode: 'shift', repoPath: repoDir }, async () => 'nope'),
  ).rejects.toThrow(ExecutionLockError);

  // Release the winner cleanly -> next acquisition succeeds
  winners[0]!.child.stdin.end();
  await new Promise<void>(resolvePromise => winners[0]!.child.once('exit', () => resolvePromise()));
  expect(await withExecutionLock({ lockPaths, mode: 'shift', repoPath: repoDir }, async () => 'acquired')).toBe('acquired');
});

it('inventories interrupted PATCHING, promotionIntent, owned/locked/drifted/unrelated worktrees, ambiguous artifacts, and Git locks without deleting anything', async () => {
  const store = new CheckpointStore(statePath);
  const logger = new Logger({ path: logPath });
  await store.loadOrInit(['src/a.ts', 'src/b.ts'], { repoPath: repoDir });
  await store.transition('src/a.ts', 'SCANNED');
  await store.transition('src/a.ts', 'TRIAGED');
  await store.transition('src/a.ts', 'PATCHING', {
    attempts: 1,
    surgeonState: {
      promotionIntent: {
        clusterKey: 'k1',
        diffHash: 'hash1',
        baseSha: 'base1',
        expectedTestPath: 'tests/a.test.ts',
      },
    },
  });
  await store.transition('src/b.ts', 'SCANNED');
  await store.transition('src/b.ts', 'TRIAGED');
  await store.transition('src/b.ts', 'PATCHING', { attempts: 1 });

  // Owned clean worktree
  const ownedWt = await createShardWorktree(repoDir, 'src/a.ts');
  // Owned locked worktree
  const lockedWt = await createShardWorktree(repoDir, 'src/locked.ts');
  await git(repoDir, ['worktree', 'lock', lockedWt.worktreePath]);
  // Owned worktree with unexpected commit
  const driftedWt = await createShardWorktree(repoDir, 'src/drifted.ts');
  await writeFile(join(driftedWt.worktreePath, 'tests', 'a.test.ts'), '// committed\n', 'utf8');
  await git(driftedWt.worktreePath, ['add', 'tests/a.test.ts']);
  await git(driftedWt.worktreePath, ['commit', '-m', 'unexpected commit']);

  // Ambiguous artifacts inside .nightshift-worktrees
  const unregisteredDir = join(repoDir, '.nightshift-worktrees', 'stray-dir');
  await mkdir(unregisteredDir, { recursive: true });
  await writeFile(join(unregisteredDir, 'keep.txt'), 'preserve me', 'utf8');
  const straySymlink = join(repoDir, '.nightshift-worktrees', 'stray-link');
  await symlink(unregisteredDir, straySymlink);

  // Unrelated registered worktree outside .nightshift-worktrees
  const unrelatedWt = join(tempRoot, 'human-worktree');
  await git(repoDir, ['worktree', 'add', '-b', 'feature/human', unrelatedWt]);

  // Active/uncertain Git index.lock
  const gitIndexLock = join(repoDir, '.git', 'index.lock');
  await writeFile(gitIndexLock, '', 'utf8');

  try {
    const fixedNow = new Date('2026-12-17T04:30:00.000Z');
    const inventory = await inspectRecoveryInventory({
      repoPath: repoDir,
      store,
      logger,
      now: () => fixedNow,
    });

    expect(inventory.detectedAt).toBe('2026-12-17T04:30:00.000Z');
    expect(inventory.interruptedPatching).toHaveLength(2);
    expect(inventory.interruptedPatching.find(r => r.shardId === 'src/a.ts')?.hasPromotionIntent).toBe(true);
    expect(inventory.interruptedPatching.find(r => r.shardId === 'src/b.ts')?.hasPromotionIntent).toBe(false);

    expect(inventory.ownedWorktrees).toHaveLength(1);
    expect(inventory.ownedWorktrees[0]?.shardId).toBe('src/a.ts');
    expect(inventory.lockedWorktrees).toHaveLength(1);
    expect(inventory.unexpectedCommitWorktrees).toHaveLength(1);
    expect(inventory.ambiguousArtifacts).toHaveLength(2);
    expect(inventory.unrelatedWorktrees).toHaveLength(1);
    expect(inventory.gitLocks).toHaveLength(1);
    expect(inventory.gitLocks[0]?.path).toBe(gitIndexLock);

    // Everything preserved untouched (no blanket pruning, no state completion)
    expect(await exists(ownedWt.worktreePath)).toBe(true);
    expect(await exists(lockedWt.worktreePath)).toBe(true);
    expect(await exists(driftedWt.worktreePath)).toBe(true);
    expect(await exists(unregisteredDir)).toBe(true);
    expect(await exists(unrelatedWt)).toBe(true);
    expect(await exists(gitIndexLock)).toBe(true);
    const saved = await store.load();
    expect(saved?.shards['src/a.ts']?.state).toBe('PATCHING');
    expect(saved?.shards['src/b.ts']?.state).toBe('PATCHING');

    const logText = await readFile(logPath, 'utf8');
    expect(logText).toContain('recovery-interrupted-patching');
    expect(logText).toContain('recovery-inventory');
  } finally {
    await rm(gitIndexLock, { force: true });
    await git(repoDir, ['worktree', 'unlock', lockedWt.worktreePath]).catch(() => undefined);
    await removeShardWorktree(repoDir, ownedWt.worktreePath, ownedWt.branchName).catch(() => undefined);
    await removeShardWorktree(repoDir, lockedWt.worktreePath, lockedWt.branchName).catch(() => undefined);
  }
});
