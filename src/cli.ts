import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GateTestRunner, QualityChecker } from './crew/gatekeeper.js';
import { runNightshiftCrew } from './crew/nightshiftCrew.js';
import { runPreflight, type QualityMode } from './crew/preflight.js';
import { reconcileRecoveryOnStartup } from './git/recovery.js';
import {
  buildMorningReportData,
  hasSimulationMarkers,
  loadVerifiedVerificationEvidence,
} from './report/evidence.js';
import { runFinalRescanForShift } from './report/finalRescan.js';
import { writeMorningReportFiles } from './report/morningReport.js';
import {
  buildPrTitle,
  openDraftPr,
  sendWebhookDigest,
  type ExecGhFn,
} from './report/prSummary.js';
import type { RiskQueueArtifactRef, RiskQueueDocument } from './risk/riskQueue.js';
import type { runContractGuard } from './discovery/contractGuard.js';
import { runScan } from './scan.js';
import { parseBudgetUsdMicros } from './state/budget.js';
import { CheckpointStore } from './state/checkpoint.js';
import { resolveExecutionLockPaths, withExecutionLock } from './state/lock.js';
import { Logger } from './state/logger.js';
import type { StrykerExec } from './stryker/types.js';
import { redactSecrets, type TirionProcessRunner, type runTirionWorker } from './workers/tirionWorker.js';

export type CliMode = 'scan' | 'shift' | 'preflight' | 'report';

export interface CliArgs {
  help: boolean;
  mode: CliMode;
  repoPath: string;
  repoPaths?: string[];
  explicitRepoPath?: string;
  finalRescan: boolean;
  mutate?: string;
  maxShards?: number;
  budgetUsdMicros?: number;
  qualityMode?: QualityMode;
  targetProjectKey?: string;
  organization?: string;
  branchName?: string;
  referenceBranch?: string;
  qualityCommand?: string;
  openDraftPr?: boolean;
  webhookUrl?: string;
  quiet?: boolean;
}

export interface CliIO {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
}

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  store?: CheckpointStore;
  logger?: Logger;
  pnpmBin?: string;
  tirionBin?: string;
  scannerCommand?: string;
  fetchFn?: typeof fetch;
  strykerExec?: StrykerExec;
  gatekeeperStrykerExec?: StrykerExec;
  runWorker?: typeof runTirionWorker;
  tirionRunner?: TirionProcessRunner;
  runTests?: GateTestRunner;
  runQualityCheck?: QualityChecker;
  reportMarkdownPath?: string;
  reportHtmlPath?: string;
  reportPrSummaryPath?: string;
  execGhFn?: ExecGhFn;
  runId?: string;
  runsRoot?: string;
  memoryPath?: string;
  caughtCheatsPath?: string;
  enableRiskQueue?: boolean;
  riskQueue?: RiskQueueDocument;
  riskQueueRef?: RiskQueueArtifactRef;
  riskQueuePath?: string;
  enableDiscovery?: boolean;
  specQuestionsPath?: string;
  skippedPath?: string;
  classifiedEvidencePath?: string;
  contractGuardFn?: typeof runContractGuard;
  enableHoldoutSplit?: boolean;
  enableHistoricalReplay?: boolean;
  historicalReplayPath?: string;
  runReplayVitest?: import('./challenger/historicalReplay.js').ReplayVitestRunner;
  enableCandidateVerification?: boolean;
  verificationEvidencePath?: string;
  runVerificationVitest?: import('./verification/verifyCandidate.js').VerificationVitestRunner;
  runSonarEuFn?: (input: import('./verification/verifyCandidate.js').SonarVerificationInput) => Promise<import('./verification/verifyCandidate.js').SonarCandidateEvidence>;
}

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
  '--webhook-url',
]);

