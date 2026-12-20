import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { SurgeonContext } from '../crew/surgeonContext.js';
import { WORKTREE_DIR, type ShardWorktreeHandle } from '../git/worktree.js';
import { execResolvedFile } from '../utils/executable.js';
import { redactSensitiveAssignments } from '../utils/redactAssignment.js';

export const TIRION_PROVIDER_PROFILE = 'chatgpt';
export const TIRION_PROVIDER_VENDOR = 'openai_codex';
export const TIRION_BASE_MODEL = 'gpt-6-luna';
export const TIRION_REASONING_EFFORT = 'max';
export const TIRION_PERMISSION_MODE = 'fail-on-ask';
export const TIRION_DEFAULT_TIMEOUT_SEC = 240;
export const MAX_FEEDBACK_CHARS = 2000;

const ALLOWED_HOST_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'TIRION_VORTEX_TOKEN',
  'TIRION_VORTEX_CLOUD',
  'TIRION_VORTEX_ORGANIZATION',
  'TIRION_VORTEX_PROJECT',
] as const;

const SENSITIVE_CREDENTIAL = /\b(?:Bearer\s+|Basic\s+|sk-|gh[pousr]_|github_pat_|sq[apu]_)[\w.+/=-]+/gi;

export type TirionWorkerErrorCode =
  | 'INVALID_ATTEMPT'
  | 'UNSAFE_WORKTREE'
  | 'PERMISSION_DENIED'
  | 'TIRION_TIMEOUT'
  | 'TIRION_FAILED'
  | 'MODEL_MISMATCH'
  | 'MALFORMED_RESULT';

export class TirionWorkerError extends Error {
  readonly code: TirionWorkerErrorCode;

  constructor(code: TirionWorkerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TirionWorkerError';
    this.code = code;
  }
}

export interface TirionSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface TirionSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export type TirionProcessRunner = (
  command: string,
  args: readonly string[],
  options: TirionSpawnOptions,
) => Promise<TirionSpawnResult>;

export interface TirionWorkerOptions {
  worktree: ShardWorktreeHandle;
  context: SurgeonContext;
  attempt: 1 | 2;
  sessionId?: string;
  feedback?: string;
  timeoutSec?: number;
  hardTimeoutMs?: number;
  tirionBin?: string;
  env?: NodeJS.ProcessEnv;
  runner?: TirionProcessRunner;
}

export type TirionUsage =
  | {
      status: 'measured';
      inputTokens: number;
      outputTokens: number;
      reasoningOutputTokens: number;
      estimatedUsdMicros: number;
    }
  | {
      status: 'unknown';
      reason: string;
    };

export interface TirionObservedIdentity {
  provider?: string;
  configuredModel?: string;
  effectiveModel?: string;
  reasoningEffort?: string;
}

export interface TirionWorkerResult {
  attempt: 1 | 2;
  sessionId: string;
  outcomeStatus: string;
  finalText: string;
  observedIdentity: TirionObservedIdentity;
  usage: TirionUsage;
  verified: false;
  worktreePath: string;
  args: string[];
}

export function buildTirionEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_HOST_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      cleanEnv[key] = value;
    }
  }
  return cleanEnv;
}

export function redactSecrets(text: string, sourceEnv: NodeJS.ProcessEnv = process.env): string {
  let safe = text;
  for (const [name, value] of Object.entries(sourceEnv)) {
    if (value && value.length >= 4 && /(?:token|key|secret|password|authorization)/i.test(name)) {
      safe = safe.replaceAll(value, '[REDACTED]');
    }
  }
  return redactSensitiveAssignments(safe, true).replace(SENSITIVE_CREDENTIAL, '[REDACTED]');
}

