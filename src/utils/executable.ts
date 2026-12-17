import { execFile, type ExecFileOptions } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!command.trim()) return undefined;
  if (isAbsolute(command) || command.includes('/')) {
    const abs = resolve(command);
    return (await isExecutableFile(abs)) ? abs : undefined;
  }
  const pathValue = env.PATH ?? '';
  for (const dir of pathValue.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export function createEnoentError(command: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${command} ENOENT`), {
    code: 'ENOENT',
    syscall: `spawn ${command}`,
    path: command,
  });
}

export async function requireExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const resolved = await resolveExecutableOnPath(command, env);
  if (!resolved) {
    throw createEnoentError(command);
  }
  return resolved;
}

export async function execResolvedFile(
  command: string,
  args: readonly string[],
  options: ExecFileOptions & { env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  const resolvedBin = await requireExecutableOnPath(command, options.env ?? process.env);
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      resolvedBin,
      [...args],
      {
        ...options,
        shell: false,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}