function parseRepoList(raw: string): string[] {
  const parts = raw.split(',').map(p => p.trim());
  if (parts.length === 0 || parts.some(p => p.length === 0)) {
    throw new Error('--repos requires a comma-separated list of non-empty repository paths');
  }
  return parts;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const result: CliArgs = { help: false, mode: 'scan', repoPath: process.cwd(), finalRescan: true };
  const seen = new Set<string>();
  let sawShift = false;
  let sawPreflight = false;
  let sawReport = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      result.help = true;
      continue;
    }
    if (argument === '--shift') {
      if (sawShift) throw new Error('Duplicate option: --shift');
      sawShift = true;
      result.mode = 'shift';
      continue;
    }
    if (argument === '--preflight') {
      if (sawPreflight) throw new Error('Duplicate option: --preflight');
      sawPreflight = true;
      result.mode = 'preflight';
      continue;
    }
    if (argument === '--report') {
      if (sawReport) throw new Error('Duplicate option: --report');
      sawReport = true;
      result.mode = 'report';
      continue;
    }
    if (argument === '--final-rescan') {
      result.finalRescan = true;
      continue;
    }
    if (argument === '--no-final-rescan') {
      result.finalRescan = false;
      continue;
    }
    if (argument === '--open-draft-pr') {
      result.openDraftPr = true;
      continue;
    }
    if (argument === '--quiet') {
      result.quiet = true;
      continue;
    }
    if (argument === undefined || !VALUE_FLAGS.has(argument)) {
      if (argument?.startsWith('-')) throw new Error(`Unknown flag: ${argument}`);
      throw new Error(`Unexpected positional argument: ${argument ?? ''}`);
    }
    if (seen.has(argument)) throw new Error(`Duplicate option: ${argument}`);
    seen.add(argument);

    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-') || value.trim().length === 0) {
      throw new Error(`Missing value for ${argument}`);
    }
    if (value.includes('\0')) throw new Error(`${argument} contains invalid null byte`);
    index += 1;

    switch (argument) {
      case '--repo':
        result.repoPath = value;
        result.explicitRepoPath = value;
        break;
      case '--repos': {
        const paths = parseRepoList(value);
        result.repoPaths = paths;
        result.repoPath = paths[0]!;
        result.explicitRepoPath = paths[0]!;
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
      case '--webhook-url':
        if (!/^https?:\/\/\S+$/i.test(value)) {
          throw new Error('--webhook-url must be a valid http(s) URL');
        }
        result.webhookUrl = value;
        break;
    }
  }

  if (seen.has('--repo') && seen.has('--repos')) {
    throw new Error('--repo and --repos cannot be combined');
  }
  if (sawShift && sawPreflight) {
    throw new Error('--shift and --preflight cannot be combined');
  }
  if (sawReport && (sawShift || sawPreflight)) {
    throw new Error('--report cannot be combined with --shift or --preflight');
  }

  return result;
}

export function formatHelp(): string {
  return [
    'Usage: npm start -- [options]',
    '',
    'Scan TypeScript source shards with Stryker (default), run read-only --preflight checks, or execute full --shift Omega workflow.',
    '',
    'Modes:',
    '  (default)                 Scan-only mode (no patching or verification)',
    '  --preflight               Read-only prerequisite checks (no scan, patch, generation, or upload)',
    '  --shift                   Run preflight then full Omega Scout -> Triage -> Surgeon -> Gatekeeper shift',
    '  --report                  Regenerate morning reports offline from persisted checkpoint and logs',
    '',
    'Options:',
    '  --help, -h                Show this help',
    '  --repo <path>             Target repository (default: current directory)',
    '  --repos <p1,p2>           Comma-separated target repositories to process sequentially',
    '  --no-final-rescan         Skip automatic final Stryker rescan on promoted shards after --shift',
    '  --mutate <file>           Target one repo-relative file instead of discovering src files',
    '  --max-shards <n>          Process at most n discovered shards (positive integer)',
    '  --budget-usd <usd>        Post-call estimate cutoff in USD enforced before each generation/retry (not a provider hard cap)',
    '  --quality <mode>          Quality gate adapter: sonar-eu or external',
    '  --target-project <key>    Dedicated target project key (must differ from stryker-nightshift)',
    '  --sonar-project <key>     Alias for --target-project (SonarQube Cloud EU)',
    '  --sonar-org <org>         SonarQube Cloud EU organization',
    '  --sonar-branch <name>     Isolated SonarQube Cloud EU analysis branch (never main/master)',
    '  --sonar-ref <name>        Explicit SonarQube Cloud EU baseline branch (default: main)',
    '  --quality-cmd <cmd>       External quality checker executable (tokens via env only)',
    '  --open-draft-pr           Create a draft PR via gh after a shift with verified commits',
    '  --webhook-url <url>       Send concise shift digest JSON to a Discord/Slack webhook URL',
    '  --quiet                   Suppress compact live terminal progress lines during --shift',
    '',
  ].join('\n');
}