export function buildTirionArgs(options: {
  context: SurgeonContext;
  attempt: number;
  sessionId?: string;
  feedback?: string;
  timeoutSec?: number;
}): string[] {
  if (options.attempt !== 1 && options.attempt !== 2) {
    throw new TirionWorkerError('INVALID_ATTEMPT', `Attempt must be 1 or 2, received ${options.attempt}`);
  }
  const timeoutSec = options.timeoutSec ?? TIRION_DEFAULT_TIMEOUT_SEC;
  if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1) {
    throw new TirionWorkerError('INVALID_ATTEMPT', `timeoutSec must be a positive integer, received ${timeoutSec}`);
  }
  const testPath = options.context.testPath;
  if (
    !testPath ||
    testPath.startsWith('src/') ||
    testPath.includes('..') ||
    !(/^(?:tests\/.+\.(?:test|spec|test-d)\.[cm]?[jt]sx?|.*\/[^/]+\.test\.ts|[^/]+\.test\.ts)$/.test(testPath))
  ) {
    throw new TirionWorkerError('PERMISSION_DENIED', `Tirion test write allowlist rejected testPath: ${testPath}`);
  }

  let prompt = options.context.prompt;
  const args: string[] = [
    '--build-provider-profile', TIRION_PROVIDER_PROFILE,
    '--build-base-model', TIRION_BASE_MODEL,
    '--reasoning-effort', TIRION_REASONING_EFFORT,
    '--prompt-permission-mode', TIRION_PERMISSION_MODE,
    '--format', 'result-json',
    '--timeout', String(timeoutSec),
  ];

  if (options.attempt === 2) {
    if (!options.sessionId || options.sessionId.trim().length === 0) {
      throw new TirionWorkerError('INVALID_ATTEMPT', 'Attempt 2 requires a prior sessionId for --resume');
    }
    const rawFeedback = (options.feedback ?? '').trim();
    if (rawFeedback.length === 0) {
      throw new TirionWorkerError('INVALID_ATTEMPT', 'Attempt 2 requires bounded failure feedback');
    }
    const boundedFeedback = rawFeedback.slice(0, MAX_FEEDBACK_CHARS);
    args.push('--resume', options.sessionId);
    prompt = [
      `Retry attempt 2 for ${options.context.testPath}.`,
      `Previous verification feedback:\n${boundedFeedback}`,
      '',
      options.context.prompt,
    ].join('\n');
  }

  args.push('--prompt', prompt);
  return args;
}

export async function runTirionWorker(options: TirionWorkerOptions): Promise<TirionWorkerResult> {
  const args = buildTirionArgs({
    context: options.context,
    attempt: options.attempt,
    sessionId: options.sessionId,
    feedback: options.feedback,
    timeoutSec: options.timeoutSec,
  });

  const safeCwd = await assertRegisteredShardWorktree(options.worktree);
  const sourceEnv = options.env ?? process.env;
  const cleanEnv = buildTirionEnv(sourceEnv);
  const command = options.tirionBin ?? 'tirion';
  const timeoutSec = options.timeoutSec ?? TIRION_DEFAULT_TIMEOUT_SEC;
  const timeoutMs = options.hardTimeoutMs ?? (timeoutSec + 15) * 1000;
  const runner = options.runner ?? spawnTirionProcess;

  const result = await runner(command, args, {
    cwd: safeCwd,
    env: cleanEnv,
    timeoutMs,
  });

  if (result.timedOut) {
    throw new TirionWorkerError(
      'TIRION_TIMEOUT',
      `Tirion worker timed out after ${timeoutMs}ms`,
    );
  }

  const parsed = parseTirionResultOutput(
    result.stdout,
    result.stderr,
    result.exitCode,
    sourceEnv,
    result.signal,
  );
  return {
    attempt: options.attempt,
    sessionId: parsed.sessionId,
    outcomeStatus: parsed.outcomeStatus,
    finalText: parsed.finalText,
    observedIdentity: parsed.observedIdentity,
    usage: parsed.usage,
    verified: false,
    worktreePath: safeCwd,
    args,
  };
}

