import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { QualityMode } from '../src/crew/preflight.js';
import { parseBudgetUsdMicros } from '../src/state/budget.js';
import { redactSecrets } from '../src/workers/tirionWorker.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const defaultCliEntry = join(projectRoot, 'src', 'cli.ts');
const defaultTsxLoader = pathToFileURL(join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const defaultRunsRoot = join(projectRoot, '.omega', 'nightshift-runs');

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const VALUE_FLAGS = new Set([
  '--repo',
  '--repos',
  '--mutate',
  '--max-shards',
  '--budget-usd',
  '--quality',
  '--target-project',
  '--sonar-project',
  '--sonar-org',
  '--sonar-branch',
  '--sonar-ref',
  '--quality-cmd',
  '--runs-root',
  '--run-id',
  '--resume',
]);

export interface NightshiftLauncherArgs {
  help: boolean;
  dryRun: boolean;
  finalRescan?: boolean;
  repoPath?: string;
  repoPaths?: string[];
  mutate?: string;
  maxShards?: number;
  budgetUsdMicros?: number;
  qualityMode?: QualityMode;
  targetProjectKey?: string;
  organization?: string;
  branchName?: string;
  referenceBranch?: string;
  qualityCommand?: string;
  runsRoot?: string;
  runId?: string;
  resume?: string;
}

export interface NightshiftRunMetadata {
  version: 1;
  runId: string;
  createdAt: string;
  updatedAt: string;
  repoPath: string;
  mutate?: string;
  maxShards?: number;
  budgetUsdMicros?: number;
  qualityMode: QualityMode;
  targetProjectKey?: string;
  organization?: string;
  branchName?: string;
  referenceBranch?: string;
  qualityCommand?: string;
  checkpointPath: string;
  logPath: string;
  reportMarkdownPath: string;
  reportHtmlPath: string;
  lastExitCode?: number | null;
  lastSignal?: string | null;
}

export interface LauncherIO {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
}

export interface LauncherSpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export type LauncherSpawnFn = (options: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}) => Promise<LauncherSpawnResult>;

export interface LauncherDeps {
  env?: NodeJS.ProcessEnv;
  runsRoot?: string;
  cliEntry?: string;
  spawnFn?: LauncherSpawnFn;
  now?: () => Date;
}

export function isSafeRunId(value: string): boolean {
  return SAFE_RUN_ID_RE.test(value) && value !== '.' && value !== '..' && !value.includes('..');
}