export async function runCli(
  argv: readonly string[],
  io?: CliIO,
  deps: CliDeps = {},
): Promise<number> {
  const resolvedIo = io ?? { stdout: process.stdout, stderr: process.stderr };
  const sourceEnv = deps.env ?? process.env;
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    resolvedIo.stderr.write(`Error: ${redactSecrets(errorMessage(error), sourceEnv)}\n\n${formatHelp()}`);
    return 2;
  }

  if (args.help) {
    resolvedIo.stdout.write(formatHelp());
    return 0;
  }

  if (args.repoPaths && args.repoPaths.length > 1) {
    let worstCode = 0;
    const baseStoreDir = dirname(deps.store?.path ?? new CheckpointStore().path);
    const baseLogDir = dirname(deps.logger?.path ?? new Logger().path);
    for (let i = 0; i < args.repoPaths.length; i += 1) {
      const targetRepo = args.repoPaths[i]!;
      const slug = buildMultiRepoSlug(i, targetRepo);
      const repoStore = new CheckpointStore(join(baseStoreDir, 'repos', slug, 'nightshift-state.json'));
      const repoLogger = new Logger({ path: join(baseLogDir, 'repos', slug, 'night-shift.log') });
      const repoReportDir = join(baseLogDir, 'repos', slug);
      resolvedIo.stdout.write(`\n=== [${i + 1}/${args.repoPaths.length}] Repository: ${targetRepo} ===\n`);
      const code = await runSingleRepoCli(
        { ...args, repoPath: targetRepo, explicitRepoPath: targetRepo },
        resolvedIo,
        sourceEnv,
        {
          ...deps,
          store: repoStore,
          logger: repoLogger,
          reportMarkdownPath: join(repoReportDir, 'morning-report.md'),
          reportHtmlPath: join(repoReportDir, 'morning-report.html'),
          reportPrSummaryPath: join(repoReportDir, 'pr-summary.md'),
        },
      );
      if (code !== 0) worstCode = code;
    }
    return worstCode;
  }

  return runSingleRepoCli(args, resolvedIo, sourceEnv, deps);
}

function buildMultiRepoSlug(index: number, repoPath: string): string {
  const resolved = resolve(repoPath);
  const name = basename(resolved).replace(/[^A-Za-z0-9._-]+/g, '_') || 'repo';
  const hash = createHash('sha256').update(resolved).digest('hex').slice(0, 8);
  return `${String(index + 1).padStart(2, '0')}-${name}-${hash}`;
}

