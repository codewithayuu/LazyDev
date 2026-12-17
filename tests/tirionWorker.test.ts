import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildSurgeonContext, type SurgeonContext } from '../src/crew/surgeonContext.js';
import { createShardWorktree, removeShardWorktree, type ShardWorktreeHandle } from '../src/git/worktree.js';
import {
  MAX_FEEDBACK_CHARS,
  TIRION_BASE_MODEL,
  TIRION_PROVIDER_PROFILE,
  TIRION_REASONING_EFFORT,
  TirionWorkerError,
  buildTirionArgs,
  buildTirionEnv,
  parseTirionResultOutput,
  runTirionWorker,
} from '../src/workers/tirionWorker.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let worktree: ShardWorktreeHandle;
let context: SurgeonContext;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-tirion-'));
  repoDir = join(tempRoot, 'repo');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const alpha = (x: number) => x + 1;\n', 'utf8');
  await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);

  worktree = await createShardWorktree(repoDir, 'src/alpha.ts');
  context = await buildSurgeonContext({
    repoPath: repoDir,
    sourcePath: 'src/alpha.ts',
    testPath: 'tests/alpha.test.ts',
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
        location: { start: { line: 1, column: 37 }, end: { line: 1, column: 42 } },
      }],
    },
  });
});

afterEach(async () => {
  await removeShardWorktree(repoDir, worktree.worktreePath, worktree.branchName).catch(() => undefined);
  await rm(tempRoot, { recursive: true, force: true });
});

async function writeFakeTirion(scriptBody: string): Promise<string> {
  const binPath = join(tempRoot, 'fake-tirion');
  await writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

it('runs fake tirion in registered worktree with exact flags, allowlisted env, and unverified result', async () => {
  const recordPath = join(tempRoot, 'recorded.json');
  const fakeBin = await writeFakeTirion(`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  env: process.env,
}), 'utf8');
process.stdout.write(JSON.stringify({
  session_id: 'sess_fake_001',
  outcome: { status: 'completed' },
  exit_code: 0,
  final_text: 'Added test case for alpha.',
  provider: 'openai_codex',
  configured_model: 'gpt-6-luna',
  effective_model: 'gpt-6-luna',
  usage: { turn: { input_tokens: 1200, output_tokens: 300, reasoning_output_tokens: 50, estimated_usd_micros: 420 } },
}));
`);

  const result = await runTirionWorker({
    worktree,
    context,
    attempt: 1,
    tirionBin: fakeBin,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TIRION_VORTEX_TOKEN: 'sqp_secret_vortex_token',
      TIRION_VORTEX_ORGANIZATION: 'codewithayuu',
      OPENAI_API_KEY: 'sk-unrelated-host-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-unrelated-secret',
    },
  });

  const recorded = JSON.parse(await readFile(recordPath, 'utf8')) as {
    cwd: string;
    argv: string[];
    env: Record<string, string | undefined>;
  };

  expect(recorded.cwd).toBe(worktree.worktreePath);
  expect(recorded.argv).toEqual([
    '--build-provider-profile', TIRION_PROVIDER_PROFILE,
    '--build-base-model', TIRION_BASE_MODEL,
    '--reasoning-effort', TIRION_REASONING_EFFORT,
    '--prompt-permission-mode', 'fail-on-ask',
    '--format', 'result-json',
    '--timeout', '240',
    '--prompt', context.prompt,
  ]);
  expect(recorded.env.TIRION_VORTEX_TOKEN).toBe('sqp_secret_vortex_token');
  expect(recorded.env.TIRION_VORTEX_ORGANIZATION).toBe('codewithayuu');
  expect(recorded.env.OPENAI_API_KEY).toBeUndefined();
  expect(recorded.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();

  expect(result).toMatchObject({
    attempt: 1,
    sessionId: 'sess_fake_001',
    outcomeStatus: 'completed',
    finalText: 'Added test case for alpha.',
    observedIdentity: {
      provider: 'openai_codex',
      configuredModel: 'gpt-6-luna',
      effectiveModel: 'gpt-6-luna',
    },
    verified: false,
    usage: {
      status: 'measured',
      inputTokens: 1200,
      outputTokens: 300,
      reasoningOutputTokens: 50,
      estimatedUsdMicros: 420,
    },
  });
});

it('supports attempt 2 with --resume and bounded feedback, and rejects invalid attempts', async () => {
  const longFeedback = 'F'.repeat(MAX_FEEDBACK_CHARS + 500);
  const args = buildTirionArgs({
    context,
    attempt: 2,
    sessionId: 'sess_prev_123',
    feedback: longFeedback,
  });

  expect(args).toContain('--resume');
  expect(args[args.indexOf('--resume') + 1]).toBe('sess_prev_123');
  const prompt = args[args.indexOf('--prompt') + 1]!;
  expect(prompt).toContain('Retry attempt 2 for tests/alpha.test.ts.');
  expect(prompt.length).toBeLessThan(context.prompt.length + MAX_FEEDBACK_CHARS + 120);

  expect(() => buildTirionArgs({ context, attempt: 0 })).toThrow(TirionWorkerError);
  expect(() => buildTirionArgs({ context, attempt: 3 })).toThrow(TirionWorkerError);
  expect(() => buildTirionArgs({ context, attempt: 2, feedback: 'fail' })).toThrow(TirionWorkerError);
  expect(() => buildTirionArgs({ context, attempt: 2, sessionId: 'sess_1' })).toThrow(TirionWorkerError);

  const calls: number[] = [];
  await expect(runTirionWorker({
    worktree,
    context,
    attempt: 1,
    runner: async () => {
      calls.push(1);
      return { stdout: '', stderr: 'boom', exitCode: 1, signal: null, timedOut: false };
    },
  })).rejects.toSatisfy((e: unknown) => e instanceof TirionWorkerError && e.code === 'TIRION_FAILED');
  expect(calls).toHaveLength(1);
});

it('rejects unsafe worktree cwd outside registered shard worktrees', async () => {
  await expect(runTirionWorker({
    worktree: { ...worktree, worktreePath: repoDir },
    context,
    attempt: 1,
    runner: async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false }),
  })).rejects.toSatisfy((e: unknown) => e instanceof TirionWorkerError && e.code === 'UNSAFE_WORKTREE');

  const unregDir = join(tempRoot, 'unregistered');
  await mkdir(unregDir, { recursive: true });
  await expect(runTirionWorker({
    worktree: { ...worktree, worktreePath: unregDir },
    context,
    attempt: 1,
    runner: async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false }),
  })).rejects.toSatisfy((e: unknown) => e instanceof TirionWorkerError && e.code === 'UNSAFE_WORKTREE');
});