export function formatMicrosAsUsd(micros: number): string {
  const whole = Math.floor(micros / 1_000_000);
  const frac = micros % 1_000_000;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(6, '0').replace(/0+$/, '')}`;
}

export function parseNightshiftLauncherArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): NightshiftLauncherArgs {
  const result: NightshiftLauncherArgs = { help: false, dryRun: false };
  const seen = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    if (arg === '--dry-run' || arg === '--preflight') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--no-final-rescan') {
      result.finalRescan = false;
      continue;
    }
    if (arg === '--final-rescan') {
      result.finalRescan = true;
      continue;
    }
    if (arg === undefined || !VALUE_FLAGS.has(arg)) {
      if (arg?.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
      throw new Error(`Unexpected positional argument: ${arg ?? ''}`);
    }
    if (seen.has(arg)) throw new Error(`Duplicate option: ${arg}`);
    seen.add(arg);

    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-') || value.trim().length === 0) {
      throw new Error(`Missing value for ${arg}`);
    }
    if (value.includes('\0')) throw new Error(`${arg} contains invalid null byte`);
    index += 1;

    switch (arg) {
      case '--repo':
        result.repoPath = value;
        break;
      case '--repos': {
        const paths = value.split(',').map(p => p.trim());
        if (paths.length === 0 || paths.some(p => p.length === 0)) {
          throw new Error('--repos requires a comma-separated list of non-empty repository paths');
        }
        result.repoPaths = paths;
        result.repoPath = paths[0];
        break;
      }
      case '--mutate':
        result.mutate = value;
        break;
      case '--max-shards': {
        if (!/^[1-9]\d*$/.test(value)) throw new Error('--max-shards must be a positive integer');
        const maxShards = Number(value);
        if (!Number.isSafeInteger(maxShards)) throw new Error('--max-shards must be a positive integer');
        result.maxShards = maxShards;
        break;
      }
      case '--budget-usd':
        result.budgetUsdMicros = parseBudgetUsdMicros(value);
        break;
      case '--quality':
        if (value !== 'sonar-eu' && value !== 'external') {
          throw new Error("--quality must be 'sonar-eu' or 'external'");
        }
        result.qualityMode = value;
        break;
      case '--target-project':
      case '--sonar-project':
        result.targetProjectKey = value;
        break;
      case '--sonar-org':
        result.organization = value;
        break;
      case '--sonar-branch':
        result.branchName = value;
        break;
      case '--sonar-ref':
        result.referenceBranch = value;
        break;
      case '--quality-cmd':
        result.qualityCommand = value;
        break;
      case '--runs-root':
        result.runsRoot = value;
        break;
      case '--run-id':
        if (!isSafeRunId(value)) throw new Error(`Invalid --run-id '${value}': must be a safe filename`);
        result.runId = value;
        break;
      case '--resume':
        result.resume = value;
        break;
    }
  }

  if (seen.has('--repo') && seen.has('--repos')) {
    throw new Error('--repo and --repos cannot be combined');
  }
  if (result.runId !== undefined && result.resume !== undefined) {
    throw new Error('--run-id cannot be combined with --resume');
  }

  // Env fallback for quality mode if not passed on CLI
  if (result.qualityMode === undefined && env.NIGHTSHIFT_QUALITY) {
    const q = env.NIGHTSHIFT_QUALITY.trim();
    if (q !== 'sonar-eu' && q !== 'external') {
      throw new Error("NIGHTSHIFT_QUALITY must be 'sonar-eu' or 'external'");
    }
    result.qualityMode = q;
  }

  return result;
}

export function formatNightshiftHelp(): string {
  return [
    'Usage: npm run nightshift -- --repo <path> --quality <sonar-eu|external> [options]',
    '',
    'Opt-in unattended foreground launcher wrapping the production CLI --shift workflow.',
    'Creates an isolated run directory per shift or explicitly resumes a matching run.',
    '',
    'Options:',
    '  --help, -h                Show this help',
    '  --repo <path>             Target repository path (required unless --repos is used)',
    '  --repos <p1,p2>           Comma-separated target repository paths to process sequentially',
    '  --no-final-rescan         Skip automatic final Stryker rescan after --shift',
    '  --quality <mode>          Quality gate adapter: sonar-eu or external (required, or NIGHTSHIFT_QUALITY)',
    '  --mutate <file>           Target one repo-relative file',
    '  --max-shards <n>          Process at most n discovered shards',
    '  --budget-usd <usd>        Post-call estimate cutoff in USD (forwarded to --budget-usd)',
    '  --target-project <key>    Dedicated SonarQube Cloud EU project key',
    '  --sonar-project <key>     Alias for --target-project',
    '  --sonar-org <org>         SonarQube Cloud EU organization',
    '  --sonar-branch <name>     Isolated SonarQube Cloud EU branch',
    '  --sonar-ref <name>        SonarQube Cloud EU reference branch',
    '  --quality-cmd <cmd>       External quality checker executable (tokens via env only)',
    '  --runs-root <path>        Base directory for isolated run workspaces',
    '  --run-id <id>             Explicit safe run ID for a fresh isolated run',
    '  --resume <id-or-path>     Explicitly resume a matching prior run (preserves checkpoint & budget)',
    '  --dry-run, --preflight    Run read-only production --preflight without creating run files or paid work',
    '',
  ].join('\n');
}

function generateRunId(now: Date): string {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z').replace('T', '-');
  const suffix = randomBytes(3).toString('hex');
  return `nightshift-${iso}-${suffix}`;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const text = JSON.stringify(data, null, 2) + '\n';
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

async function defaultSpawnForeground(options: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<LauncherSpawnResult> {
  return new Promise<LauncherSpawnResult>((resolvePromise, rejectPromise) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
      shell: false,
    });

    const forwardSignal = (signal: NodeJS.Signals) => {
      if (!child.killed) {
        child.kill(signal);
      }
    };
    const onSigInt = () => forwardSignal('SIGINT');
    const onSigTerm = () => forwardSignal('SIGTERM');

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    const cleanup = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };

    child.once('error', (error) => {
      cleanup();
      rejectPromise(error);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      resolvePromise({ code, signal });
    });
  });
}

function exitCodeFromSpawn(res: LauncherSpawnResult): number {
  if (typeof res.code === 'number') return res.code;
  if (res.signal) {
    const sigNum = osConstants.signals[res.signal];
    return typeof sigNum === 'number' ? 128 + sigNum : 1;
  }
  return 1;
}

function assertMatchesIfDefined<T>(
  label: string,
  provided: T | undefined,
  recorded: T | undefined,
): void {
  if (provided !== undefined && provided !== recorded) {
    throw new Error(
      `Configuration mismatch on --resume for ${label}: requested ${String(provided)}, recorded ${String(recorded)}`,
    );
  }
}

async function ensureDirExists(dirPath: string, label: string): Promise<void> {
  let st;
  try {
    st = await stat(dirPath);
  } catch {
    throw new Error(`${label} does not exist: ${dirPath}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`${label} is not a directory: ${dirPath}`);
  }
}