async function runSingleRepoCli(
  args: CliArgs,
  resolvedIo: CliIO,
  sourceEnv: NodeJS.ProcessEnv,
  deps: CliDeps,
): Promise<number> {

  if (args.mode === 'report') {
    try {
      const store = deps.store ?? new CheckpointStore();
      const logger = deps.logger ?? new Logger();
      const written = await generateValidatedReport({
        store,
        logger,
        expectedRepoPath: args.explicitRepoPath,
        deps,
        env: sourceEnv,
      });
      resolvedIo.stdout.write(
        `Morning report (Markdown): ${written.markdownPath}\n` +
        `Morning report (HTML): ${written.htmlPath}\n` +
        (written.prSummaryPath ? `PR summary (Markdown): ${written.prSummaryPath}\n` : ''),
      );
      return 0;
    } catch (error) {
      resolvedIo.stderr.write(`Report generation failed: ${redactSecrets(errorMessage(error), sourceEnv)}\n`);
      return 1;
    }
  }

  if (args.mode === 'scan') {
    try {
      const storePath = deps.store?.path ?? new CheckpointStore().path;
      const lockPaths = await resolveExecutionLockPaths(args.repoPath, storePath);
      const result = await withExecutionLock(
        { lockPaths, mode: 'scan', repoPath: args.repoPath },
        () => runScan(args),
      );
      resolvedIo.stdout.write(
        `Scan-only complete: ${result.scanned.length} scanned, ${result.reused.length} reused.\n` +
        'No shards were verified.\n',
      );
      return 0;
    } catch (error) {
      resolvedIo.stderr.write(`Scan failed: ${redactSecrets(errorMessage(error), sourceEnv)}\n`);
      return 1;
    }
  }

  const preflight = await runPreflight({
    repoPath: args.repoPath,
    ...(args.qualityMode ? { qualityMode: args.qualityMode } : {}),
    ...(args.targetProjectKey ? { targetProjectKey: args.targetProjectKey } : {}),
    ...(args.organization ? { organization: args.organization } : {}),
    ...(args.branchName ? { branchName: args.branchName } : {}),
    ...(args.referenceBranch ? { referenceBranch: args.referenceBranch } : {}),
    ...(args.qualityCommand ? { qualityCommand: args.qualityCommand } : {}),
    ...(deps.pnpmBin ? { pnpmBin: deps.pnpmBin } : {}),
    ...(deps.tirionBin ? { tirionBin: deps.tirionBin } : {}),
    ...(deps.scannerCommand ? { scannerCommand: deps.scannerCommand } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(args.budgetUsdMicros !== undefined ? { budgetUsdMicros: args.budgetUsdMicros } : {}),
    env: sourceEnv,
  });

  if (args.mode === 'preflight') {
    for (const check of preflight.checks) {
      resolvedIo.stdout.write(`[${check.status}] ${check.name}: ${redactSecrets(check.detail, sourceEnv)}\n`);
    }
    if (!preflight.ok) {
      for (const err of preflight.errors) {
        resolvedIo.stderr.write(`Preflight failed: ${redactSecrets(err, sourceEnv)}\n`);
      }
      return 1;
    }
    resolvedIo.stdout.write('Preflight passed (read-only; no scan, patch, generation, or upload performed).\n');
    return 0;
  }

  if (!preflight.ok) {
    for (const err of preflight.errors) {
      resolvedIo.stderr.write(`Preflight failed: ${redactSecrets(err, sourceEnv)}\n`);
    }
    return 1;
  }

  try {
    const store = deps.store ?? new CheckpointStore();
    const logger = deps.logger ?? new Logger();
    const lockPaths = await resolveExecutionLockPaths(preflight.repoPath, store.path, { requireRepoLock: true });
    const { recoveryResult, crewResult, reportResult, reportError } = await withExecutionLock(
      { lockPaths, mode: 'shift', repoPath: preflight.repoPath },
      async () => {
        const recovery = await reconcileRecoveryOnStartup({
          repoPath: preflight.repoPath,
          store,
          logger,
        });
        const crew = await runNightshiftCrew({
          repoPath: preflight.repoPath,
          ...(args.mutate ? { mutate: args.mutate } : {}),
          ...(args.maxShards !== undefined ? { maxShards: args.maxShards } : {}),
          ...(args.budgetUsdMicros !== undefined ? { budgetUsdMicros: args.budgetUsdMicros } : {}),
          store,
          logger,
          ...(deps.strykerExec ? { strykerExec: deps.strykerExec } : {}),
          ...(deps.gatekeeperStrykerExec ? { gatekeeperStrykerExec: deps.gatekeeperStrykerExec } : {}),
          ...(deps.runWorker ? { runWorker: deps.runWorker } : {}),
          ...(deps.tirionBin ? { tirionBin: deps.tirionBin } : {}),
          ...(deps.tirionRunner ? { tirionRunner: deps.tirionRunner } : {}),
          ...(deps.runTests ? { runTests: deps.runTests } : {}),
          runQualityCheck: deps.runQualityCheck ?? preflight.qualityChecker,
          workerEnv: sourceEnv,
          executeGatekeeper: true,
          ...(deps.runId ? { runId: deps.runId } : {}),
          ...(deps.runsRoot ? { runsRoot: deps.runsRoot } : {}),
          ...(deps.memoryPath ? { memoryPath: deps.memoryPath } : {}),
          ...(deps.caughtCheatsPath ? { caughtCheatsPath: deps.caughtCheatsPath } : {}),
          ...(deps.enableRiskQueue ? { enableRiskQueue: deps.enableRiskQueue } : {}),
          ...(deps.riskQueue ? { riskQueue: deps.riskQueue } : {}),
          ...(deps.riskQueueRef ? { riskQueueRef: deps.riskQueueRef } : {}),
          ...(deps.riskQueuePath ? { riskQueuePath: deps.riskQueuePath } : {}),
          ...(deps.enableDiscovery ? { enableDiscovery: deps.enableDiscovery } : {}),
          ...(deps.specQuestionsPath ? { specQuestionsPath: deps.specQuestionsPath } : {}),
          ...(deps.skippedPath ? { skippedPath: deps.skippedPath } : {}),
          ...(deps.classifiedEvidencePath ? { classifiedEvidencePath: deps.classifiedEvidencePath } : {}),
          ...(deps.contractGuardFn ? { contractGuardFn: deps.contractGuardFn } : {}),
          ...(deps.enableHoldoutSplit ? { enableHoldoutSplit: deps.enableHoldoutSplit } : {}),
          ...(deps.enableHistoricalReplay ? { enableHistoricalReplay: deps.enableHistoricalReplay } : {}),
          ...(deps.historicalReplayPath ? { historicalReplayPath: deps.historicalReplayPath } : {}),
          ...(deps.runReplayVitest ? { runReplayVitest: deps.runReplayVitest } : {}),
          ...(deps.enableCandidateVerification ? { enableCandidateVerification: deps.enableCandidateVerification } : {}),
          ...(deps.verificationEvidencePath ? { verificationEvidencePath: deps.verificationEvidencePath } : {}),
          ...(args.qualityMode ? { qualityMode: args.qualityMode } : {}),
          ...(args.qualityMode === 'sonar-eu' && args.targetProjectKey && args.organization && args.branchName && args.referenceBranch
            ? {
                sonarConfig: {
                  targetProjectKey: args.targetProjectKey,
                  organization: args.organization,
                  branchName: args.branchName,
                  referenceBranch: args.referenceBranch,
                  ...(deps.scannerCommand ? { scannerCommand: deps.scannerCommand } : {}),
                  ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
                  env: sourceEnv,
                },
              }
            : {}),
          ...(deps.runVerificationVitest ? { runVerificationVitest: deps.runVerificationVitest } : {}),
          ...(deps.runSonarEuFn ? { runSonarEuFn: deps.runSonarEuFn } : {}),
          ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
          ...(!args.quiet ? { onProgress: (line: string) => resolvedIo.stdout.write(`${line}\n`) } : {}),
        });
        let generated: { markdownPath: string; htmlPath: string; prSummaryPath?: string; data: ReturnType<typeof buildMorningReportData> } | undefined;
        let genError: unknown;
        try {
          const verifiedTotal = recovery.verifiedShards.length + crew.verified.length;
          if (args.finalRescan && verifiedTotal > 0) {
            try {
              await runFinalRescanForShift({
                store,
                repoPath: preflight.repoPath,
                ...(deps.strykerExec ? { strykerExec: deps.strykerExec } : {}),
              });
            } catch (rescanError) {
              logger.warn(`Final rescan skipped: ${redactSecrets(errorMessage(rescanError), sourceEnv)}`, {
                component: 'Report',
                event: 'final-rescan-skipped',
              });
            }
          }
          const isSimulatedDeps = Boolean(
            deps.strykerExec ||
            deps.gatekeeperStrykerExec ||
            deps.runWorker ||
            deps.tirionRunner ||
            deps.runTests ||
            deps.runQualityCheck ||
            deps.runVerificationVitest ||
            deps.runSonarEuFn ||
            deps.runReplayVitest,
          );
          if (!isSimulatedDeps) {
            const currentCp = await store.load();
            const rawLog = await readLogTextSafe(logger.path);
            if (currentCp && !hasSimulationMarkers(currentCp, rawLog, sourceEnv)) {
              await store.recordLiveProvenance(true);
            }
          }
          generated = await generateValidatedReport({
            store,
            logger,
            expectedRepoPath: preflight.repoPath,
            deps,
            env: sourceEnv,
          });
        } catch (err) {
          genError = err;
        }
        return { recoveryResult: recovery, crewResult: crew, reportResult: generated, reportError: genError };
      },
    );

    const verifiedCount = recoveryResult.verifiedShards.length + crewResult.verified.length;
    const deferredCount = recoveryResult.deferredShards.length + crewResult.deferred.length;
    const pendingCount = crewResult.leftForRecovery.length;
    const budgetStoppedCount = crewResult.budgetStopped.length;
    resolvedIo.stdout.write(
      `Shift complete (${crewResult.workflowId}): ` +
      `${verifiedCount} verified, ` +
      `${deferredCount} deferred, ` +
      `${pendingCount} pending, ` +
      `${crewResult.skippedTerminal.length} skipped.\n`,
    );
    if (budgetStoppedCount > 0) {
      resolvedIo.stderr.write(`Budget stop: ${redactSecrets(crewResult.budgetStopped[0]!.reason, sourceEnv)}\n`);
    }
    if (reportResult) {
      const touchedAfter = reportResult.data.kpis.touchedFilesMeasuredAfter;
      const touchedAfterText = touchedAfter.value !== null
        ? `${touchedAfter.value.toFixed(2)}% (${touchedAfter.status})`
        : touchedAfter.status;
      resolvedIo.stdout.write(
        `Execution Boundary: ${reportResult.data.header.executionBoundary} (${redactSecrets(reportResult.data.header.executionBoundaryDetail, sourceEnv)})\n` +
        `Measured After (touched files): ${touchedAfterText}\n` +
        `Morning report (Markdown): ${reportResult.markdownPath}\n` +
        `Morning report (HTML): ${reportResult.htmlPath}\n` +
        (reportResult.prSummaryPath ? `PR summary (Markdown): ${reportResult.prSummaryPath}\n` : ''),
      );
      if (args.openDraftPr && verifiedCount > 0 && reportResult.prSummaryPath) {
        const prRes = await openDraftPr({
          repoPath: preflight.repoPath,
          headBranch: reportResult.data.header.integrationBranch,
          ...(args.referenceBranch ? { baseBranch: args.referenceBranch } : {}),
          title: buildPrTitle(reportResult.data),
          bodyFilePath: reportResult.prSummaryPath,
          ...(deps.execGhFn ? { execFn: deps.execGhFn } : {}),
          logger,
          env: sourceEnv,
        });
        if (prRes.ok) {
          resolvedIo.stdout.write(`Draft PR opened: ${prRes.url ?? 'created'}\n`);
        } else {
          resolvedIo.stderr.write(`Draft PR skipped: ${prRes.error ?? 'unknown error'}\n`);
        }
      }
      if (args.webhookUrl) {
        const hookRes = await sendWebhookDigest({
          webhookUrl: args.webhookUrl,
          data: reportResult.data,
          ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
          logger,
          env: sourceEnv,
        });
        if (hookRes.ok) {
          resolvedIo.stdout.write(`Webhook digest sent (HTTP ${hookRes.status ?? 200}).\n`);
        } else {
          resolvedIo.stderr.write(`Webhook digest failed: ${hookRes.error ?? 'unknown error'}\n`);
        }
      }
    } else if (reportError !== undefined) {
      resolvedIo.stderr.write(`Morning report write failed: ${redactSecrets(errorMessage(reportError), sourceEnv)}\n`);
    }
    return deferredCount === 0 && pendingCount === 0 && budgetStoppedCount === 0 && reportError === undefined ? 0 : 1;
  } catch (error) {
    resolvedIo.stderr.write(`Shift failed: ${redactSecrets(errorMessage(error), sourceEnv)}\n`);
    return 1;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readLogTextSafe(logPath: string): Promise<string> {
  try {
    return await readFile(logPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function generateValidatedReport(options: {
  store: CheckpointStore;
  logger: Logger;
  expectedRepoPath?: string;
  deps: CliDeps;
  env: NodeJS.ProcessEnv;
}): Promise<{ markdownPath: string; htmlPath: string; prSummaryPath?: string; data: ReturnType<typeof buildMorningReportData> }> {
  const checkpoint = await options.store.load();
  if (!checkpoint) {
    throw new Error(`No checkpoint found at ${options.store.path}`);
  }
  if (
    options.expectedRepoPath !== undefined &&
    checkpoint.repoPath !== undefined &&
    resolve(checkpoint.repoPath) !== resolve(options.expectedRepoPath)
  ) {
    throw new Error(
      `Checkpoint belongs to ${checkpoint.repoPath}, not ${resolve(options.expectedRepoPath)}`,
    );
  }
  const rawLogText = await readLogTextSafe(options.logger.path);
  const verificationEvidence = await loadVerifiedVerificationEvidence(checkpoint);
  const data = buildMorningReportData({
    checkpoint,
    rawLogText,
    verificationEvidence,
    repoPath: checkpoint.repoPath ?? options.expectedRepoPath ?? process.cwd(),
    env: options.env,
  });
  const reportDir = dirname(options.logger.path);
  const markdownPath = options.deps.reportMarkdownPath ?? join(reportDir, 'morning-report.md');
  const htmlPath = options.deps.reportHtmlPath ?? join(reportDir, 'morning-report.html');
  const prSummaryPath = options.deps.reportPrSummaryPath ?? join(reportDir, 'pr-summary.md');
  const written = await writeMorningReportFiles(data, {
    markdownPath,
    htmlPath,
    prSummaryPath,
    env: options.env,
  });
  return {
    markdownPath: written.markdownPath,
    htmlPath: written.htmlPath,
    ...(written.prSummaryPath ? { prSummaryPath: written.prSummaryPath } : {}),
    data,
  };
}

function isDirectExecution(): boolean {
  const scriptPath = process.argv[1];
  return scriptPath !== undefined && import.meta.url === pathToFileURL(resolve(scriptPath)).href;
}

if (isDirectExecution()) {
  void runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(`CLI failed: ${redactSecrets(errorMessage(error), process.env)}`);
    process.exitCode = 1;
  });
}