it('rejects malformed output, permission failures, and failed exits while redacting secrets', async () => {
  await expect(runTirionWorker({
    worktree,
    context,
    attempt: 1,
    runner: async () => ({ stdout: '{not-json', stderr: '', exitCode: 0, signal: null, timedOut: false }),
  })).rejects.toSatisfy((e: unknown) => e instanceof TirionWorkerError && e.code === 'MALFORMED_RESULT');

  await expect(runTirionWorker({
    worktree,
    context,
    attempt: 1,
    runner: async () => ({
      stdout: JSON.stringify({
        session_id: 'sess_perm',
        outcome: { status: 'permission_fail' },
        permissions: { denied: 1 },
      }),
      stderr: '',
      exitCode: 1,
      signal: null,
      timedOut: false,
    }),
  })).rejects.toSatisfy((e: unknown) => e instanceof TirionWorkerError && e.code === 'PERMISSION_DENIED');

  const secretToken = 'sqp_super_secret_token_999';
  let caught: unknown;
  try {
    await runTirionWorker({
      worktree,
      context,
      attempt: 1,
      env: { TIRION_VORTEX_TOKEN: secretToken },
      runner: async () => ({
        stdout: '',
        stderr: `auth failed with ${secretToken} and Bearer abc.def.ghi`,
        exitCode: 2,
        signal: null,
        timedOut: false,
      }),
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TirionWorkerError);
  expect((caught as TirionWorkerError).code).toBe('TIRION_FAILED');
  expect((caught as Error).message).not.toContain(secretToken);
  expect((caught as Error).message).not.toContain('abc.def.ghi');
  expect((caught as Error).message).toContain('[REDACTED]');
});

it('kills hanging tirion process on timeout and throws TIRION_TIMEOUT', async () => {
  const hangingBin = await writeFakeTirion(`
setInterval(() => {}, 1000);
`);

  await expect(runTirionWorker({
    worktree,
    context,
    attempt: 1,
    tirionBin: hangingBin,
    hardTimeoutMs: 120,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  })).rejects.toSatisfy((e: unknown) => e instanceof TirionWorkerError && e.code === 'TIRION_TIMEOUT');
});

it('buildTirionEnv passes only allowlisted variables', () => {
  const clean = buildTirionEnv({
    PATH: '/usr/bin',
    TIRION_VORTEX_TOKEN: 'vortex-tok',
    TIRION_VORTEX_CLOUD: 'eu',
    OPENAI_API_KEY: 'sk-nope',
    SECRET_STUFF: 'nope',
  });
  expect(clean).toEqual({
    PATH: '/usr/bin',
    TIRION_VORTEX_TOKEN: 'vortex-tok',
    TIRION_VORTEX_CLOUD: 'eu',
  });
});

it('rejects conflicting OS exit codes, null exit, signals, and non-zero JSON exit_code', () => {
  const completedPayload = JSON.stringify({
    session_id: 'sess_ok',
    outcome: { status: 'completed' },
    exit_code: 0,
    final_text: 'ok',
  });

  expect(() => parseTirionResultOutput(completedPayload, '', 1)).toThrow(
    expect.objectContaining({ code: 'TIRION_FAILED' }),
  );
  expect(() => parseTirionResultOutput(completedPayload, '', null)).toThrow(
    expect.objectContaining({ code: 'TIRION_FAILED' }),
  );
  expect(() => parseTirionResultOutput(completedPayload, '', 0, process.env, 'SIGTERM')).toThrow(
    expect.objectContaining({ code: 'TIRION_FAILED' }),
  );

  const nonZeroJson = JSON.stringify({
    session_id: 'sess_ok',
    outcome: { status: 'completed' },
    exit_code: 2,
    final_text: 'ok',
  });
  expect(() => parseTirionResultOutput(nonZeroJson, '', 0)).toThrow(
    expect.objectContaining({ code: 'TIRION_FAILED' }),
  );

  const timeoutJson = JSON.stringify({
    session_id: 'sess_to',
    outcome: { status: 'timeout' },
    exit_code: 143,
  });
  expect(() => parseTirionResultOutput(timeoutJson, '', 143)).toThrow(
    expect.objectContaining({ code: 'TIRION_TIMEOUT' }),
  );
});

it('rejects provider/model/effort mismatches and does not invent absent identity fields', () => {
  const base = {
    session_id: 'sess_id',
    outcome: { status: 'completed' },
    exit_code: 0,
    final_text: 'done',
  };

  expect(() => parseTirionResultOutput(
    JSON.stringify({ ...base, effective_model: 'gpt-6.3-astra' }), '', 0,
  )).toThrow(expect.objectContaining({ code: 'MODEL_MISMATCH' }));

  expect(() => parseTirionResultOutput(
    JSON.stringify({ ...base, provider: 'anthropic' }), '', 0,
  )).toThrow(expect.objectContaining({ code: 'MODEL_MISMATCH' }));

  expect(() => parseTirionResultOutput(
    JSON.stringify({
      ...base,
      usage: {
        turn: {
          input_tokens: 10,
          output_tokens: 5,
          estimated_usd_micros: 1,
          provider_requests: [{ lane: 'task', served_model: 'gpt-6-luna', reasoning_effort: 'low' }],
        },
      },
    }), '', 0,
  )).toThrow(expect.objectContaining({ code: 'MODEL_MISMATCH' }));

  const minimal = parseTirionResultOutput(JSON.stringify(base), '', 0);
  expect(minimal.observedIdentity).toEqual({});
});

it('distinguishes absent usage from measured zero cost and rejects malformed numeric usage', () => {
  const base = {
    session_id: 'sess_usage',
    outcome: { status: 'completed' },
    exit_code: 0,
    final_text: 'done',
  };

  const absent = parseTirionResultOutput(JSON.stringify(base), '', 0);
  expect(absent.usage).toEqual({
    status: 'unknown',
    reason: 'Usage block absent from result-json',
  });

  const measuredZero = parseTirionResultOutput(
    JSON.stringify({
      ...base,
      usage: { turn: { input_tokens: 0, output_tokens: 0, estimated_usd_micros: 0 } },
    }), '', 0,
  );
  expect(measuredZero.usage).toEqual({
    status: 'measured',
    inputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    estimatedUsdMicros: 0,
  });

  expect(() => parseTirionResultOutput(
    JSON.stringify({
      ...base,
      usage: { turn: { input_tokens: -1, output_tokens: 0, estimated_usd_micros: 0 } },
    }), '', 0,
  )).toThrow(expect.objectContaining({ code: 'MALFORMED_RESULT' }));

  expect(() => parseTirionResultOutput(
    JSON.stringify({
      ...base,
      usage: { turn: { input_tokens: 10, output_tokens: 5, estimated_usd_micros: '100' } },
    }), '', 0,
  )).toThrow(expect.objectContaining({ code: 'MALFORMED_RESULT' }));
});

it('redacts secrets echoed inside payload error fields', () => {
  const secret = 'sqp_payload_secret_12345';
  let caught: unknown;
  try {
    parseTirionResultOutput(
      JSON.stringify({
        session_id: 'sess_sec',
        outcome: { status: 'completed' },
        exit_code: 0,
        final_text: 'ok',
        effective_model: secret,
      }),
      '',
      0,
      { TIRION_VORTEX_TOKEN: secret },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TirionWorkerError);
  expect((caught as Error).message).not.toContain(secret);
  expect((caught as Error).message).toContain('[REDACTED]');
});

it('includes strict append-only and suppression-free rules in Surgeon prompt', () => {
  expect(context.prompt).toContain('Only append a new test(...) block at the end of the existing describe(...) block');
  expect(context.prompt).toContain('without modifying, removing, or moving existing tests or setup statements');
  for (const forbidden of ['eslint-disable', '@ts-expect-error', '@ts-ignore', 'vitest-disable', 'NOSONAR']) {
    expect(context.prompt).toContain(forbidden);
  }
});
