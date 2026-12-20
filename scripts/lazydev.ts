#!/usr/bin/env -S npx tsx
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli, type CliArgs, type CliDeps } from '../src/cli.js';
import {
  buildAutopsySummary,
  writeAutopsyHtml,
  type AutopsySummary,
} from '../src/delivery/autopsy.js';
import { deliverDraftPr, type OctokitClient } from '../src/delivery/draftPr.js';
import { resolveVerifiedPromotion } from '../src/delivery/verifiedPromotion.js';
import { collectLocalFileMetrics } from '../src/risk/localMetrics.js';
import { RiskMemoryClient } from '../src/risk/memory.js';
import {
  buildAndPersistRiskQueue,
  loadRiskQueue,
  resolveRiskQueuePath,
  type PersistedRiskQueue,
} from '../src/risk/riskQueue.js';
import { fetchSonarTargetMetrics } from '../src/risk/sonarMetrics.js';
import { discoverSourceShards, validateMutateFile, validateRepoPath } from '../src/scan.js';
import { CheckpointStore, type DiskArtifactRef } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';
import { safeCall } from '../src/utils/safeCall.js';
import {
  isSafeRunId,
  parseNightshiftLauncherArgs,
  type LauncherIO,
  type NightshiftLauncherArgs,
} from './nightshift.js';

export interface LazydevArgs extends NightshiftLauncherArgs {
  subcommand?: 'start';
  workers: number;
  sonarTimeoutMs: number;
  memoryPath?: string;
  queueOnly: boolean;
  openDraftPr?: boolean;
  featureBranch?: string;
  githubOwner?: string;
  githubRepo?: string;
  publishFeatureBranch?: boolean;
  evidenceBaseUrl?: string;
}

export interface LazydevDeps {
  env?: NodeJS.ProcessEnv;
  runsRoot?: string;
  runCliFn?: typeof runCli;
  fetchSonarFn?: typeof fetchSonarTargetMetrics;
  collectLocalFn?: typeof collectLocalFileMetrics;
  now?: () => Date;
  cliDeps?: CliDeps;
  octokit?: OctokitClient;
  fetchFn?: typeof fetch;
  autopsyHtmlPath?: string;
}

const LAZYDEV_VALUE_FLAGS = new Set([
  '--workers',
  '--sonar-timeout-ms',
  '--memory-path',
  '--feature-branch',
  '--github-owner',
  '--github-repo',
  '--evidence-base-url',
]);

