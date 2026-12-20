import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  assertNoHoldoutLeak,
  readSealedHoldoutForEvaluator,
  sanitizeRepairText,
  type HoldoutMutantRecord,
} from '../challenger/holdoutSplit.js';
import {
  runHistoricalReplayForCandidate,
  type HistoricalReplayRef,
  type ReplayVitestRunner,
} from '../challenger/historicalReplay.js';
import {
  DEFAULT_ORCHESTRATOR_PROJECT_KEY,
  QualityAdapterError,
  assertSeparateProjects,
  execSubprocess,
} from '../crew/qualityAdapter.js';
import {
  SONARCLOUD_EU_URL,
  parseReportTaskMetadata,
  type SonarCloudEuCheckerConfig,
} from '../crew/sonarCloudQuality.js';
import {
  prepareCandidateCommit,
  verifyPreparedCandidateCommit,
  type ShardWorktreeHandle,
} from '../git/worktree.js';
import { resolveTrustedSonarScanner } from '../sonar/orchestratorSonar.js';
import type { DiskArtifactRef } from '../state/checkpoint.js';
import { runStryker } from '../stryker/runner.js';
import type { MutantCluster, StrykerExec, StrykerMutant } from '../stryker/types.js';
import { readJsonIfExists, writeAtomicJson } from '../utils/atomicJson.js';
import { safeCall } from '../utils/safeCall.js';
import { buildTirionEnv, redactSecrets } from '../workers/tirionWorker.js';

const DEFAULT_SONAR_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 30;
const FORBIDDEN_BRANCHES = new Set(['main', 'master']);
const FLAKE_SEED = 42;

export type VerificationFailureCode =
  | 'INVALID_CANDIDATE'
  | 'CLEAN_HEAD_FAILED'
  | 'FLAKE_DETECTED'
  | 'MUTANT_SURVIVED'
  | 'STRYKER_FAILED'
  | 'HISTORICAL_REPLAY_FAILED'
  | 'SONAR_UNAVAILABLE'
  | 'SONAR_QUALITY_FAILED'
  | 'SONAR_TIMEOUT'
  | 'HOLDOUT_INTEGRITY_ERROR';

export interface VitestVerificationInput {
  worktreePath: string;
  args: readonly string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface VitestVerificationResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  totalTests?: number;
  passedTests?: number;
}

export type VerificationVitestRunner = (input: VitestVerificationInput) => Promise<VitestVerificationResult>;

export interface TestToMutantEvidence {
  mutantId: string;
  mutatorName: string;
  line: number;
  replacement: string;
  status: string;
  killedByTests: string[];
  testsCompleted?: number;
}

export interface TestToCommitEvidence {
  commitSha: string;
  commitSubject: string;
  testNames: string[];
}

export interface AfterTouchedFileScore {
  filePath: string;
  total: number;
  killed: number;
  survived: number;
  timeout: number;
  noCoverage: number;
  compileError: number;
  ignored: number;
  mutationScore: number;
}

export interface SonarIssueDetail {
  rule: string;
  severity: string;
  component: string;
  line?: number;
  message: string;
}

export interface SonarCandidateEvidence {
  projectKey: string;
  branchName: string;
  analysisId: string;
  revision: string;
  qualityGateStatus: 'OK' | 'ERROR' | 'WARN';
  newIssues: number;
  newHotspots: number;
  issues: SonarIssueDetail[];
  hotspots: SonarIssueDetail[];
  summary: string;
}

export interface ShardVerificationEvidence {
  shardId: string;
  clusterKey: string;
  diffHash: string;
  candidateCommitSha: string;
  candidateTreeSha: string;
  baseSha: string;
  branchName: string;
  expectedTestPath: string;
  executionBoundary: 'live' | 'simulated';
  cleanHeadVitest: { passed: boolean; totalTests?: number; passedTests?: number; summary: string };
  flakeRuns: Array<{ run: 1 | 2; seed: 42; passed: boolean; totalTests?: number; passedTests?: number }>;
  testToMutant: TestToMutantEvidence[];
  testToCommit: TestToCommitEvidence[];
  afterTouchedFileScore: AfterTouchedFileScore;
  blindHoldoutKillRate: number | null;
  blindHoldoutTotal: number;
  blindHoldoutKilled: number;
  finalUnseenEvaluated: boolean;
  finalUnseenKillRate: number | null;
  finalUnseenTotal: number;
  finalUnseenKilled: number;
  historicalBugsCaught: number;
  historicalAssertionRegressions: number;
  sonar: SonarCandidateEvidence;
  verifiedAt: string;
}

export interface PersistedVerificationEvidence {
  version: 1;
  runId: string;
  updatedAt: string;
  shards: Record<string, Record<string, ShardVerificationEvidence>>;
}

