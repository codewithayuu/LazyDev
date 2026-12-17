import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { resolveExecutableOnPath } from '../utils/executable.js';

export type ExecutionLockErrorCode = 'LOCK_HELD' | 'LOCK_CONTENDED' | 'LOCK_CORRUPT';

export class ExecutionLockError extends Error {
  readonly code: ExecutionLockErrorCode;

  constructor(code: ExecutionLockErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExecutionLockError';
    this.code = code;
  }
}

export interface ExecutionLockRecord {
  pid: number;
  acquiredAt: string;
  mode: string;
  repoPath: string;
}

export interface AcquiredLock {
  lockPath: string;
  record: ExecutionLockRecord;
  release: () => Promise<void>;
}

async function readLockMetadata(lockPath: string): Promise<Partial<ExecutionLockRecord> | undefined> {
  try {
    const raw = await readFile(lockPath, 'utf8');
    if (!raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as Partial<ExecutionLockRecord>;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function acquireExecutionLock(
  lockPath: string,
  options: { mode: string; repoPath: string },
): Promise<AcquiredLock> {
  const resolvedLock = resolve(lockPath);
  await mkdir(dirname(resolvedLock), { recursive: true });

  const record: ExecutionLockRecord = {
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
    mode: options.mode,
    repoPath: options.repoPath,
  };

  const flockBin = await resolveExecutableOnPath('flock');
  if (!flockBin) {
    throw new ExecutionLockError(
      'LOCK_CONTENDED',
      `Failed to spawn flock for ${resolvedLock}: spawn flock ENOENT`,
    );
  }

  // Crash-released OS flock held by a dedicated helper bound to parent stdin pipe.
  // Parent SIGKILL closes stdin -> helper exits -> kernel immediately releases flock.
  // Child workers spawned by parent do not inherit any lock fd.
  const helper = spawn(
    flockBin,
    ['-n', resolvedLock, '/bin/sh', '-c', 'printf "1\\n"; exec cat'],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    },
  );

  const acquired = await new Promise<boolean>((resolvePromise, rejectPromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    helper.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (!settled && stdout.includes('1\n')) {
        settled = true;
        resolvePromise(true);
      }
    });
    helper.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    helper.once('error', (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(
        new ExecutionLockError(
          'LOCK_CONTENDED',
          `Failed to spawn flock for ${resolvedLock}: ${error.message}`,
          { cause: error },
        ),
      );
    });
    helper.once('exit', (code) => {
      if (settled) return;
      settled = true;
      if (code === 1) {
        resolvePromise(false);
      } else {
        rejectPromise(
          new ExecutionLockError(
            'LOCK_CONTENDED',
            `Execution lock helper exited unexpectedly (${String(code)}) for ${resolvedLock}: ${stderr.trim()}`,
          ),
        );
      }
    });
  });

  if (!acquired) {
    const holder = await readLockMetadata(resolvedLock);
    const holderDetail = holder?.pid
      ? ` by pid=${holder.pid} (mode=${holder.mode ?? 'unknown'}, acquiredAt=${holder.acquiredAt ?? 'unknown'})`
      : '';
    throw new ExecutionLockError('LOCK_HELD', `Execution lock held at ${resolvedLock}${holderDetail}`);
  }

  await writeFile(resolvedLock, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    .catch(() => undefined);

  let released = false;
  return {
    lockPath: resolvedLock,
    record,
    release: async () => {
      if (released) return;
      released = true;
      await new Promise<void>((resolvePromise) => {
        if (helper.exitCode !== null || helper.signalCode !== null) {
          resolvePromise();
          return;
        }
        const timer = setTimeout(() => {
          helper.kill('SIGKILL');
        }, 1_000);
        helper.once('exit', () => {
          clearTimeout(timer);
          resolvePromise();
        });
        helper.stdin?.end();
      });
    },
  };
}

export async function resolveExecutionLockPaths(
  repoPath: string,
  checkpointPath: string,
  options?: { requireRepoLock?: boolean },
): Promise<string[]> {
  const paths = new Set<string>([
    join(dirname(resolve(checkpointPath)), 'nightshift.lock'),
  ]);

  const gitBin = await resolveExecutableOnPath('git');
  const gitCommonDir = gitBin
    ? await new Promise<string | undefined>((resolvePromise) => {
      execFile(
        gitBin,
        ['rev-parse', '--git-common-dir'],
        { cwd: repoPath, shell: false, timeout: 5_000, encoding: 'utf8' },
        (error, stdout) => {
          if (error || !stdout.trim()) resolvePromise(undefined);
          else resolvePromise(resolve(repoPath, stdout.trim()));
        },
      );
    })
    : undefined;

  if (!gitCommonDir) {
    if (options?.requireRepoLock) {
      throw new ExecutionLockError(
        'LOCK_CONTENDED',
        `Failed to resolve target Git common-dir lock path for ${repoPath}`,
      );
    }
  } else {
    paths.add(join(gitCommonDir, 'nightshift.lock'));
  }

  return [...paths].sort((a, b) => a.localeCompare(b));
}

export async function withExecutionLock<T>(
  options: {
    lockPaths: readonly string[];
    mode: string;
    repoPath: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(options.lockPaths.map(p => resolve(p)))].sort((a, b) => a.localeCompare(b));
  const acquired: AcquiredLock[] = [];
  try {
    for (const lockPath of ordered) {
      acquired.push(await acquireExecutionLock(lockPath, {
        mode: options.mode,
        repoPath: options.repoPath,
      }));
    }
    return await fn();
  } finally {
    for (let i = acquired.length - 1; i >= 0; i -= 1) {
      await acquired[i]!.release().catch(() => undefined);
    }
  }
}