export function parseTirionResultOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  signal: NodeJS.Signals | null = null,
): {
  sessionId: string;
  outcomeStatus: string;
  finalText: string;
  observedIdentity: TirionObservedIdentity;
  usage: TirionUsage;
} {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch (cause) {
    const safeErr = redactSecrets(stderr.trim(), sourceEnv);
    if (signal !== null || exitCode !== 0) {
      const codeDesc = signal ? `signal ${signal}` : `code ${exitCode ?? 'null'}`;
      throw new TirionWorkerError(
        'TIRION_FAILED',
        `Tirion exited with ${codeDesc}${safeErr ? `: ${safeErr}` : ''}`,
        { cause },
      );
    }
    throw new TirionWorkerError('MALFORMED_RESULT', 'Tirion stdout is not valid result-json', { cause });
  }

  if (!isPlainObject(payload) || typeof payload.session_id !== 'string' ||
      payload.session_id.length === 0 || !isPlainObject(payload.outcome) ||
      typeof payload.outcome.status !== 'string') {
    throw new TirionWorkerError('MALFORMED_RESULT', 'Tirion result-json missing session_id or outcome');
  }

  const permissions = isPlainObject(payload.permissions) ? payload.permissions : undefined;
  const deniedCount = typeof permissions?.denied === 'number' ? permissions.denied : 0;
  if (payload.outcome.status === 'permission_fail' ||
      payload.exit_classification === 'permission_denied' ||
      deniedCount > 0) {
    throw new TirionWorkerError(
      'PERMISSION_DENIED',
      `Tirion denied a permission request under ${TIRION_PERMISSION_MODE}`,
    );
  }

  if (payload.outcome.status === 'timeout' || payload.exit_classification === 'timeout') {
    throw new TirionWorkerError('TIRION_TIMEOUT', 'Tirion reported a timeout outcome');
  }

  if (payload.exit_code !== undefined &&
      (typeof payload.exit_code !== 'number' || !Number.isSafeInteger(payload.exit_code))) {
    throw new TirionWorkerError('MALFORMED_RESULT', 'Tirion result-json has non-integer exit_code');
  }

  const safeStatus = redactSecrets(payload.outcome.status, sourceEnv);
  if (signal !== null || exitCode !== 0 ||
      (payload.exit_code !== undefined && payload.exit_code !== 0) ||
      (payload.outcome.status !== 'completed' && payload.outcome.status !== 'success')) {
    const safeErr = redactSecrets(stderr.trim(), sourceEnv);
    const exitDesc = signal ? `signal ${signal}` : `osExit=${exitCode ?? 'null'}, jsonExit=${payload.exit_code ?? 'absent'}`;
    throw new TirionWorkerError(
      'TIRION_FAILED',
      `Tirion failed (${safeStatus}, ${exitDesc})${safeErr ? `: ${safeErr}` : ''}`,
    );
  }

  if (typeof payload.final_text !== 'string') {
    throw new TirionWorkerError('MALFORMED_RESULT', 'Tirion result-json missing final_text');
  }

  const observedIdentity = validateAndExtractIdentity(payload, sourceEnv);
  const usage = extractUsage(payload.usage);

  return {
    sessionId: redactSecrets(payload.session_id, sourceEnv),
    outcomeStatus: safeStatus,
    finalText: redactSecrets(payload.final_text, sourceEnv),
    observedIdentity,
    usage,
  };
}

