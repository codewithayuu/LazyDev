import { execFile } from 'node:child_process';
import { resolveExecutableOnPath } from '../utils/executable.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export { isExecutableFile, resolveExecutableOnPath } from '../utils/executable.js';

const POSIX_SH_BIN = '/bin/sh';

export interface SafeExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorCode?: string;
}

export async function execFileSafe(
  bin: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
  },
): Promise<SafeExecResult> {
  const sourceEnv = options.env ?? process.env;
  return new Promise((resolvePromise) => {
    try {
      execFile(
        bin,
        [...args],
        {
          cwd: options.cwd,
          shell: false,
          timeout: options.timeoutMs,
          encoding: 'utf8',
          ...(options.env ? { env: options.env } : {}),
          maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolvePromise({
              exitCode: 0,
              stdout: stdout ?? '',
              stderr: stderr ?? '',
              timedOut: false,
            });
            return;
          }
          const err = error as NodeJS.ErrnoException & {
            code?: number | string;
            killed?: boolean;
            signal?: string;
          };
          const timedOut = err.killed === true || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT';
          const exitCode = typeof err.code === 'number' ? err.code : 1;
          const errorCode = typeof err.code === 'string' ? err.code : undefined;
          resolvePromise({
            exitCode,
            stdout: stdout ?? '',
            stderr: redactSecrets((stderr ?? err.message).slice(0, 8192), sourceEnv),
            timedOut,
            ...(errorCode ? { errorCode } : {}),
          });
        },
      );
    } catch (syncError) {
      const err = syncError as NodeJS.ErrnoException;
      const errorCode = typeof err.code === 'string' ? err.code : undefined;
      resolvePromise({
        exitCode: 1,
        stdout: '',
        stderr: redactSecrets((err.message || String(syncError)).slice(0, 8192), sourceEnv),
        timedOut: false,
        ...(errorCode ? { errorCode } : {}),
      });
    }
  });
}

export async function runPnpm(
  args: readonly string[],
  options: {
    cwd: string;
    timeoutMs: number;
    pnpmBin?: string;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
  },
): Promise<SafeExecResult> {
  const sourceEnv = options.env ?? process.env;
  const requested = options.pnpmBin ?? 'pnpm';
  const resolvedBin = await resolveExecutableOnPath(requested, sourceEnv);
  if (!resolvedBin) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `pnpm executable not found (${requested})`,
      timedOut: false,
    };
  }

  const direct = await execFileSafe(resolvedBin, args, options);
  if (direct.errorCode === 'ENOEXEC') {
    return execFileSafe(POSIX_SH_BIN, [resolvedBin, ...args], options);
  }
  return direct;
}