function buildCliForwardArgs(config: {
  mode: 'preflight' | 'shift';
  repoPath: string;
  repoPaths?: string[];
  finalRescan?: boolean;
  mutate?: string;
  maxShards?: number;
  budgetUsdMicros?: number;
  qualityMode: QualityMode;
  targetProjectKey?: string;
  organization?: string;
  branchName?: string;
  referenceBranch?: string;
  qualityCommand?: string;
}): string[] {
  const cliArgs = [
    config.mode === 'preflight' ? '--preflight' : '--shift',
    ...(config.repoPaths && config.repoPaths.length > 1
      ? ['--repos', config.repoPaths.join(',')]
      : ['--repo', config.repoPath]),
    '--quality',
    config.qualityMode,
  ];
  if (config.finalRescan === false) cliArgs.push('--no-final-rescan');
  if (config.mutate !== undefined) cliArgs.push('--mutate', config.mutate);
  if (config.maxShards !== undefined) cliArgs.push('--max-shards', String(config.maxShards));
  if (config.budgetUsdMicros !== undefined) cliArgs.push('--budget-usd', formatMicrosAsUsd(config.budgetUsdMicros));
  if (config.targetProjectKey !== undefined) cliArgs.push('--target-project', config.targetProjectKey);
  if (config.organization !== undefined) cliArgs.push('--sonar-org', config.organization);
  if (config.branchName !== undefined) cliArgs.push('--sonar-branch', config.branchName);
  if (config.referenceBranch !== undefined) cliArgs.push('--sonar-ref', config.referenceBranch);
  if (config.qualityCommand !== undefined) cliArgs.push('--quality-cmd', config.qualityCommand);
  return cliArgs;
}