function validateAndExtractIdentity(
  payload: Record<string, unknown>,
  sourceEnv: NodeJS.ProcessEnv,
): TirionObservedIdentity {
  const provider = optionalStringField(payload, 'provider');
  const configuredModel = optionalStringField(payload, 'configured_model');
  const effectiveModel = optionalStringField(payload, 'effective_model');
  let reasoningEffort = optionalStringField(payload, 'reasoning_effort');

  if (provider !== undefined && provider !== TIRION_PROVIDER_VENDOR) {
    throw new TirionWorkerError(
      'MODEL_MISMATCH',
      `Unexpected Tirion provider: ${redactSecrets(provider, sourceEnv)}`,
    );
  }
  if (configuredModel !== undefined && configuredModel !== TIRION_BASE_MODEL) {
    throw new TirionWorkerError(
      'MODEL_MISMATCH',
      `Unexpected Tirion configured_model: ${redactSecrets(configuredModel, sourceEnv)}`,
    );
  }
  if (effectiveModel !== undefined && effectiveModel !== TIRION_BASE_MODEL) {
    throw new TirionWorkerError(
      'MODEL_MISMATCH',
      `Unexpected Tirion effective_model: ${redactSecrets(effectiveModel, sourceEnv)}`,
    );
  }
  if (reasoningEffort !== undefined && reasoningEffort !== TIRION_REASONING_EFFORT) {
    throw new TirionWorkerError(
      'MODEL_MISMATCH',
      `Unexpected Tirion reasoning_effort: ${redactSecrets(reasoningEffort, sourceEnv)}`,
    );
  }

  const taskRequests = extractTaskProviderRequests(payload.usage);
  for (const req of taskRequests) {
    const reqProvider = optionalStringField(req, 'requested_provider');
    const reqProfile = optionalStringField(req, 'provider_profile');
    const reqModel = optionalStringField(req, 'requested_model');
    const servedModel = optionalStringField(req, 'served_model');
    const reqEffort = optionalStringField(req, 'reasoning_effort');

    if (reqProvider !== undefined && reqProvider !== TIRION_PROVIDER_VENDOR) {
      throw new TirionWorkerError(
        'MODEL_MISMATCH',
        `Unexpected request provider: ${redactSecrets(reqProvider, sourceEnv)}`,
      );
    }
    if (reqProfile !== undefined && reqProfile !== TIRION_PROVIDER_PROFILE) {
      throw new TirionWorkerError(
        'MODEL_MISMATCH',
        `Unexpected provider_profile: ${redactSecrets(reqProfile, sourceEnv)}`,
      );
    }
    if ((reqModel !== undefined && reqModel !== TIRION_BASE_MODEL) ||
        (servedModel !== undefined && servedModel !== TIRION_BASE_MODEL)) {
      const bad = servedModel !== undefined && servedModel !== TIRION_BASE_MODEL ? servedModel : reqModel!;
      throw new TirionWorkerError(
        'MODEL_MISMATCH',
        `Unexpected request model: ${redactSecrets(bad, sourceEnv)}`,
      );
    }
    if (reqEffort !== undefined) {
      if (reqEffort !== TIRION_REASONING_EFFORT) {
        throw new TirionWorkerError(
          'MODEL_MISMATCH',
          `Unexpected request reasoning_effort: ${redactSecrets(reqEffort, sourceEnv)}`,
        );
      }
      reasoningEffort ??= reqEffort;
    }
  }

  return {
    ...(provider === undefined ? {} : { provider }),
    ...(configuredModel === undefined ? {} : { configuredModel }),
    ...(effectiveModel === undefined ? {} : { effectiveModel }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

function extractTaskProviderRequests(rawUsage: unknown): Array<Record<string, unknown>> {
  if (!isPlainObject(rawUsage)) return [];
  const lane = isPlainObject(rawUsage.turn)
    ? rawUsage.turn
    : isPlainObject(rawUsage.session)
      ? rawUsage.session
      : rawUsage;
  if (!Array.isArray(lane.provider_requests)) return [];
  return lane.provider_requests.filter(
    (item): item is Record<string, unknown> =>
      isPlainObject(item) && (item.lane === undefined || item.lane === 'task'),
  );
}

function extractUsage(rawUsage: unknown): TirionUsage {
  if (rawUsage === undefined) {
    return { status: 'unknown', reason: 'Usage block absent from result-json' };
  }
  if (!isPlainObject(rawUsage)) {
    throw new TirionWorkerError('MALFORMED_RESULT', 'Tirion result-json usage must be an object');
  }

  const source = isPlainObject(rawUsage.turn)
    ? rawUsage.turn
    : isPlainObject(rawUsage.session)
      ? rawUsage.session
      : rawUsage;

  const hasCost = source.estimated_usd_micros !== undefined;
  const hasTokens = source.input_tokens !== undefined || source.output_tokens !== undefined;
  if (!hasCost && !hasTokens) {
    return { status: 'unknown', reason: 'Usage metrics absent from result-json' };
  }

  return {
    status: 'measured',
    inputTokens: requiredNonNegInt(source.input_tokens, 'input_tokens'),
    outputTokens: requiredNonNegInt(source.output_tokens, 'output_tokens'),
    reasoningOutputTokens: optionalNonNegInt(source.reasoning_output_tokens, 'reasoning_output_tokens'),
    estimatedUsdMicros: requiredNonNegInt(source.estimated_usd_micros, 'estimated_usd_micros'),
  };
}

function optionalStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new TirionWorkerError('MALFORMED_RESULT', `Expected string for ${key}`);
  }
  return value;
}

function requiredNonNegInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TirionWorkerError('MALFORMED_RESULT', `Invalid non-negative integer for usage.${field}`);
  }
  return value;
}

