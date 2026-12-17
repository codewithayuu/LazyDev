import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  StrykerError,
  ensureValidLineRange,
  ensureValidRunOptions,
  ensureValidSourcePath,
  formatMutateArgument,
  getInlineMutateTarget,
  resolveStrykerBinary,
  type StrykerExec,
  type StrykerExecOptions,
  type StrykerExecResult,
  type StrykerRunOptions,
  type StrykerRunResult,
} from './types.js';
import { parseMutationReport } from './parser.js';

interface ReportStat {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
}

export async function runStryker(options: StrykerRunOptions): Promise<StrykerRunResult> {
  ensureValidRunOptions(options);
  const { filePath, lineRange: inlineRange } = getInlineMutateTarget(options.mutate);
  ensureValidSourcePath(filePath);
  if (inlineRange && options.lineRange) {
    throw new StrykerError('INVALID_TARGET', 'Specify a line range either inline or with lineRange, not both');
  }
  if (options.lineRange) ensureValidLineRange(options.lineRange);

  const lineRange = inlineRange ?? options.lineRange;
  const mutateArg = formatMutateArgument(filePath, lineRange);
  const repoPath = resolve(options.repoPath);
  const command = resolveStrykerBinary(repoPath);
  try {
    await access(command, constants.F_OK);
  } catch (cause) {
    throw new StrykerError('PROCESS_FAILED', `Local Stryker binary not found: ${command}`, { cause });
  }

  const args = [
    'run',
    '--testRunner', 'vitest',
    '--appendPlugins', '@stryker-mutator/vitest-runner',
    '--reporters', 'json',
    '--incremental',
    ...(options.force ? ['--force'] : []),
    ...(options.concurrency ? ['--concurrency', String(options.concurrency)] : []),
    '--mutate', mutateArg,
  ];
  const reportPath = resolve(repoPath, options.reportPath ?? 'reports/mutation/mutation.json');
  const before = await readReportStat(reportPath);
  const startedAtNs = BigInt(Date.now()) * 1_000_000n;
  const execute = options.exec ?? executeWithExecFile;
  const execOptions: StrykerExecOptions = {
    cwd: repoPath,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    shell: false,
  };

  let processResult: StrykerExecResult;
  try {
    processResult = await execute(command, args, execOptions);
  } catch (cause) {
    const details = processFailureDetails(cause);
    const timeoutMessage = isTimedOut(cause) ? ' (timed out)' : '';
    throw new StrykerError(
      'PROCESS_FAILED',
      `Stryker process failed${timeoutMessage}: ${details}`,
      { cause },
    );
  }
  if (processResult.code !== undefined && processResult.code !== 0) {
    throw new StrykerError(
      'PROCESS_FAILED',
      `Stryker process exited with code ${processResult.code}${processResult.stderr ? `: ${processResult.stderr.trim()}` : ''}`,
    );
  }

  const after = await readReportStat(reportPath);
  if (!after || !wasUpdatedSinceRun(before, after, startedAtNs)) {
    throw new StrykerError('MISSING_STALE_OUTPUT', `Stryker report is missing or stale: ${reportPath}`);
  }

  let rawReport: string;
  try {
    rawReport = await readFile(reportPath, 'utf8');
  } catch (cause) {
    throw new StrykerError('MISSING_STALE_OUTPUT', `Unable to read Stryker report: ${reportPath}`, { cause });
  }

  const report = parseMutationReport(rawReport, filePath);
  const baselineFingerprint = report.baselineFingerprints?.[filePath];
  return {
    command,
    args,
    reportPath,
    report,
    clusters: report.clusters,
    statusCounts: report.statusCounts,
    ...(baselineFingerprint === undefined ? {} : { baselineFingerprint }),
  };
}

async function executeWithExecFile(
  command: string,
  args: string[],
  options: StrykerExecOptions,
): Promise<StrykerExecResult> {
  const runDirect = (cmd: string, cmdArgs: string[]): Promise<StrykerExecResult> =>
    new Promise((resolvePromise, rejectPromise) => {
      execFile(cmd, cmdArgs, {
        cwd: options.cwd,
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        shell: false,
        encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          Object.assign(err, { stdout, stderr });
          rejectPromise(err);
          return;
        }
        resolvePromise({ stdout, stderr, code: 0 });
      });
    });

  try {
    return await runDirect(command, args);
  } catch (error) {
    if (isErrnoCode(error, 'ENOEXEC')) {
      return await runDirect('/bin/sh', [command, ...args]);
    }
    throw error;
  }
}

async function readReportStat(path: string): Promise<ReportStat | null> {
  try {
    const result = await stat(path, { bigint: true });
    return { mtimeNs: result.mtimeNs, ctimeNs: result.ctimeNs, size: result.size, ino: result.ino };
  } catch (cause) {
    if (isErrnoCode(cause, 'ENOENT')) return null;
    throw new StrykerError('MISSING_STALE_OUTPUT', `Unable to inspect Stryker report: ${path}`, { cause });
  }
}

function wasUpdatedSinceRun(before: ReportStat | null, after: ReportStat, startedAtNs: bigint): boolean {
  const changed = before === null || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
    before.size !== after.size || before.ino !== after.ino;
  const timestampIsNew = after.mtimeNs >= startedAtNs || after.ctimeNs >= startedAtNs;
  return changed && timestampIsNew;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function isTimedOut(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const details = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return details.code === 'ETIMEDOUT' || details.killed === true || details.signal === 'SIGTERM';
}

function processFailureDetails(error: unknown): string {
  if (error instanceof Error) {
    const details = error as Error & { stderr?: unknown };
    const stderr = typeof details.stderr === 'string' ? details.stderr.trim() : '';
    return stderr ? `${error.message}: ${stderr}` : error.message;
  }
  return String(error);
}

export function createStrykerExec(
  runner: StrykerExec,
): StrykerExec {
  return (command, args, options) => runner(command, args, options);
}