function parsePositiveIntFlag(flag: string, value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`${flag} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function extractLazydevFlags(argv: readonly string[]): {
  subcommand?: 'start';
  workers: number;
  sonarTimeoutMs: number;
  memoryPath?: string;
  queueOnly: boolean;
  openDraftPr: boolean;
  featureBranch?: string;
  githubOwner?: string;
  githubRepo?: string;
  publishFeatureBranch: boolean;
  evidenceBaseUrl?: string;
  forwardedArgv: string[];
} {
  let subcommand: 'start' | undefined;
  let startIdx = 0;
  if (argv[0] === 'start') {
    subcommand = 'start';
    startIdx = 1;
  }

  let workers = 1;
  let sonarTimeoutMs = 10_000;
  let memoryPath: string | undefined;
  let queueOnly = false;
  let openDraftPr = false;
  let featureBranch: string | undefined;
  let githubOwner: string | undefined;
  let githubRepo: string | undefined;
  let publishFeatureBranch = false;
  let evidenceBaseUrl: string | undefined;
  const forwardedArgv: string[] = [];

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--queue-only') {
      queueOnly = true;
      continue;
    }
    if (arg === '--open-draft-pr') {
      openDraftPr = true;
      continue;
    }
    if (arg === '--publish-feature-branch') {
      publishFeatureBranch = true;
      continue;
    }
    if (!LAZYDEV_VALUE_FLAGS.has(arg)) {
      forwardedArgv.push(arg);
      continue;
    }
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('-') || val.trim().length === 0) {
      throw new Error(`Missing value for ${arg}`);
    }
    i += 1;
    if (arg === '--workers') {
      workers = parsePositiveIntFlag(arg, val);
    } else if (arg === '--sonar-timeout-ms') {
      sonarTimeoutMs = parsePositiveIntFlag(arg, val);
    } else if (arg === '--feature-branch') {
      featureBranch = val;
    } else if (arg === '--github-owner') {
      githubOwner = val;
    } else if (arg === '--github-repo') {
      githubRepo = val;
    } else if (arg === '--evidence-base-url') {
      evidenceBaseUrl = val;
    } else {
      memoryPath = val;
    }
  }

  return {
    subcommand,
    workers,
    sonarTimeoutMs,
    memoryPath,
    queueOnly,
    openDraftPr,
    featureBranch,
    githubOwner,
    githubRepo,
    publishFeatureBranch,
    evidenceBaseUrl,
    forwardedArgv,
  };
}

export function parseLazydevArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): LazydevArgs {
  const extracted = extractLazydevFlags(argv);
  const base = parseNightshiftLauncherArgs(extracted.forwardedArgv, env);
  return {
    ...base,
    ...(extracted.subcommand ? { subcommand: extracted.subcommand } : {}),
    workers: extracted.workers,
    sonarTimeoutMs: extracted.sonarTimeoutMs,
    ...(extracted.memoryPath ? { memoryPath: extracted.memoryPath } : {}),
    queueOnly: extracted.queueOnly,
    ...(extracted.openDraftPr ? { openDraftPr: true } : {}),
    ...(extracted.featureBranch ? { featureBranch: extracted.featureBranch } : {}),
    ...(extracted.githubOwner ? { githubOwner: extracted.githubOwner } : {}),
    ...(extracted.githubRepo ? { githubRepo: extracted.githubRepo } : {}),
    ...(extracted.publishFeatureBranch ? { publishFeatureBranch: true } : {}),
    ...(extracted.evidenceBaseUrl ? { evidenceBaseUrl: extracted.evidenceBaseUrl } : {}),
  };
}

export function formatLazydevHelp(): string {
  return [
    'Usage: lazydev [start] --repo <path> --quality <sonar-eu|external> [options]',
    '       npm run lazydev -- [start] --repo <path> --quality <sonar-eu|external> [options]',
    '',
    'LazyDev Milestone 1 risk-prioritized shift runner (preserves all nightshift flags).',
    '',
    'LazyDev Options:',
    '  start                     Optional subcommand (for `lazydev start ...`)',
    '  --workers <n>             Number of LPT cost-weighted shard buckets (default: 1)',
    '  --sonar-timeout-ms <ms>   Timeout for SonarCloud EU metrics fetch (default: 10000)',
    '  --memory-path <path>      Path to @future-agi/omega-memory store file',
    '  --queue-only              Build/resume runs/<runId>/queue.json and exit without running crew',
    '  --open-draft-pr           Create or update one Draft PR via Octokit after autopsy',
    '  --feature-branch <name>   Verified feature branch for Draft PR (default: nightshift/mutants-killed)',
    '  --github-owner <owner>    GitHub repository owner for Draft PR delivery',
    '  --github-repo <repo>      GitHub repository name for Draft PR delivery',
    '  --publish-feature-branch  Opt in to safe non-force fast-forward push to matching remote',
    '  --evidence-base-url <url> Base URL/path prefix for runs/<runId>/ Markdown evidence links',
    '',
    'Preserved Nightshift Flags:',
    '  --repo, --repos, --mutate, --max-shards, --budget-usd, --quality,',
    '  --target-project, --sonar-project, --sonar-org, --sonar-branch,',
    '  --sonar-ref, --quality-cmd, --runs-root, --run-id, --resume,',
    '  --dry-run, --preflight, --final-rescan, --no-final-rescan, --help',
  ].join('\n');
}

function generateLazydevRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const rand = randomBytes(3).toString('hex');
  return `lazydev-${stamp}-${rand}`;
}

async function computeFileRef(filePath: string): Promise<{ path: string; sha256: string; bytes: number }> {
  const abs = resolve(filePath);
  const text = await readFile(abs, 'utf8');
  return {
    path: abs,
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

async function resumeExistingRiskQueue(
  queuePath: string,
  repoPath: string,
  store: CheckpointStore,
): Promise<PersistedRiskQueue> {
  const checkpoint = await store.load();
  if (checkpoint?.repoPath && resolve(checkpoint.repoPath) !== resolve(repoPath)) {
    throw new Error(`Checkpoint repoPath mismatch: expected ${repoPath}, got ${checkpoint.repoPath}`);
  }
  const expectedSha = checkpoint?.queueRef?.sha256;
  const loaded = await loadRiskQueue(queuePath, expectedSha);
  if (!loaded) {
    throw new Error(`Cannot resume: missing risk queue at ${queuePath}`);
  }
  if (resolve(loaded.repoPath) !== resolve(repoPath)) {
    throw new Error(`Cross-repo risk queue rejected: queue is for ${loaded.repoPath}, not ${repoPath}`);
  }
  const ref = await computeFileRef(queuePath);
  if (expectedSha && ref.sha256 !== expectedSha) {
    throw new Error(`Tampered risk queue rejected at ${queuePath}`);
  }
  return { queue: loaded, ref };
}

async function prepareRiskQueue(
  args: LazydevArgs,
  repoPath: string,
  runId: string,
  runsRoot: string,
  store: CheckpointStore,
  deps: LazydevDeps,
): Promise<PersistedRiskQueue> {
  const queuePath = resolveRiskQueuePath(runId, runsRoot);
  if (args.resume) {
    return resumeExistingRiskQueue(queuePath, repoPath, store);
  }

  // Discover all shards before scoring so maxShards is applied after ranking.
  const targets = args.mutate === undefined
    ? await discoverSourceShards(repoPath)
    : [await validateMutateFile(repoPath, args.mutate)];
  const env = deps.env ?? process.env;
  const fetchSonar = deps.fetchSonarFn ?? fetchSonarTargetMetrics;
  const collectLocal = deps.collectLocalFn ?? collectLocalFileMetrics;

  const [sonarRes, localByFile, memoryByFile] = await Promise.all([
    fetchSonar({
      projectKey: args.targetProjectKey ?? env.SONAR_PROJECT_KEY,
      branch: args.branchName,
      token: env.SONAR_TOKEN,
      targets,
      timeoutMs: args.sonarTimeoutMs,
      cacheRoot: join(runsRoot, '.sonar-cache'),
    }),
    collectLocal({ repoPath, targets }),
    new RiskMemoryClient({
      memoryPath: args.memoryPath ?? join(runsRoot, '.omega-memory.json'),
      workspaceId: repoPath,
    }).recallDeadEnds(targets),
  ]);

  return buildAndPersistRiskQueue({
    runId,
    repoPath,
    targets,
    sonarByFile: sonarRes.byFile,
    localByFile,
    memoryByFile,
    sonarSource: sonarRes.source,
    workerCount: args.workers,
    runsRoot,
    queuePath,
    now: deps.now,
  });
}

function buildCliArgsForLazydev(args: LazydevArgs, repoPath: string): string[] {
  const cliArgs: string[] = [args.dryRun ? '--preflight' : '--shift', '--repo', repoPath];
  if (args.finalRescan === false) cliArgs.push('--no-final-rescan');
  if (args.qualityMode) cliArgs.push('--quality', args.qualityMode);
  if (args.mutate) cliArgs.push('--mutate', args.mutate);
  if (args.maxShards !== undefined) cliArgs.push('--max-shards', String(args.maxShards));
  if (args.budgetUsdMicros !== undefined) {
    cliArgs.push('--budget-usd', String(args.budgetUsdMicros / 1_000_000));
  }
  if (args.targetProjectKey) cliArgs.push('--target-project', args.targetProjectKey);
  if (args.organization) cliArgs.push('--sonar-org', args.organization);
  if (args.branchName) cliArgs.push('--sonar-branch', args.branchName);
  if (args.referenceBranch) cliArgs.push('--sonar-ref', args.referenceBranch);
  if (args.qualityCommand) cliArgs.push('--quality-cmd', args.qualityCommand);
  return cliArgs;
}

function validateLazydevArgs(args: LazydevArgs): string | undefined {
  if (!args.repoPath) {
    return 'Error: --repo (or --repos) is required.';
  }
  if (!args.queueOnly && !args.qualityMode) {
    return 'Error: --quality <sonar-eu|external> is required (or set NIGHTSHIFT_QUALITY).';
  }
  return undefined;
}

async function isArtifactRefValid(ref: DiskArtifactRef | undefined): Promise<boolean> {
  if (!ref) return false;
  try {
    const content = await readFile(ref.path, 'utf8');
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    return sha256 === ref.sha256;
  } catch {
    return false;
  }
}

function resolveGithubRepoSlug(
  args: LazydevArgs,
  env: NodeJS.ProcessEnv,
): { owner: string; repo: string } | undefined {
  if (args.githubOwner && args.githubRepo) {
    return { owner: args.githubOwner, repo: args.githubRepo };
  }
  const slug = env.GITHUB_REPOSITORY?.trim();
  if (!slug || !slug.includes('/')) return undefined;
  const [owner, repo] = slug.split('/', 2);
  return owner && repo ? { owner, repo } : undefined;
}

async function readCachedAutopsySummary(htmlPath: string): Promise<AutopsySummary | undefined> {
  try {
    const html = await readFile(htmlPath, 'utf8');
    const marker = '<script type="application/json" id="night-shift-autopsy-summary">';
    const start = html.indexOf(marker);
    if (start === -1) return undefined;
    const jsonStart = start + marker.length;
    const end = html.indexOf('</script>', jsonStart);
    if (end === -1) return undefined;
    const unescaped = html.slice(jsonStart, end).replaceAll('<\\/', '</');
    return JSON.parse(unescaped) as AutopsySummary;
  } catch {
    return undefined;
  }
}

async function runM6DeliveryStage(input: {
  args: LazydevArgs;
  repoPath: string;
  scopedRunId: string;
  runsRoot: string;
  store: CheckpointStore;
  logger: Logger;
  io: LauncherIO;
  deps: LazydevDeps;
}): Promise<void> {
  const env = input.deps.env ?? process.env;
  const cp = await input.store.load();
  if (!cp) return;

  let summary: AutopsySummary | undefined;
  const hasAutopsy = await isArtifactRefValid(cp.autopsyRef);
  if (hasAutopsy && cp.autopsyRef) {
    input.io.stdout.write(`Autopsy HTML (cached): ${cp.autopsyRef.path}\n`);
  } else {
    const autopsyRes = await safeCall(
      () => writeAutopsyHtml({
        runId: input.scopedRunId,
        runsRoot: input.runsRoot,
        env,
        now: input.deps.now,
        ...(input.deps.autopsyHtmlPath ? { autopsyHtmlPath: input.deps.autopsyHtmlPath } : {}),
      }),
      { label: 'm6-write-autopsy' },
    );
    if (!autopsyRes.ok) {
      input.io.stderr.write(`Autopsy HTML generation failed: ${autopsyRes.error}\n`);
      return;
    }
    summary = autopsyRes.value.summary;
    await input.store.recordAutopsyRef(autopsyRes.value.ref);
    input.logger.info(`M6 autopsy generated: ${autopsyRes.value.htmlPath}`, {
      component: 'Delivery',
      event: 'm6-autopsy-written',
    });
    input.io.stdout.write(`Autopsy HTML: ${autopsyRes.value.htmlPath}\n`);
  }

  if (!input.args.openDraftPr) return;

  const slug = resolveGithubRepoSlug(input.args, env);
  if (!slug) {
    input.io.stderr.write('Draft PR skipped: missing --github-owner/--github-repo or GITHUB_REPOSITORY.\n');
    return;
  }

  const requestedFeatureBranch = input.args.featureBranch ?? env.NIGHTSHIFT_FEATURE_BRANCH;
  const promotionRes = await safeCall(
    () => resolveVerifiedPromotion({
      checkpoint: cp,
      runId: input.scopedRunId,
      repoPath: input.repoPath,
      ...(requestedFeatureBranch ? { requestedFeatureBranch } : {}),
    }),
    { label: 'm6-resolve-verified-promotion' },
  );
  if (!promotionRes.ok) {
    input.logger.warn(`M6 Draft PR skipped: ${promotionRes.error}`, {
      component: 'Delivery',
      event: 'm6-draft-pr-skipped',
    });
    input.io.stderr.write(`Draft PR skipped: ${promotionRes.error}\n`);
    return;
  }

  const baseBranch = input.args.referenceBranch ?? 'main';

  const resolvedSummary = summary
    ?? (hasAutopsy && cp.autopsyRef ? await readCachedAutopsySummary(cp.autopsyRef.path) : undefined)
    ?? await buildAutopsySummary({
      runId: input.scopedRunId,
      runsRoot: input.runsRoot,
      env,
      now: input.deps.now,
    });

  const prRes = await deliverDraftPr({
    runId: input.scopedRunId,
    runsRoot: input.runsRoot,
    repoPath: input.repoPath,
    owner: slug.owner,
    repo: slug.repo,
    headBranch: promotionRes.value.integrationBranch,
    expectedIntegrationBranch: promotionRes.value.integrationBranch,
    expectedHeadSha: promotionRes.value.expectedHeadSha,
    baseBranch,
    publishFeatureBranch: input.args.publishFeatureBranch ?? env.NIGHTSHIFT_PUBLISH_FEATURE_BRANCH === '1',
    ...(input.args.evidenceBaseUrl ?? env.NIGHTSHIFT_EVIDENCE_BASE_URL
      ? { evidenceBaseUrl: input.args.evidenceBaseUrl ?? env.NIGHTSHIFT_EVIDENCE_BASE_URL }
      : {}),
    summary: resolvedSummary,
    ...(input.deps.octokit ? { octokit: input.deps.octokit } : {}),
    ...(input.deps.fetchFn ? { fetchFn: input.deps.fetchFn } : {}),
    env,
    now: input.deps.now,
    ...(cp.draftPrRef ? { existingDraftPrRef: cp.draftPrRef } : {}),
  });

  if (!prRes.ok) {
    input.logger.warn(`M6 Draft PR skipped: ${prRes.error}`, {
      component: 'Delivery',
      event: 'm6-draft-pr-skipped',
    });
    input.io.stderr.write(`Draft PR skipped: ${prRes.error}\n`);
    return;
  }

  if (prRes.action !== 'skipped_idempotent') {
    await input.store.recordDraftPrRef(prRes.ref);
    input.logger.info(`M6 Draft PR ${prRes.action}: ${prRes.htmlUrl}`, {
      component: 'Delivery',
      event: 'm6-draft-pr-delivered',
    });
  }
  input.io.stdout.write(`Draft PR (${prRes.action}): ${prRes.htmlUrl}\n`);
}

async function executeLazydevRepo(input: {
  args: LazydevArgs;
  rawRepoPath: string;
  scopedRunId: string;
  runsRoot: string;
  store: CheckpointStore;
  logger: Logger;
  io: LauncherIO;
  deps: LazydevDeps;
}): Promise<number> {
  const repoCheck = await safeCall(() => validateRepoPath(input.rawRepoPath), { label: 'validate-repo' });
  if (!repoCheck.ok) {
    input.io.stderr.write(`Error: ${repoCheck.error}\n`);
    return 1;
  }
  const repoPath = repoCheck.value;
  const queueRes = await safeCall(
    () => prepareRiskQueue(input.args, repoPath, input.scopedRunId, input.runsRoot, input.store, input.deps),
    { label: 'prepare-risk-queue' },
  );
  if (!queueRes.ok) {
    input.io.stderr.write(`Error building risk queue: ${queueRes.error}\n`);
    return 1;
  }

  const { queue, ref } = queueRes.value;
  input.io.stdout.write(
    `LazyDev risk queue ready: ${ref.path} (${queue.orderedTargets.length} active, ${queue.skippedTargets.length} skipped, ${queue.workerCount} bucket(s))\n`,
  );
  if (input.args.queueOnly) {
    return 0;
  }

  const scopedDir = join(input.runsRoot, input.scopedRunId);
  const runCliFn = input.deps.runCliFn ?? runCli;
  const forwarded = buildCliArgsForLazydev(input.args, repoPath);
  const exitCode = await runCliFn(forwarded, input.io, {
    ...input.deps.cliDeps,
    env: input.deps.env ?? input.deps.cliDeps?.env,
    store: input.store,
    logger: input.logger,
    runId: input.scopedRunId,
    runsRoot: input.runsRoot,
    memoryPath: input.args.memoryPath ?? join(input.runsRoot, '.omega-memory.json'),
    caughtCheatsPath: input.deps.cliDeps?.caughtCheatsPath ?? join(scopedDir, 'caught_cheats.json'),
    enableRiskQueue: true,
    riskQueue: queue,
    riskQueueRef: ref,
    riskQueuePath: ref.path,
    enableDiscovery: input.deps.cliDeps?.enableDiscovery ?? true,
    specQuestionsPath: input.deps.cliDeps?.specQuestionsPath ?? join(scopedDir, 'spec_questions.json'),
    skippedPath: input.deps.cliDeps?.skippedPath ?? join(scopedDir, 'skipped.json'),
    classifiedEvidencePath: input.deps.cliDeps?.classifiedEvidencePath ?? join(scopedDir, 'classified-evidence.json'),
    reportMarkdownPath: input.deps.cliDeps?.reportMarkdownPath ?? join(scopedDir, 'morning-report.md'),
    reportHtmlPath: input.deps.cliDeps?.reportHtmlPath ?? join(scopedDir, 'morning-report.html'),
    reportPrSummaryPath: input.deps.cliDeps?.reportPrSummaryPath ?? join(scopedDir, 'pr-summary.md'),
    enableHoldoutSplit: input.deps.cliDeps?.enableHoldoutSplit ?? true,
    enableHistoricalReplay: input.deps.cliDeps?.enableHistoricalReplay ?? true,
    historicalReplayPath: input.deps.cliDeps?.historicalReplayPath ?? join(scopedDir, 'historical-replay.json'),
    enableCandidateVerification: input.deps.cliDeps?.enableCandidateVerification ?? true,
    verificationEvidencePath: input.deps.cliDeps?.verificationEvidencePath ?? join(scopedDir, 'verification-evidence.json'),
  });

  if (!input.args.dryRun) {
    await runM6DeliveryStage({ ...input, repoPath });
  }
  return exitCode;
}

export async function runLazydev(
  argv: readonly string[],
  io: LauncherIO = { stdout: process.stdout, stderr: process.stderr },
  deps: LazydevDeps = {},
): Promise<number> {
  let args: LazydevArgs;
  try {
    args = parseLazydevArgs(argv, deps.env ?? process.env);
  } catch (error) {
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (args.help) {
    io.stdout.write(`${formatLazydevHelp()}\n`);
    return 0;
  }

  const validationError = validateLazydevArgs(args);
  if (validationError) {
    io.stderr.write(`${validationError}\n`);
    return 2;
  }

  const now = (deps.now ?? (() => new Date()))();
  const runId = args.resume ?? args.runId ?? generateLazydevRunId(now);
  if (!isSafeRunId(runId)) {
    io.stderr.write(`Error: Invalid run id '${runId}'.\n`);
    return 2;
  }

  const runsRoot = resolve(args.runsRoot ?? deps.runsRoot ?? 'runs');
  const repoTargets = args.repoPaths && args.repoPaths.length > 0 ? args.repoPaths : [args.repoPath!];
  const multiRepo = repoTargets.length > 1;

  for (let idx = 0; idx < repoTargets.length; idx += 1) {
    const scopedRunId = multiRepo ? `${runId}-repo${idx + 1}` : runId;
    const scopedDir = join(runsRoot, scopedRunId);
    const store = !multiRepo && deps.cliDeps?.store
      ? deps.cliDeps.store
      : new CheckpointStore(join(scopedDir, 'nightshift-state.json'));
    const logger = !multiRepo && deps.cliDeps?.logger
      ? deps.cliDeps.logger
      : new Logger({ path: join(scopedDir, 'night-shift.log') });

    const exitCode = await executeLazydevRepo({
      args,
      rawRepoPath: repoTargets[idx]!,
      scopedRunId,
      runsRoot,
      store,
      logger,
      io,
      deps,
    });
    if (exitCode !== 0) return exitCode;
  }

  return 0;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isDirectExecution()) {
  runLazydev(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`LazyDev fatal error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}

export type { CliArgs };