function optionalNonNegInt(value: unknown, field: string): number {
  if (value === undefined) return 0;
  return requiredNonNegInt(value, field);
}

async function assertRegisteredShardWorktree(worktree: ShardWorktreeHandle): Promise<string> {
  if (!worktree || typeof worktree.repoRoot !== 'string' || typeof worktree.worktreePath !== 'string') {
    throw new TirionWorkerError('UNSAFE_WORKTREE', 'Valid ShardWorktreeHandle is required');
  }
  const repoRoot = await realpath(resolve(worktree.repoRoot));
  const worktreeRoot = resolve(repoRoot, WORKTREE_DIR);
  const resolvedCwd = resolve(worktree.worktreePath);

  if (dirname(resolvedCwd) !== worktreeRoot) {
    throw new TirionWorkerError('UNSAFE_WORKTREE', `Worktree cwd must be inside ${WORKTREE_DIR}: ${worktree.worktreePath}`);
  }
  const linkInfo = await lstat(resolvedCwd).catch(() => null);
  if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isDirectory()) {
    throw new TirionWorkerError('UNSAFE_WORKTREE', `Worktree cwd must be an existing non-symlink directory: ${worktree.worktreePath}`);
  }
  const canonicalCwd = await realpath(resolvedCwd);
  const registeredBranch = await findWorktreeBranch(repoRoot, canonicalCwd);
  if (registeredBranch !== `refs/heads/${worktree.branchName}`) {
    throw new TirionWorkerError(
      'UNSAFE_WORKTREE',
      `Worktree cwd is not registered on ${worktree.branchName}: ${worktree.worktreePath}`,
    );
  }
  return canonicalCwd;
}

async function findWorktreeBranch(repoRoot: string, canonicalTarget: string): Promise<string | undefined> {
  const { stdout } = await execResolvedFile('git', ['worktree', 'list', '--porcelain', '-z'], {
    cwd: repoRoot,
  });

  const tokens = stdout.split('\0');
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  for (const token of tokens) {
    if (token === '') {
      if (currentPath && (await safeRealpath(currentPath)) === canonicalTarget) {
        return currentBranch;
      }
      currentPath = undefined;
      currentBranch = undefined;
      continue;
    }
    if (token.startsWith('worktree ')) currentPath = token.slice('worktree '.length);
    else if (token.startsWith('branch ')) currentBranch = token.slice('branch '.length);
  }
  return undefined;
}

async function spawnTirionProcess(
  command: string,
  args: readonly string[],
  options: TirionSpawnOptions,
): Promise<TirionSpawnResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 500);
    }, options.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (error) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      rejectPromise(new TirionWorkerError('TIRION_FAILED', `Failed to spawn tirion: ${error.message}`, { cause: error }));
    });

    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode,
        signal,
        timedOut,
      });
    });
  });
}

async function safeRealpath(targetPath: string): Promise<string | undefined> {
  try {
    return await realpath(targetPath);
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