export interface SonarVerificationInput {
  worktreePath: string;
  diffHash: string;
  candidateCommitSha: string;
  candidateTreeSha: string;
  baseSha: string;
  branchName: string;
  files: readonly string[];
  config: SonarCloudEuCheckerConfig;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface VerifyCandidateInput {
  repoPath: string;
  runId: string;
  runsRoot?: string;
  evidencePath?: string;
  expectedEvidenceSha256?: string;
  expectedEvidenceBytes?: number;
  worktree: ShardWorktreeHandle;
  expectedTestPath: string;
  cluster: MutantCluster;
  clusterKey: string;
  diffHash: string;
  qualityMode?: 'sonar-eu' | 'external';
  sonarConfig?: SonarCloudEuCheckerConfig;
  enableHoldoutSplit?: boolean;
  sealedHoldoutRef?: DiskArtifactRef;
  enableHistoricalReplay?: boolean;
  historicalReplayPath?: string;
  historicalReplayRef?: DiskArtifactRef;
  guardTokens?: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  now?: () => Date;
  runVitestFn?: VerificationVitestRunner;
  runStrykerFn?: typeof runStryker;
  strykerExec?: StrykerExec;
  runSonarEuFn?: (input: SonarVerificationInput) => Promise<SonarCandidateEvidence>;
  fetchFn?: typeof fetch;
  runReplayVitest?: ReplayVitestRunner;
  historicalReplayFn?: typeof runHistoricalReplayForCandidate;
}

export type VerifyCandidateResult =
  | {
      passed: true;
      candidateCommitSha: string;
      candidateTreeSha: string;
      evidence: ShardVerificationEvidence;
      evidenceRef: DiskArtifactRef;
      historicalReplayRef?: HistoricalReplayRef;
      executionBoundary: 'live' | 'simulated';
    }
  | {
      passed: false;
      code: VerificationFailureCode;
      reason: string;
      retryable: boolean;
      structuredFeedback: string;
      sonarEvidence?: Partial<SonarCandidateEvidence>;
    };

function makeFailure(
  code: VerificationFailureCode,
  reason: string,
  retryable: boolean,
  structuredFeedback: string,
  guardTokens: readonly string[],
  env: NodeJS.ProcessEnv,
  sonarEvidence?: Partial<SonarCandidateEvidence>,
): VerifyCandidateResult {
  const safeReason = redactSecrets(reason, env);
  const safeFeedback = sanitizeRepairText(redactSecrets(structuredFeedback, env), guardTokens);
  assertNoHoldoutLeak(safeFeedback, guardTokens, 'm5-verification-feedback');
  return {
    passed: false,
    code,
    reason: safeReason,
    retryable,
    structuredFeedback: safeFeedback,
    ...(sonarEvidence ? { sonarEvidence } : {}),
  };
}

function detectExecutionBoundary(input: VerifyCandidateInput): 'live' | 'simulated' {
  const hasMockedRunner = Boolean(
    input.runVitestFn ||
    input.runStrykerFn ||
    input.strykerExec ||
    input.runSonarEuFn ||
    input.runReplayVitest ||
    input.historicalReplayFn,
  );
  return hasMockedRunner ? 'simulated' : 'live';
}

async function defaultVitestRunner(input: VitestVerificationInput): Promise<VitestVerificationResult> {
  const localVitest = join(input.worktreePath, 'node_modules', '.bin', 'vitest');
  const res = await execSubprocess(
    localVitest,
    ['run', ...input.args],
    input.worktreePath,
    input.timeoutMs,
    input.env,
  );
  return {
    exitCode: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timedOut,
  };
}

function parseAddedTestNamesFromDiff(diffText: string): string[] {
  const names: string[] = [];
  const pattern = /^\+\s*(?:it|test)\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(diffText)) !== null) {
    if (match[2]) names.push(match[2]);
  }
  return [...new Set(names)];
}

async function extractCandidateAddedTestNames(
  worktreePath: string,
  expectedTestPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const diffRes = await safeCall(
    () => execSubprocess('git', ['diff', '--unified=0', 'HEAD', '--', expectedTestPath], worktreePath, 10_000, env),
    { label: 'm5-git-diff-tests' },
  );
  if (!diffRes.ok || diffRes.value.code !== 0) return [];
  return parseAddedTestNamesFromDiff(diffRes.value.stdout);
}

function isAllowedTestPath(filePath: string): boolean {
  return /(?:^|\/)tests?\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath);
}

function resolveKilledByTests(
  mutant: StrykerMutant,
  testFiles: Record<string, unknown> | undefined,
  addedTestNames: readonly string[],
): string[] {
  const mutantRecord = mutant as Record<string, unknown>;
  const rawIds = Array.isArray(mutantRecord.killedBy)
    ? mutantRecord.killedBy.filter((v): v is string => typeof v === 'string')
    : [];
  if (rawIds.length === 0) {
    return [...addedTestNames];
  }
  const nameById = new Map<string, string>();
  if (testFiles && typeof testFiles === 'object') {
    for (const fileEntry of Object.values(testFiles)) {
      const tests = (fileEntry as { tests?: unknown })?.tests;
      if (!Array.isArray(tests)) continue;
      for (const t of tests) {
        if (t && typeof t === 'object' && typeof (t as { id?: unknown }).id === 'string') {
          const id = (t as { id: string }).id;
          const name = typeof (t as { name?: unknown }).name === 'string' ? (t as { name: string }).name : id;
          nameById.set(id, name);
        }
      }
    }
  }
  return rawIds.map(id => nameById.get(id) ?? id);
}

function computeAfterTouchedFileScore(
  filePath: string,
  mutants: readonly StrykerMutant[],
): AfterTouchedFileScore {
  let killed = 0;
  let survived = 0;
  let timeout = 0;
  let noCoverage = 0;
  let compileError = 0;
  let ignored = 0;

  for (const m of mutants) {
    if (m.status === 'Killed') killed += 1;
    else if (m.status === 'Survived') survived += 1;
    else if (m.status === 'Timeout') timeout += 1;
    else if (m.status === 'NoCoverage') noCoverage += 1;
    else if (m.status === 'CompileError') compileError += 1;
    else if (m.status === 'Ignored') ignored += 1;
  }

  const denominator = mutants.length - ignored - compileError;
  const mutationScore = denominator > 0
    ? Number((((killed + timeout) / denominator) * 100).toFixed(2))
    : 0;

  return {
    filePath,
    total: mutants.length,
    killed,
    survived,
    timeout,
    noCoverage,
    compileError,
    ignored,
    mutationScore,
  };
}