export async function runNightshiftLauncher(
  argv: readonly string[],
  io: LauncherIO = { stdout: process.stdout, stderr: process.stderr },
  deps: LauncherDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? (() => new Date());
  const spawnFn = deps.spawnFn ?? defaultSpawnForeground;
  const cliEntry = deps.cliEntry ?? defaultCliEntry;

  let args: NightshiftLauncherArgs;
  try {
    args = parseNightshiftLauncherArgs(argv, env);
  } catch (error) {
    io.stderr.write(`Error: ${redactSecrets(error instanceof Error ? error.message : String(error), env)}\n\n${formatNightshiftHelp()}`);
    return 2;
  }

  if (args.help) {
    io.stdout.write(formatNightshiftHelp());
    return 0;
  }

  const runsRoot = resolve(args.runsRoot ?? deps.runsRoot ?? defaultRunsRoot);

  try {
    let runId: string;
    let runDir: string;
    let effectiveRepoPath: string;
    let effectiveRepoPaths: string[] | undefined;
    let effectiveQualityMode: QualityMode;
    let effectiveMutate: string | undefined;
    let effectiveMaxShards: number | undefined;
    let effectiveBudgetUsdMicros: number | undefined;
    let effectiveTargetProjectKey: string | undefined;
    let effectiveOrganization: string | undefined;
    let effectiveBranchName: string | undefined;
    let effectiveReferenceBranch: string | undefined;
    let effectiveQualityCommand: string | undefined;
    let existingMetadata: NightshiftRunMetadata | undefined;

    if (args.resume !== undefined) {
      if (isSafeRunId(args.resume)) {
        runId = args.resume;
        runDir = join(runsRoot, runId);
      } else {
        runDir = resolve(args.resume);
        runId = runDir.split('/').filter(Boolean).pop() ?? 'resumed-run';
      }
      await ensureDirExists(runDir, 'Resume run directory');
      const metadataPath = join(runDir, 'run-metadata.json');
      const checkpointPath = join(runDir, '.omega', 'nightshift-state.json');
      let rawMeta: string;
      try {
        rawMeta = await readFile(metadataPath, 'utf8');
      } catch {
        throw new Error(`Missing run metadata for --resume at ${metadataPath}`);
      }
      try {
        await stat(checkpointPath);
      } catch {
        throw new Error(`Missing checkpoint for --resume at ${checkpointPath}`);
      }
      existingMetadata = JSON.parse(rawMeta) as NightshiftRunMetadata;
      if (!existingMetadata || existingMetadata.version !== 1 || typeof existingMetadata.repoPath !== 'string') {
        throw new Error(`Invalid run metadata at ${metadataPath}`);
      }

      const resolvedRequestedRepo = args.repoPath !== undefined ? resolve(args.repoPath) : undefined;
      assertMatchesIfDefined('--repo', resolvedRequestedRepo, resolve(existingMetadata.repoPath));
      assertMatchesIfDefined('--quality', args.qualityMode, existingMetadata.qualityMode);
      assertMatchesIfDefined('--mutate', args.mutate, existingMetadata.mutate);
      assertMatchesIfDefined('--max-shards', args.maxShards, existingMetadata.maxShards);
      assertMatchesIfDefined('--budget-usd', args.budgetUsdMicros, existingMetadata.budgetUsdMicros);
      assertMatchesIfDefined('--target-project', args.targetProjectKey, existingMetadata.targetProjectKey);
      assertMatchesIfDefined('--sonar-org', args.organization, existingMetadata.organization);
      assertMatchesIfDefined('--sonar-branch', args.branchName, existingMetadata.branchName);
      assertMatchesIfDefined('--sonar-ref', args.referenceBranch, existingMetadata.referenceBranch);
      assertMatchesIfDefined('--quality-cmd', args.qualityCommand, existingMetadata.qualityCommand);

      effectiveRepoPath = resolve(existingMetadata.repoPath);
      effectiveQualityMode = existingMetadata.qualityMode;
      effectiveMutate = existingMetadata.mutate;
      effectiveMaxShards = existingMetadata.maxShards;
      effectiveBudgetUsdMicros = existingMetadata.budgetUsdMicros;
      effectiveTargetProjectKey = existingMetadata.targetProjectKey;
      effectiveOrganization = existingMetadata.organization;
      effectiveBranchName = existingMetadata.branchName;
      effectiveReferenceBranch = existingMetadata.referenceBranch;
      effectiveQualityCommand = existingMetadata.qualityCommand;
    } else {
      if (!args.repoPath) {
        throw new Error('Missing required --repo <path> or --repos <p1,p2>');
      }
      if (args.repoPaths && args.repoPaths.length > 1) {
        effectiveRepoPaths = args.repoPaths.map(p => resolve(p));
        for (const p of effectiveRepoPaths) {
          await ensureDirExists(p, 'Target repository');
        }
        effectiveRepoPath = effectiveRepoPaths[0]!;
      } else {
        effectiveRepoPath = resolve(args.repoPath);
        await ensureDirExists(effectiveRepoPath, 'Target repository');
      }

      if (!args.qualityMode) {
        throw new Error('Missing required --quality <sonar-eu|external> (or NIGHTSHIFT_QUALITY)');
      }
      effectiveQualityMode = args.qualityMode;
      effectiveMutate = args.mutate;
      effectiveMaxShards = args.maxShards;
      effectiveBudgetUsdMicros = args.budgetUsdMicros;
      effectiveTargetProjectKey = args.targetProjectKey ?? env.NIGHTSHIFT_SONAR_PROJECT;
      effectiveOrganization = args.organization ?? env.NIGHTSHIFT_SONAR_ORG;
      effectiveBranchName = args.branchName ?? env.NIGHTSHIFT_SONAR_BRANCH;
      effectiveReferenceBranch = args.referenceBranch ?? env.NIGHTSHIFT_SONAR_REF;
      effectiveQualityCommand = args.qualityCommand ?? env.NIGHTSHIFT_QUALITY_CMD;

      runId = args.runId ?? generateRunId(nowFn());
      if (!isSafeRunId(runId)) {
        throw new Error(`Unsafe run ID: ${runId}`);
      }
      runDir = join(runsRoot, runId);
    }

    if (effectiveQualityMode === 'external' && !effectiveQualityCommand) {
      throw new Error('Missing required --quality-cmd <cmd> (or NIGHTSHIFT_QUALITY_CMD) for --quality external');
    }
    if (effectiveQualityMode === 'sonar-eu') {
      if (!effectiveTargetProjectKey || !effectiveOrganization || !effectiveBranchName) {
        throw new Error(
          'Missing required SonarQube Cloud EU target config (--target-project, --sonar-org, --sonar-branch)',
        );
      }
    }

    const forwardArgs = buildCliForwardArgs({
      mode: args.dryRun ? 'preflight' : 'shift',
      repoPath: effectiveRepoPath,
      ...(effectiveRepoPaths ? { repoPaths: effectiveRepoPaths } : {}),
      ...(args.finalRescan !== undefined ? { finalRescan: args.finalRescan } : {}),
      mutate: effectiveMutate,
      maxShards: effectiveMaxShards,
      budgetUsdMicros: effectiveBudgetUsdMicros,
      qualityMode: effectiveQualityMode,
      targetProjectKey: effectiveTargetProjectKey,
      organization: effectiveOrganization,
      branchName: effectiveBranchName,
      referenceBranch: effectiveReferenceBranch,
      qualityCommand: effectiveQualityCommand,
    });

    if (args.dryRun) {
      io.stdout.write(`Dry-run / preflight mode (read-only; no run directory created, no paid work).\n`);
      io.stdout.write(`Planned run ID: ${runId}\n`);
      io.stdout.write(`Planned run directory: ${runDir}\n`);
      const res = await spawnFn({
        command: process.execPath,
        args: ['--import', defaultTsxLoader, cliEntry, ...forwardArgs],
        cwd: existingMetadata ? runDir : projectRoot,
        env,
      });
      return exitCodeFromSpawn(res);
    }

    if (!existingMetadata) {
      await mkdir(runsRoot, { recursive: true });
      try {
        await mkdir(runDir, { recursive: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(`Run directory already exists: ${runDir} (use --resume ${runId} to resume)`);
        }
        throw err;
      }
    }

    const nowIso = nowFn().toISOString();
    const metadataPath = join(runDir, 'run-metadata.json');
    const checkpointPath = join(runDir, '.omega', 'nightshift-state.json');
    const logPath = join(runDir, 'runs', 'night-shift.log');
    const reportMarkdownPath = join(runDir, 'runs', 'morning-report.md');
    const reportHtmlPath = join(runDir, 'runs', 'morning-report.html');

    const metadata: NightshiftRunMetadata = {
      version: 1,
      runId,
      createdAt: existingMetadata?.createdAt ?? nowIso,
      updatedAt: nowIso,
      repoPath: redactSecrets(effectiveRepoPath, env),
      ...(effectiveMutate !== undefined ? { mutate: redactSecrets(effectiveMutate, env) } : {}),
      ...(effectiveMaxShards !== undefined ? { maxShards: effectiveMaxShards } : {}),
      ...(effectiveBudgetUsdMicros !== undefined ? { budgetUsdMicros: effectiveBudgetUsdMicros } : {}),
      qualityMode: effectiveQualityMode,
      ...(effectiveTargetProjectKey !== undefined ? { targetProjectKey: redactSecrets(effectiveTargetProjectKey, env) } : {}),
      ...(effectiveOrganization !== undefined ? { organization: redactSecrets(effectiveOrganization, env) } : {}),
      ...(effectiveBranchName !== undefined ? { branchName: redactSecrets(effectiveBranchName, env) } : {}),
      ...(effectiveReferenceBranch !== undefined ? { referenceBranch: redactSecrets(effectiveReferenceBranch, env) } : {}),
      ...(effectiveQualityCommand !== undefined ? { qualityCommand: redactSecrets(effectiveQualityCommand, env) } : {}),
      checkpointPath,
      logPath,
      reportMarkdownPath,
      reportHtmlPath,
    };
    await atomicWriteJson(metadataPath, metadata);

    const spawnRes = await spawnFn({
      command: process.execPath,
      args: ['--import', defaultTsxLoader, cliEntry, ...forwardArgs],
      cwd: runDir,
      env,
    });

    const finishedMetadata: NightshiftRunMetadata = {
      ...metadata,
      updatedAt: nowFn().toISOString(),
      lastExitCode: spawnRes.code,
      lastSignal: spawnRes.signal,
    };
    await atomicWriteJson(metadataPath, finishedMetadata);

    if (spawnRes.signal) {
      io.stderr.write(`Nightshift interrupted by signal ${spawnRes.signal}.\n`);
    }
    io.stdout.write(
      `Run ID: ${runId}\n` +
      `Run directory: ${runDir}\n` +
      `Metadata: ${metadataPath}\n` +
      `Checkpoint: ${checkpointPath}\n` +
      `Log: ${logPath}\n` +
      `Morning report (Markdown): ${reportMarkdownPath}\n` +
      `Morning report (HTML): ${reportHtmlPath}\n`,
    );
    return exitCodeFromSpawn(spawnRes);
  } catch (error) {
    io.stderr.write(`Nightshift launch failed: ${redactSecrets(error instanceof Error ? error.message : String(error), env)}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const scriptPath = process.argv[1];
  return scriptPath !== undefined && import.meta.url === pathToFileURL(resolve(scriptPath)).href;
}

if (isDirectExecution()) {
  void runNightshiftLauncher(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`Nightshift launcher failed: ${redactSecrets(error instanceof Error ? error.message : String(error), process.env)}`);
    process.exitCode = 1;
  });
}