async function runCleanHeadAndFlakeChecks(input: {
  worktreePath: string;
  vitestFn: VerificationVitestRunner;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<
  | {
      ok: true;
      cleanHead: { passed: boolean; totalTests?: number; passedTests?: number; summary: string };
      flakeRuns: Array<{ run: 1 | 2; seed: 42; passed: boolean; totalTests?: number; passedTests?: number }>;
    }
  | { ok: false; code: 'CLEAN_HEAD_FAILED' | 'FLAKE_DETECTED'; reason: string; feedback: string }
> {
  const cleanRes = await safeCall(
    () => input.vitestFn({ worktreePath: input.worktreePath, args: [], timeoutMs: input.timeoutMs, env: input.env }),
    { label: 'm5-clean-head-vitest' },
  );
  if (!cleanRes.ok || cleanRes.value.timedOut || cleanRes.value.exitCode !== 0) {
    const detail = !cleanRes.ok
      ? cleanRes.error
      : cleanRes.value.timedOut
        ? 'Clean HEAD Vitest timed out'
        : `Clean HEAD Vitest exited with ${cleanRes.value.exitCode ?? 'null'}: ${(cleanRes.value.stderr || cleanRes.value.stdout).trim()}`;
    return {
      ok: false,
      code: 'CLEAN_HEAD_FAILED',
      reason: detail,
      feedback: `Generated tests failed on clean HEAD. Fix test assertions without modifying src/.\nDetails: ${detail}`,
    };
  }

  const shuffleArgs = ['--sequence.shuffle', `--sequence.seed=${FLAKE_SEED}`];
  const flakeRuns: Array<{ run: 1 | 2; seed: 42; passed: boolean; totalTests?: number; passedTests?: number }> = [];

  for (const runNum of [1, 2] as const) {
    const res = await safeCall(
      () => input.vitestFn({ worktreePath: input.worktreePath, args: shuffleArgs, timeoutMs: input.timeoutMs, env: input.env }),
      { label: `m5-flake-shuffle-${runNum}` },
    );
    if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) {
      const detail = !res.ok
        ? res.error
        : res.value.timedOut
          ? `Shuffle run #${runNum} timed out`
          : `Shuffle run #${runNum} exited with ${res.value.exitCode ?? 'null'}: ${(res.value.stderr || res.value.stdout).trim()}`;
      return {
        ok: false,
        code: 'FLAKE_DETECTED',
        reason: `Flaky test detected during --sequence.shuffle --sequence.seed=${FLAKE_SEED} run #${runNum}: ${detail}`,
        feedback: [
          `Flake detected on Vitest --sequence.shuffle --sequence.seed=${FLAKE_SEED} (run #${runNum}).`,
          'Make tests order-independent, clean up mocks/spies in afterEach, and use vi.useFakeTimers() / vi.useRealTimers() for any Date/timer-dependent behavior.',
          `Details: ${detail}`,
        ].join('\n'),
      };
    }
    flakeRuns.push({
      run: runNum,
      seed: FLAKE_SEED,
      passed: true,
      ...(res.value.totalTests !== undefined ? { totalTests: res.value.totalTests } : {}),
      ...(res.value.passedTests !== undefined ? { passedTests: res.value.passedTests } : {}),
    });
  }

  if (
    flakeRuns[0]?.totalTests !== undefined &&
    flakeRuns[1]?.totalTests !== undefined &&
    (flakeRuns[0].totalTests !== flakeRuns[1].totalTests || flakeRuns[0].passedTests !== flakeRuns[1].passedTests)
  ) {
    return {
      ok: false,
      code: 'FLAKE_DETECTED',
      reason: 'Non-deterministic test count across repeated shuffle seed=42 runs',
      feedback: 'Test counts differed across repeated --sequence.shuffle --sequence.seed=42 runs. Remove shared mutable state and use vi.useFakeTimers() where applicable.',
    };
  }

  return {
    ok: true,
    cleanHead: {
      passed: true,
      ...(cleanRes.value.totalTests !== undefined ? { totalTests: cleanRes.value.totalTests } : {}),
      ...(cleanRes.value.passedTests !== undefined ? { passedTests: cleanRes.value.passedTests } : {}),
      summary: 'clean HEAD Vitest passed',
    },
    flakeRuns,
  };
}

async function fetchSonarJson<T>(
  fetchFn: typeof fetch,
  url: string,
  token: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const auth = Buffer.from(`${token}:`).toString('base64');
    const resp = await fetchFn(url, {
      method: 'GET',
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new QualityAdapterError(
        'QUALITY_UNAVAILABLE',
        `Sonar API ${new URL(url).pathname} HTTP ${resp.status}: ${redactSecrets(text, env)}`,
      );
    }
    return JSON.parse(text) as T;
  } catch (error) {
    if (error instanceof QualityAdapterError) throw error;
    if ((error as Error).name === 'AbortError') {
      throw new QualityAdapterError('TIMEOUT', `Sonar API request timed out (${timeoutMs}ms)`);
    }
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', `Sonar API request failed: ${redactSecrets(String(error), env)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function pollSonarCeTask(input: {
  fetchFn: typeof fetch;
  ceTaskUrl: string;
  ceTaskId: string;
  projectKey: string;
  branchName: string;
  token: string;
  deadlineMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<string> {
  for (let attempt = 0; attempt < DEFAULT_MAX_POLL_ATTEMPTS; attempt += 1) {
    const remaining = input.deadlineMs - Date.now();
    if (remaining <= 0) throw new QualityAdapterError('TIMEOUT', `Sonar CE task ${input.ceTaskId} timed out`);
    const data = await fetchSonarJson<{ task?: { status?: unknown; analysisId?: unknown; componentKey?: unknown; branch?: unknown } }>(
      input.fetchFn,
      input.ceTaskUrl,
      input.token,
      remaining,
      input.env,
    );
    const status = data.task?.status;
    if (status === 'SUCCESS') {
      const analysisId = typeof data.task?.analysisId === 'string' ? data.task.analysisId.trim() : '';
      if (!analysisId) throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Sonar CE task succeeded without analysisId');
      if (data.task?.componentKey && data.task.componentKey !== input.projectKey) {
        throw new QualityAdapterError('PROJECT_MISMATCH', 'Sonar CE task componentKey mismatch');
      }
      if (data.task?.branch && data.task.branch !== input.branchName) {
        throw new QualityAdapterError('DIFF_MISMATCH', 'Sonar CE task branch mismatch');
      }
      return analysisId;
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      throw new QualityAdapterError('QUALITY_UNAVAILABLE', `Sonar CE task ${input.ceTaskId} ended with ${String(status)}`);
    }
    await new Promise(r => setTimeout(r, Math.min(DEFAULT_POLL_INTERVAL_MS, Math.max(1, input.deadlineMs - Date.now()))));
  }
  throw new QualityAdapterError('TIMEOUT', `Sonar CE task ${input.ceTaskId} did not finish within poll limit`);
}

function parseSonarIssues(raw: unknown): SonarIssueDetail[] {
  const list = (raw as { issues?: unknown[] })?.issues;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 5).map((item) => {
    const rec = item as Record<string, unknown>;
    return {
      rule: String(rec.rule ?? 'unknown'),
      severity: String(rec.severity ?? 'UNKNOWN'),
      component: String(rec.component ?? ''),
      ...(typeof rec.line === 'number' ? { line: rec.line } : {}),
      message: String(rec.message ?? ''),
    };
  });
}

function parseSonarHotspots(raw: unknown): { total: number; items: SonarIssueDetail[] } {
  const hotspots = (raw as { hotspots?: unknown[]; paging?: { total?: unknown } });
  const list = Array.isArray(hotspots?.hotspots) ? hotspots.hotspots : [];
  const total = typeof hotspots?.paging?.total === 'number' ? hotspots.paging.total : list.length;
  const items = list.slice(0, 5).map((item) => {
    const rec = item as Record<string, unknown>;
    return {
      rule: String(rec.ruleKey ?? rec.securityCategory ?? 'hotspot'),
      severity: String(rec.vulnerabilityProbability ?? 'HIGH'),
      component: String(rec.component ?? ''),
      ...(typeof rec.line === 'number' ? { line: rec.line } : {}),
      message: String(rec.message ?? ''),
    };
  });
  return { total, items };
}

async function runSonarEuCandidateVerification(
  input: SonarVerificationInput,
  fetchFn: typeof fetch,
): Promise<SonarCandidateEvidence> {
  const { config, env, timeoutMs } = input;
  assertSeparateProjects(config.targetProjectKey, config.orchestratorProjectKey ?? DEFAULT_ORCHESTRATOR_PROJECT_KEY);
  const token = (env.SONAR_TOKEN ?? '').trim();
  if (!token) throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'SONAR_TOKEN is required for SonarQube Cloud EU');
  if (FORBIDDEN_BRANCHES.has(config.branchName)) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', `Forbidden Sonar analysis branch: ${config.branchName}`);
  }
  const rawUrl = config.serverUrl ?? SONARCLOUD_EU_URL;
  let end = rawUrl.length;
  while (end > 0 && rawUrl[end - 1] === '/') {
    end -= 1;
  }
  const serverUrl = rawUrl.slice(0, end);
  const resolvedScanner = await resolveTrustedSonarScanner({
    ...(config.scannerCommand ? { scannerCommand: config.scannerCommand } : {}),
    env,
  });
  if (!resolvedScanner) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'Trusted Sonar scanner executable not found');
  }

  const deadlineMs = Date.now() + timeoutMs;
  const tempDir = await mkdtemp(join(tmpdir(), 'nightshift-m5-sonar-'));
  const metadataPath = join(tempDir, 'report-task.txt');
  const workingDir = join(tempDir, 'work');

  try {
    const scannerArgs = [
      `-Dsonar.host.url=${serverUrl}`,
      `-Dsonar.organization=${config.organization}`,
      `-Dsonar.projectKey=${config.targetProjectKey}`,
      `-Dsonar.branch.name=${config.branchName}`,
      `-Dsonar.newCode.referenceBranch=${config.referenceBranch}`,
      `-Dsonar.scm.revision=${input.candidateCommitSha}`,
      `-Dsonar.scanner.metadataFilePath=${metadataPath}`,
      `-Dsonar.working.directory=${workingDir}`,
      ...(config.scannerArgs ?? []),
    ];
    const scanRes = await execSubprocess(
      resolvedScanner.bin,
      scannerArgs,
      input.worktreePath,
      Math.max(1, deadlineMs - Date.now()),
      {
        ...buildTirionEnv(env),
        SONAR_TOKEN: token,
        NIGHTSHIFT_DIFF_HASH: input.diffHash,
        NIGHTSHIFT_CANDIDATE_COMMIT: input.candidateCommitSha,
      },
    );
    if (scanRes.timedOut) throw new QualityAdapterError('TIMEOUT', `SonarScanner timed out after ${timeoutMs}ms`);
    if (scanRes.code !== 0) {
      throw new QualityAdapterError('QUALITY_UNAVAILABLE', `SonarScanner failed (${scanRes.code}): ${redactSecrets(scanRes.stderr || scanRes.stdout, env)}`);
    }

    const rawTask = await readFile(metadataPath, 'utf8');
    const metadata = parseReportTaskMetadata(rawTask, {
      targetProjectKey: config.targetProjectKey,
      orchestratorProjectKey: config.orchestratorProjectKey ?? DEFAULT_ORCHESTRATOR_PROJECT_KEY,
      trustedOrigins: new Set([new URL(serverUrl).origin]),
    });

    const analysisId = await pollSonarCeTask({
      fetchFn,
      ceTaskUrl: metadata.ceTaskUrl,
      ceTaskId: metadata.ceTaskId,
      projectKey: config.targetProjectKey,
      branchName: config.branchName,
      token,
      deadlineMs,
      env,
    });

    const analysesUrl = new URL('/api/project_analyses/search', metadata.serverUrl);
    analysesUrl.searchParams.set('project', config.targetProjectKey);
    analysesUrl.searchParams.set('branch', config.branchName);
    analysesUrl.searchParams.set('ps', '1');
    const analyses = await fetchSonarJson<{ analyses?: Array<{ key?: unknown; revision?: unknown }> }>(
      fetchFn,
      analysesUrl.toString(),
      token,
      deadlineMs - Date.now(),
      env,
    );
    const latest = analyses.analyses?.[0];
    if (!latest || latest.key !== analysisId || latest.revision !== input.candidateCommitSha) {
      throw new QualityAdapterError('DIFF_MISMATCH', 'Latest Sonar analysis is stale or not bound to candidate commit SHA');
    }

    const gateUrl = new URL('/api/qualitygates/project_status', metadata.serverUrl);
    gateUrl.searchParams.set('analysisId', analysisId);
    const gateResp = await fetchSonarJson<{ projectStatus?: { status?: unknown } }>(
      fetchFn,
      gateUrl.toString(),
      token,
      deadlineMs - Date.now(),
      env,
    );
    const gateStatus = gateResp.projectStatus?.status;
    if (gateStatus !== 'OK' && gateStatus !== 'ERROR' && gateStatus !== 'WARN') {
      throw new QualityAdapterError('INCOMPLETE_EVIDENCE', `Unsupported Sonar quality gate status: ${String(gateStatus)}`);
    }

    const issuesUrl = new URL('/api/issues/search', metadata.serverUrl);
    issuesUrl.searchParams.set('componentKeys', config.targetProjectKey);
    issuesUrl.searchParams.set('branch', config.branchName);
    issuesUrl.searchParams.set('inNewCodePeriod', 'true');
    issuesUrl.searchParams.set('resolved', 'false');
    issuesUrl.searchParams.set('ps', '10');
    const issuesResp = await fetchSonarJson<{ total?: unknown; issues?: unknown[] }>(
      fetchFn,
      issuesUrl.toString(),
      token,
      deadlineMs - Date.now(),
      env,
    );
    const newIssues = typeof issuesResp.total === 'number' ? issuesResp.total : parseSonarIssues(issuesResp).length;

    const hotspotsUrl = new URL('/api/hotspots/search', metadata.serverUrl);
    hotspotsUrl.searchParams.set('projectKey', config.targetProjectKey);
    hotspotsUrl.searchParams.set('branch', config.branchName);
    hotspotsUrl.searchParams.set('inNewCodePeriod', 'true');
    hotspotsUrl.searchParams.set('status', 'TO_REVIEW');
    hotspotsUrl.searchParams.set('ps', '10');
    const hotspotsResp = await fetchSonarJson<unknown>(
      fetchFn,
      hotspotsUrl.toString(),
      token,
      deadlineMs - Date.now(),
      env,
    );
    const parsedHotspots = parseSonarHotspots(hotspotsResp);

    return {
      projectKey: config.targetProjectKey,
      branchName: config.branchName,
      analysisId,
      revision: input.candidateCommitSha,
      qualityGateStatus: gateStatus,
      newIssues,
      newHotspots: parsedHotspots.total,
      issues: parseSonarIssues(issuesResp),
      hotspots: parsedHotspots.items,
      summary: `project=${config.targetProjectKey} branch=${config.branchName} analysis=${analysisId} revision=${input.candidateCommitSha} gate=${gateStatus} newIssues=${newIssues} newHotspots=${parsedHotspots.total}`,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function formatStructuredSonarFeedback(sonar: SonarCandidateEvidence): string {
  const lines = [
    `SonarQube Cloud EU quality gate failed (analysisId=${sonar.analysisId}, gate=${sonar.qualityGateStatus}, newIssues=${sonar.newIssues}, newHotspots=${sonar.newHotspots}).`,
    'Fix ONLY the test file without modifying src/, removing tests, or adding suppression comments (NOSONAR, @ts-ignore, eslint-disable).',
  ];
  for (const issue of sonar.issues) {
    lines.push(`- [ISSUE ${issue.severity}] ${issue.rule} at ${issue.component}${issue.line ? `:${issue.line}` : ''}: ${issue.message}`);
  }
  for (const hotspot of sonar.hotspots) {
    lines.push(`- [HOTSPOT ${hotspot.severity}] ${hotspot.rule} at ${hotspot.component}${hotspot.line ? `:${hotspot.line}` : ''}: ${hotspot.message}`);
  }
  return lines.join('\n');
}

async function evaluateHoldoutBucket(input: {
  worktreePath: string;
  filePath: string;
  records: readonly HoldoutMutantRecord[];
  strykerFn: typeof runStryker;
  strykerExec?: StrykerExec;
}): Promise<{ total: number; killed: number; rate: number | null }> {
  if (input.records.length === 0) {
    return { total: 0, killed: 0, rate: null };
  }
  const minLine = Math.min(...input.records.map(r => r.line));
  const maxLine = Math.max(...input.records.map(r => r.line));
  const res = await input.strykerFn({
    repoPath: input.worktreePath,
    mutate: input.filePath,
    lineRange: { start: minLine, end: maxLine },
    force: true,
    exec: input.strykerExec,
  });
  const mutants = res.report.files[input.filePath]?.mutants ?? [];
  const byId = new Map(mutants.map(m => [m.id, m]));
  let killed = 0;
  for (const rec of input.records) {
    const found = byId.get(rec.id);
    if (found && found.status === 'Killed') killed += 1;
  }
  return {
    total: input.records.length,
    killed,
    rate: Number((killed / input.records.length).toFixed(4)),
  };
}

async function loadExistingVerificationStore(
  evidencePath: string,
  runId: string,
  expectedSha256?: string,
): Promise<PersistedVerificationEvidence> {
  const existing = await readJsonIfExists<PersistedVerificationEvidence>(evidencePath);
  if (!existing) {
    return { version: 1, runId, updatedAt: new Date(0).toISOString(), shards: {} };
  }
  if (expectedSha256) {
    const raw = await readFile(evidencePath, 'utf8');
    const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
    if (actualSha !== expectedSha256) {
      throw new Error(`Verification evidence SHA-256 mismatch at ${evidencePath}`);
    }
  }
  return existing;
}

async function persistVerificationArtifact(
  evidencePath: string,
  runId: string,
  shardEvidence: ShardVerificationEvidence,
  nowIso: string,
  expectedSha256?: string,
): Promise<DiskArtifactRef> {
  const doc = await loadExistingVerificationStore(evidencePath, runId, expectedSha256);
  const shardMap = { ...(doc.shards[shardEvidence.shardId] ?? {}) };
  shardMap[shardEvidence.clusterKey] = shardEvidence;
  const updated: PersistedVerificationEvidence = {
    version: 1,
    runId,
    updatedAt: nowIso,
    shards: { ...doc.shards, [shardEvidence.shardId]: shardMap },
  };
  await writeAtomicJson(evidencePath, updated);
  const serialized = await readFile(evidencePath, 'utf8');
  return {
    path: resolve(evidencePath),
    sha256: createHash('sha256').update(serialized, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };
}

export async function verifyCandidate(input: VerifyCandidateInput): Promise<VerifyCandidateResult> {
  const env = input.env ?? process.env;
  const guardTokens = input.guardTokens ?? [];
  const runsRoot = input.runsRoot ?? 'runs';
  const timeoutMs = input.timeoutMs ?? DEFAULT_SONAR_TIMEOUT_MS;
  const executionBoundary = detectExecutionBoundary(input);
  const nowIso = (input.now ?? (() => new Date()))().toISOString();

  // 1. Verify candidate snapshot, test-only invariant, and feature branch
  if (FORBIDDEN_BRANCHES.has(input.worktree.branchName) || !input.worktree.branchName.trim()) {
    return makeFailure(
      'INVALID_CANDIDATE',
      `Candidate must reside on an isolated feature branch, got '${input.worktree.branchName}'`,
      false,
      'Candidate branch must be an isolated feature branch, never main/master.',
      guardTokens,
      env,
    );
  }
  if (!isAllowedTestPath(input.expectedTestPath)) {
    return makeFailure(
      'INVALID_CANDIDATE',
      `Test-only repair invariant violated: ${input.expectedTestPath} is not a test path`,
      false,
      `Only test files may be modified; ${input.expectedTestPath} is not allowed.`,
      guardTokens,
      env,
    );
  }
  const prepRes = await safeCall(
    () => prepareCandidateCommit(input.worktree, {
      expectedDiffHash: input.diffHash,
      expectedFiles: [input.expectedTestPath],
      commitMessage: `test(nightshift): kill ${input.cluster.mutants.length} surviving mutants in ${input.worktree.shardId}`,
    }),
    { label: 'm5-prepare-commit' },
  );
  if (!prepRes.ok) {
    return makeFailure('INVALID_CANDIDATE', prepRes.error, false, prepRes.error, guardTokens, env);
  }
  const prepared = prepRes.value;

  // 2. Clean HEAD Vitest + 2x repeated --sequence.shuffle --sequence.seed=42 flake rejection
  const vitestFn = input.runVitestFn ?? defaultVitestRunner;
  const vitestCheck = await runCleanHeadAndFlakeChecks({
    worktreePath: input.worktree.worktreePath,
    vitestFn,
    timeoutMs,
    env,
  });
  if (!vitestCheck.ok) {
    return makeFailure(vitestCheck.code, vitestCheck.reason, true, vitestCheck.feedback, guardTokens, env);
  }

  // 3. Scoped dirty closure Stryker (--mutate file:start-end --incremental --force) & test-to-mutant evidence
  const strykerFn = input.runStrykerFn ?? runStryker;
  const strykerCall = await safeCall(
    () => strykerFn({
      repoPath: input.worktree.worktreePath,
      mutate: input.cluster.filePath,
      lineRange: { start: input.cluster.startLine, end: input.cluster.endLine },
      force: true,
      exec: input.strykerExec,
    }),
    { label: 'm5-scoped-stryker' },
  );
  if (!strykerCall.ok) {
    return makeFailure('STRYKER_FAILED', strykerCall.error, true, `Scoped Stryker failed: ${strykerCall.error}`, guardTokens, env);
  }
  const scopedFile = strykerCall.value.report.files[input.cluster.filePath];
  if (!scopedFile) {
    return makeFailure('STRYKER_FAILED', `Scoped Stryker report missing ${input.cluster.filePath}`, true, 'Scoped Stryker report missing target file.', guardTokens, env);
  }

  const addedTestNames = await extractCandidateAddedTestNames(input.worktree.worktreePath, input.expectedTestPath, env);
  const byId = new Map(scopedFile.mutants.map(m => [m.id, m]));
  const rawReport = await readJsonIfExists<{ testFiles?: Record<string, unknown> }>(strykerCall.value.reportPath);
  const testFiles = rawReport?.testFiles;
  const testToMutant: TestToMutantEvidence[] = [];
  const survivors: string[] = [];

  for (const target of input.cluster.mutants) {
    const live = byId.get(target.id);
    if (!live || live.status !== 'Killed') {
      survivors.push(`${target.id} (${target.mutatorName} L${target.location.start.line})`);
      continue;
    }
    const liveRecord = live as Record<string, unknown>;
    testToMutant.push({
      mutantId: target.id,
      mutatorName: target.mutatorName,
      line: target.location.start.line,
      replacement: target.replacement,
      status: live.status,
      killedByTests: resolveKilledByTests(live, testFiles, addedTestNames),
      ...(typeof liveRecord.testsCompleted === 'number'
        ? { testsCompleted: liveRecord.testsCompleted }
        : {}),
    });
  }
  if (survivors.length > 0) {
    return makeFailure(
      'MUTANT_SURVIVED',
      `Targeted dev mutant(s) survived in M5 verification: ${survivors.join(', ')}`,
      true,
      `Kill surviving target mutant(s): ${survivors.join(', ')}`,
      guardTokens,
      env,
    );
  }
  const afterTouchedFileScore = computeAfterTouchedFileScore(input.cluster.filePath, scopedFile.mutants);

  // 4. Mandatory SonarScanner + EU Web API candidate-commit bound (fail closed, no external bypass)
  if (input.qualityMode !== 'sonar-eu' && !input.runSonarEuFn) {
    return makeFailure(
      'SONAR_UNAVAILABLE',
      `Mandatory SonarQube Cloud EU gate required; external/simulated quality mode '${String(input.qualityMode)}' is rejected`,
      false,
      'SonarQube Cloud EU verification is mandatory and cannot be bypassed.',
      guardTokens,
      env,
    );
  }
  if (!input.sonarConfig && !input.runSonarEuFn) {
    return makeFailure(
      'SONAR_UNAVAILABLE',
      'Missing SonarQube Cloud EU configuration',
      false,
      'Configure --quality sonar-eu, --sonar-project, --sonar-org, --sonar-branch, --sonar-ref, and SONAR_TOKEN.',
      guardTokens,
      env,
    );
  }

  const sonarInput: SonarVerificationInput = {
    worktreePath: input.worktree.worktreePath,
    diffHash: input.diffHash,
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: prepared.treeSha,
    baseSha: input.worktree.baseSha,
    branchName: input.worktree.branchName,
    files: [input.expectedTestPath],
    config: input.sonarConfig ?? {
      targetProjectKey: 'injected-sonar-eu',
      organization: 'injected',
      branchName: input.worktree.branchName,
      referenceBranch: 'main',
    },
    timeoutMs,
    env,
  };

  const sonarCall = await safeCall(
    () => (input.runSonarEuFn
      ? input.runSonarEuFn(sonarInput)
      : runSonarEuCandidateVerification(sonarInput, input.fetchFn ?? fetch)),
    { label: 'm5-sonar-eu' },
  );

  if (!sonarCall.ok) {
    const isTimeout = sonarCall.error.toLowerCase().includes('timed out') || sonarCall.error.toLowerCase().includes('timeout');
    return makeFailure(
      isTimeout ? 'SONAR_TIMEOUT' : 'SONAR_UNAVAILABLE',
      sonarCall.error,
      isTimeout,
      `SonarQube Cloud EU verification failed: ${sonarCall.error}`,
      guardTokens,
      env,
    );
  }

  const sonar = sonarCall.value;
  if (sonar.revision !== prepared.commitSha || !sonar.analysisId) {
    return makeFailure(
      'SONAR_QUALITY_FAILED',
      `Sonar analysis not bound to candidate commit ${prepared.commitSha}`,
      false,
      'Sonar analysis must match the exact candidate commit SHA and analysisId.',
      guardTokens,
      env,
      sonar,
    );
  }
  if (sonar.qualityGateStatus !== 'OK' || sonar.newIssues !== 0 || sonar.newHotspots !== 0) {
    return makeFailure(
      'SONAR_QUALITY_FAILED',
      `Sonar quality gate rejected candidate: gate=${sonar.qualityGateStatus}, newIssues=${sonar.newIssues}, newHotspots=${sonar.newHotspots}`,
      true,
      formatStructuredSonarFeedback(sonar),
      guardTokens,
      env,
      sonar,
    );
  }

  const postScanVerify = await safeCall(
    () => verifyPreparedCandidateCommit(input.worktree, {
      commitSha: prepared.commitSha,
      treeSha: prepared.treeSha,
      diffHash: input.diffHash,
      expectedFiles: [input.expectedTestPath],
    }),
    { label: 'm5-post-scan-commit-verify' },
  );
  if (!postScanVerify.ok) {
    return makeFailure('INVALID_CANDIDATE', postScanVerify.error, false, postScanVerify.error, guardTokens, env);
  }

  // 5. Repair is now frozen: evaluate sealed M3 validation, historical replay, and finalUnseen (only once!)
  const evidencePath = input.evidencePath ?? join(runsRoot, input.runId, 'verification-evidence.json');
  const existingDoc = await safeCall(
    () => loadExistingVerificationStore(evidencePath, input.runId, input.expectedEvidenceSha256),
    { label: 'm5-load-evidence' },
  );
  if (!existingDoc.ok) {
    return makeFailure('HOLDOUT_INTEGRITY_ERROR', existingDoc.error, false, existingDoc.error, guardTokens, env);
  }
  const priorShardEvidence = existingDoc.value.shards[input.worktree.shardId]?.[input.clusterKey];

  let blindHoldoutKillRate: number | null = null;
  let blindHoldoutTotal = 0;
  let blindHoldoutKilled = 0;
  let finalUnseenEvaluated = priorShardEvidence?.finalUnseenEvaluated ?? false;
  let finalUnseenKillRate: number | null = priorShardEvidence?.finalUnseenKillRate ?? null;
  let finalUnseenTotal = priorShardEvidence?.finalUnseenTotal ?? 0;
  let finalUnseenKilled = priorShardEvidence?.finalUnseenKilled ?? 0;

  if (input.enableHoldoutSplit) {
    const holdoutCall = await safeCall(
      () => readSealedHoldoutForEvaluator({
        caller: 'M5_EVALUATOR',
        runId: input.runId,
        runsRoot,
        ...(input.sealedHoldoutRef ? {
          expectedManifestSha256: input.sealedHoldoutRef.sha256,
          expectedManifestBytes: input.sealedHoldoutRef.bytes,
        } : {}),
      }),
      { label: 'm5-read-sealed-holdout' },
    );
    if (!holdoutCall.ok) {
      return makeFailure('HOLDOUT_INTEGRITY_ERROR', holdoutCall.error, false, holdoutCall.error, guardTokens, env);
    }
    const shardHoldout = holdoutCall.value.shards[input.worktree.shardId];
    if (shardHoldout) {
      const sealedRes = await evaluateHoldoutBucket({
        worktreePath: input.worktree.worktreePath,
        filePath: input.cluster.filePath,
        records: shardHoldout.sealedValidation,
        strykerFn,
        strykerExec: input.strykerExec,
      });
      blindHoldoutTotal = sealedRes.total;
      blindHoldoutKilled = sealedRes.killed;
      blindHoldoutKillRate = sealedRes.rate;

      if (!finalUnseenEvaluated && shardHoldout.finalUnseen.length > 0) {
        const finalRes = await evaluateHoldoutBucket({
          worktreePath: input.worktree.worktreePath,
          filePath: input.cluster.filePath,
          records: shardHoldout.finalUnseen,
          strykerFn,
          strykerExec: input.strykerExec,
        });
        finalUnseenTotal = finalRes.total;
        finalUnseenKilled = finalRes.killed;
        finalUnseenKillRate = finalRes.rate;
        finalUnseenEvaluated = true;
      } else if (!finalUnseenEvaluated) {
        finalUnseenEvaluated = true;
      }
    }
  }

  let historicalBugsCaught = 0;
  let historicalAssertionRegressions = 0;
  let testToCommit: TestToCommitEvidence[] = [];
  let historicalReplayRef: HistoricalReplayRef | undefined;

  if (input.enableHistoricalReplay) {
    const replayFn = input.historicalReplayFn ?? runHistoricalReplayForCandidate;
    const replayPath = input.historicalReplayPath ?? join(runsRoot, input.runId, 'historical-replay.json');
    const replayCall = await safeCall(async () => {
      const content = await readFile(resolve(input.worktree.worktreePath, input.expectedTestPath), 'utf8');
      return replayFn({
        runId: input.runId,
        repoPath: input.repoPath,
        shardId: input.worktree.shardId,
        diffHash: input.diffHash,
        candidateTests: [{ path: input.expectedTestPath, content }],
        evidencePath: replayPath,
        ...(input.historicalReplayRef ? {
          expectedEvidenceSha256: input.historicalReplayRef.sha256,
          expectedEvidenceBytes: input.historicalReplayRef.bytes,
        } : {}),
        worktreeRoot: join(input.repoPath, '.nightshift-worktrees'),
        ...(input.runReplayVitest ? { runVitest: input.runReplayVitest } : {}),
      });
    }, { label: 'm5-historical-replay' });

    if (replayCall.ok) {
      historicalReplayRef = replayCall.value.ref;
      historicalBugsCaught = replayCall.value.evidence.totals.uniqueBugCommits;
      historicalAssertionRegressions = replayCall.value.evidence.totals.assertionRegressions;
      testToCommit = replayCall.value.evidence.replays
        .filter(c => c.outcome === 'ASSERTION_REGRESSION')
        .map(c => ({
          commitSha: c.commitSha,
          commitSubject: c.subject,
          testNames: c.matchedRegressions.map(r => r.testFullName),
        }));
    }
  }

  const evidence: ShardVerificationEvidence = {
    shardId: input.worktree.shardId,
    clusterKey: input.clusterKey,
    diffHash: input.diffHash,
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: prepared.treeSha,
    baseSha: input.worktree.baseSha,
    branchName: input.worktree.branchName,
    expectedTestPath: input.expectedTestPath,
    executionBoundary,
    cleanHeadVitest: vitestCheck.cleanHead,
    flakeRuns: vitestCheck.flakeRuns,
    testToMutant,
    testToCommit,
    afterTouchedFileScore,
    blindHoldoutKillRate,
    blindHoldoutTotal,
    blindHoldoutKilled,
    finalUnseenEvaluated,
    finalUnseenKillRate,
    finalUnseenTotal,
    finalUnseenKilled,
    historicalBugsCaught,
    historicalAssertionRegressions,
    sonar,
    verifiedAt: nowIso,
  };

  const evidenceRef = await persistVerificationArtifact(
    evidencePath,
    input.runId,
    evidence,
    nowIso,
    input.expectedEvidenceSha256,
  );

  return {
    passed: true,
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: prepared.treeSha,
    evidence,
    evidenceRef,
    ...(historicalReplayRef ? { historicalReplayRef } : {}),
    executionBoundary,
  };
}
