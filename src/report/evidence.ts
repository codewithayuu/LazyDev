import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type {
  AfterTouchedFileScore,
  PersistedVerificationEvidence,
} from '../verification/verifyCandidate.js';
import {
  type ClusterAttemptRecord,
  type PersistedSurgeonState,
  type VerifiedMutantDetail,
} from '../crew/surgeon.js';
import type { EquivalentMutantRecord } from '../crew/triage.js';
import { INTEGRATION_BRANCH } from '../git/worktree.js';
import { collectShardSpend, type BudgetAccounting } from '../state/budget.js';
import { CheckpointStore, isTerminal, type ShardCheckpoint } from '../state/checkpoint.js';
import { computeFingerprintDigest, isValidBaselineFingerprint } from '../stryker/fingerprint.js';
import type { MutantCluster, StatusCounts } from '../stryker/types.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export type NightshiftCheckpoint = NonNullable<Awaited<ReturnType<CheckpointStore['load']>>>;

export interface LogEntry {
  timestamp: string;
  local?: string;
  level: string;
  shard?: string;
  component?: string;
  event?: string;
  message: string;
}

const DEFAULT_LOG_PATH = 'runs/night-shift.log';

export type MetricStatus = 'measured' | 'partial' | 'unknown';
export type ProjectedStatus = 'projected' | 'partial' | 'unknown';
export type OverallQualityGate = 'PASSED' | 'PARTIAL' | 'FAILED' | 'UNKNOWN';
export type ExecutionBoundary = 'simulated' | 'live' | 'mixed' | 'unknown';

export interface ScoreMetric {
  value: number | null;
  status: MetricStatus;
}

export interface ProjectedScoreMetric {
  value: number | null;
  status: ProjectedStatus;
  basis: string;
}

export interface CostSummary {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  totalUsdMicros: number;
  totalUsd: number | null;
  measuredAttempts: number;
  unknownAttempts: number;
  status: MetricStatus;
}

export interface VerifiedCommitRow {
  shardId: string;
  clusterKey: string;
  commitSha: string;
  testPath: string;
  killedMutants: VerifiedMutantDetail[];
  vitestPassed: boolean | null;
  vitestSummary: string;
  qualityGatePassed: boolean | null;
  qualityGateSummary: string;
  attempts: number;
  testDiff?: string;
}

export interface ModuleScoreSummary {
  module: string;
  shardsTotal: number;
  shardsVerified: number;
  shardsDeferred: number;
  mutantsKilledByNightshift: number;
  baselineValidMutants: number;
  baselineDetectedMutants: number;
  scorePercent: number | null;
}

export type HonestStopCategory =
  | 'DEFERRED_TO_HUMAN'
  | 'EQUIVALENT_SKIP'
  | 'NO_ACTIONABLE'
  | 'INCOMPLETE';

export interface HonestStopRow {
  shardId: string;
  category: HonestStopCategory;
  state: ShardCheckpoint['state'];
  reason: string;
  attempts: number;
  attemptDetails: ClusterAttemptRecord[];
  recommendedAction: string;
}

export interface RecoveryTimelineEvent {
  kind: 'interruption' | 'detection' | 'reconciliation' | 'resume' | 'skip';
  event: string;
  timestamp: string;
  shardId?: string;
  message: string;
}

export interface EquivalentMutantEvidence extends EquivalentMutantRecord {
  shardId: string;
  shardState: ShardCheckpoint['state'];
}

export interface MorningReportData {
  header: {
    generatedAt: string;
    shiftStartAt: string | null;
    shiftEndAt: string | null;
    durationMs: number | null;
    incompleteShift: boolean;
    repoPath: string;
    integrationBranch: string;
    overallQualityGate: OverallQualityGate;
    executionBoundary: ExecutionBoundary;
    executionBoundaryDetail: string;
  };
  kpis: {
    shardsTotal: number;
    shardsVerified: number;
    shardsSkippedTerminal: number;
    shardsNoActionable: number;
    shardsEquivalentSkipped: number;
    shardsDeferred: number;
    shardsIncomplete: number;
    baselineTotalMutants: number | null;
    baselineValidMutants: number | null;
    baselineDetectedMutants: number | null;
    baselineKilledMutants: number | null;
    baselineTimeoutMutants: number | null;
    baselineSurvivedMutants: number | null;
    baselineNoCoverageMutants: number | null;
    baselineCompileErrorMutants: number | null;
    baselineIgnoredMutants: number | null;
    mutantsKilledByNightshift: number;
    mutationScoreBefore: ScoreMetric;
    baselineKilledFraction: ScoreMetric;
    mutationScoreAfter: ScoreMetric;
    touchedFilesMeasuredAfter: ScoreMetric;
    projectedMutationScoreAfter: ProjectedScoreMetric;
    cost: CostSummary;
    tokenSavings: { status: 'not_measured'; reason: string };
  };
  verifiedCommits: VerifiedCommitRow[];
  moduleBreakdown: ModuleScoreSummary[];
  honestStops: HonestStopRow[];
  equivalentMutants: EquivalentMutantEvidence[];
  recovery: {
    interruptionTimestamp: string | null;
    detectionTimestamp: string | null;
    skippedTerminalShards: string[];
    reusedGeneratedShards: string[];
    events: RecoveryTimelineEvent[];
  };
}

export type ComparableStatusCounts = Pick<
  StatusCounts,
  'total' | 'killed' | 'timeout' | 'survived' | 'noCoverage' | 'compileError' | 'ignored'
>;

export interface BuildMorningReportOptions {
  checkpoint?: NightshiftCheckpoint | null;
  logEntries?: readonly LogEntry[];
  rawLogText?: string;
  repoPath?: string;
  integrationBranch?: string;
  simulationMode?: boolean;
  liveProvenance?: boolean;
  finalStatusCountsByShard?: Record<string, ComparableStatusCounts>;
  verificationEvidence?: PersistedVerificationEvidence | null;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

const RECOVERY_EVENT_KINDS: Record<string, RecoveryTimelineEvent['kind']> = {
  'supervisor-sigkill': 'interruption',
  'process-sigkill': 'interruption',
  'sigkill-observed': 'interruption',
  'shard-left-for-recovery': 'detection',
  'recovery-interrupted-patching': 'detection',
  'recovery-inventory': 'detection',
  'recovery-intent-reconciled': 'reconciliation',
  'recovery-intent-pending-base-unchanged': 'reconciliation',
  'recovery-ambiguous-divergence': 'reconciliation',
  'recovery-shard-verified': 'reconciliation',
  'recovery-shard-verified-from-clusters': 'reconciliation',
  'recovery-interrupted-deferred': 'reconciliation',
  'recovery-preserved-changed-worktree': 'reconciliation',
  'surgeon-reuse-generated': 'resume',
  'patching-resume': 'resume',
  'shard-skip-terminal': 'skip',
};

const SIMULATION_MARKER_RE = /(?:-sim\b|sim_sess_|simulated|fake\b|mock\b|test-pull-the-plug)/i;

export function parseStructuredLogText(
  rawText: string,
  env: NodeJS.ProcessEnv = process.env,
): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<LogEntry>;
      if (
        parsed &&
        typeof parsed.timestamp === 'string' &&
        typeof parsed.level === 'string' &&
        typeof parsed.message === 'string'
      ) {
        entries.push({
          ...parsed,
          message: redactSecrets(parsed.message, env),
        } as LogEntry);
      }
    } catch {
      // Ignore malformed/partial log lines from interrupted writes.
    }
  }
  return entries;
}

function collectShardAttempts(shard: ShardCheckpoint): ClusterAttemptRecord[] {
  const surgeonState = (shard.surgeonState ?? {}) as PersistedSurgeonState;
  const records: ClusterAttemptRecord[] = [];
  const seen = new Set<string>();

  if (surgeonState.clusters) {
    for (const [clusterKey, cluster] of Object.entries(surgeonState.clusters)) {
      if (Array.isArray(cluster.attemptRecords) && cluster.attemptRecords.length > 0) {
        for (const rec of cluster.attemptRecords) {
          const key = `${clusterKey}:${rec.attempt}`;
          if (seen.has(key)) continue;
          seen.add(key);
          records.push(rec);
        }
      } else if (cluster.attempts > 0 || cluster.usage || cluster.sessionId) {
        const key = `${clusterKey}:${cluster.attempts}`;
        if (!seen.has(key)) {
          seen.add(key);
          records.push({
            attempt: cluster.attempts || 1,
            ...(cluster.sessionId ? { sessionId: cluster.sessionId } : {}),
            ...(cluster.usage ? { usage: cluster.usage } : {}),
            ...(cluster.outcomeStatus ? { outcomeStatus: cluster.outcomeStatus } : {}),
            ...(cluster.lastFeedback ? { stopReason: cluster.lastFeedback } : {}),
          });
        }
      }
    }
  } else if (surgeonState.attempt || surgeonState.usage || surgeonState.sessionId) {
    records.push({
      attempt: surgeonState.attempt ?? 1,
      ...(surgeonState.sessionId ? { sessionId: surgeonState.sessionId } : {}),
      ...(surgeonState.usage ? { usage: surgeonState.usage } : {}),
      ...(surgeonState.outcomeStatus ? { outcomeStatus: surgeonState.outcomeStatus } : {}),
    });
  }

  return records;
}

function aggregateCost(shards: readonly ShardCheckpoint[]): CostSummary {
  const acc: BudgetAccounting = {
    spentUsdMicros: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    measuredAttempts: 0,
    unresolvedAttempts: 0,
    unresolvedDetails: [],
  };

  for (const shard of shards) {
    collectShardSpend(shard, acc);
  }

  const status: MetricStatus =
    acc.measuredAttempts === 0 && acc.unresolvedAttempts === 0
      ? 'unknown'
      : acc.unresolvedAttempts === 0
        ? 'measured'
        : acc.measuredAttempts > 0
          ? 'partial'
          : 'unknown';

  return {
    totalInputTokens: acc.totalInputTokens,
    totalOutputTokens: acc.totalOutputTokens,
    totalReasoningTokens: acc.totalReasoningTokens,
    totalUsdMicros: acc.spentUsdMicros,
    totalUsd: acc.measuredAttempts > 0 ? acc.spentUsdMicros / 1_000_000 : null,
    measuredAttempts: acc.measuredAttempts,
    unknownAttempts: acc.unresolvedAttempts,
    status,
  };
}

function recommendedActionForStop(category: HonestStopCategory, reason: string): string {
  if (category === 'EQUIVALENT_SKIP') {
    return 'Verify equivalence manually or exclude mutant if confirmed unreachable.';
  }
  if (category === 'NO_ACTIONABLE') {
    return 'No action required; baseline mutants are already covered or killed.';
  }
  if (category === 'INCOMPLETE') {
    return 'Re-run --shift to resume or complete unfinished shard work.';
  }
  if (reason.includes('QUALITY_UNAVAILABLE')) {
    return 'Verify SonarQube / external quality checker configuration and credentials, then retry.';
  }
  if (reason.includes('untracked or missing')) {
    return 'Commit or add the corresponding unit test file at Git HEAD before re-running.';
  }
  return 'Inspect failed Gatekeeper feedback and add targeted tests manually.';
}

function determineOverallQualityGate(
  shards: readonly ShardCheckpoint[],
  verifiedCommits: readonly VerifiedCommitRow[],
  incompleteShift: boolean,
): OverallQualityGate {
  if (shards.length === 0) return 'UNKNOWN';
  const hasDeferredQualityFailure = shards.some(
    s => s.state === 'DEFERRED_TO_HUMAN' && (s.lastError?.includes('QUALITY_FAILED') || s.lastError?.includes('QUALITY_UNAVAILABLE')),
  );
  if (hasDeferredQualityFailure) return verifiedCommits.length > 0 ? 'PARTIAL' : 'FAILED';
  if (verifiedCommits.length === 0) return 'UNKNOWN';

  const allHavePassedGate = verifiedCommits.every(c => c.qualityGatePassed === true);
  if (!allHavePassedGate) {
    return verifiedCommits.some(c => c.qualityGatePassed === true) ? 'PARTIAL' : 'UNKNOWN';
  }
  if (incompleteShift || shards.some(s => s.state === 'DEFERRED_TO_HUMAN')) {
    return 'PARTIAL';
  }
  return 'PASSED';
}

export function hasSimulationMarkers(
  checkpoint: NightshiftCheckpoint | null | undefined,
  rawLogText = '',
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const logEntries = parseStructuredLogText(rawLogText, env);
  if (logEntries.some(e => SIMULATION_MARKER_RE.test(e.message))) return true;
  if (!checkpoint) return false;
  const shards = Object.values(checkpoint.shards);
  for (const shard of shards) {
    for (const attempt of collectShardAttempts(shard)) {
      if (attempt.sessionId && SIMULATION_MARKER_RE.test(attempt.sessionId)) return true;
      if (attempt.usage?.status === 'unknown' && SIMULATION_MARKER_RE.test(attempt.usage.reason)) return true;
    }
    const surgeonState = (shard.surgeonState ?? {}) as PersistedSurgeonState;
    if (surgeonState.clusters) {
      for (const c of Object.values(surgeonState.clusters)) {
        const ev = c.verifiedEvidence;
        if (ev && (SIMULATION_MARKER_RE.test(ev.qualityGateSummary) || SIMULATION_MARKER_RE.test(ev.vitestSummary))) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasSimulationEvidence(
  options: BuildMorningReportOptions,
  logEntries: readonly LogEntry[],
  shards: readonly ShardCheckpoint[],
  verifiedCommits: readonly VerifiedCommitRow[],
): boolean {
  if (options.simulationMode === true) return true;
  if (logEntries.some(e => SIMULATION_MARKER_RE.test(e.message))) return true;
  if (verifiedCommits.some(c => SIMULATION_MARKER_RE.test(c.qualityGateSummary) || SIMULATION_MARKER_RE.test(c.vitestSummary))) {
    return true;
  }
  for (const shard of shards) {
    for (const attempt of collectShardAttempts(shard)) {
      if (attempt.sessionId && SIMULATION_MARKER_RE.test(attempt.sessionId)) return true;
      if (attempt.usage?.status === 'unknown' && SIMULATION_MARKER_RE.test(attempt.usage.reason)) return true;
    }
  }
  if (hasVerificationSimulationBoundary(options.verificationEvidence, shards)) {
    return true;
  }
  return false;
}

function hasVerificationSimulationBoundary(
  verificationEvidence: PersistedVerificationEvidence | null | undefined,
  shards: readonly ShardCheckpoint[],
): boolean {
  if (verificationEvidence?.shards) {
    for (const clusterMap of Object.values(verificationEvidence.shards)) {
      for (const entry of Object.values(clusterMap)) {
        if (entry?.executionBoundary === 'simulated') return true;
      }
    }
  }
  for (const shard of shards) {
    const clusters = ((shard.surgeonState ?? {}) as PersistedSurgeonState).clusters ?? {};
    for (const cluster of Object.values(clusters)) {
      if (cluster.verifiedEvidence?.executionBoundary === 'simulated') return true;
    }
  }
  return false;
}

function computeTouchedFilesMeasuredAfter(
  shards: readonly ShardCheckpoint[],
  verificationEvidence: PersistedVerificationEvidence | null | undefined,
  incompleteShift: boolean,
): ScoreMetric {
  const verifiedShards = shards.filter(s => s.state === 'VERIFIED');
  if (verifiedShards.length === 0) {
    return { value: null, status: 'unknown' };
  }

  const byFile = new Map<string, AfterTouchedFileScore>();
  let shardsWithAfter = 0;

  for (const shard of verifiedShards) {
    const scores = collectShardAfterScores(shard, verificationEvidence);
    if (scores.length === 0) continue;
    shardsWithAfter += 1;
    for (const score of scores) {
      byFile.set(score.filePath, score);
    }
  }

  if (shardsWithAfter === 0 || byFile.size === 0) {
    return { value: null, status: 'unknown' };
  }

  let detected = 0;
  let valid = 0;
  for (const score of byFile.values()) {
    detected += score.killed + score.timeout;
    valid += Math.max(0, score.total - score.ignored - score.compileError);
  }
  if (valid === 0) {
    return { value: null, status: 'unknown' };
  }
  const status: MetricStatus = shardsWithAfter === verifiedShards.length && !incompleteShift ? 'measured' : 'partial';
  return {
    value: Number(Math.min(100, (detected / valid) * 100).toFixed(2)),
    status,
  };
}

function collectShardAfterScores(
  shard: ShardCheckpoint,
  verificationEvidence: PersistedVerificationEvidence | null | undefined,
): AfterTouchedFileScore[] {
  const fromArtifact = verificationEvidence?.shards?.[shard.id];
  if (fromArtifact && Object.keys(fromArtifact).length > 0) {
    return Object.values(fromArtifact)
      .map(entry => entry.afterTouchedFileScore)
      .filter((s): s is AfterTouchedFileScore => Boolean(s && typeof s.total === 'number'));
  }
  const clusters = ((shard.surgeonState ?? {}) as PersistedSurgeonState).clusters ?? {};
  const scores: AfterTouchedFileScore[] = [];
  for (const cluster of Object.values(clusters)) {
    const s = cluster.verifiedEvidence?.afterTouchedFileScore;
    if (s && typeof s.total === 'number') {
      scores.push(s);
    }
  }
  return scores;
}

function determineExecutionBoundary(
  options: BuildMorningReportOptions,
  logEntries: readonly LogEntry[],
  shards: readonly ShardCheckpoint[],
  verifiedCommits: readonly VerifiedCommitRow[],
): { boundary: ExecutionBoundary; detail: string } {
  const simulated = hasSimulationEvidence(options, logEntries, shards, verifiedCommits);
  const liveProven = (options.liveProvenance === true || options.checkpoint?.liveProvenance === true) &&
    options.simulationMode !== true;

  if (simulated && liveProven) {
    return {
      boundary: 'mixed',
      detail: 'Mixed live and simulated provenance detected; simulation markers override live claims.',
    };
  }
  if (simulated) {
    return {
      boundary: 'simulated',
      detail: 'Simulated tool boundaries detected (fake/local harness; not live cloud results).',
    };
  }
  if (liveProven) {
    return {
      boundary: 'live',
      detail: 'Positive live provenance explicitly attested with no simulation markers.',
    };
  }
  return {
    boundary: 'unknown',
    detail: 'Execution boundary provenance not attested; defaulting to unknown.',
  };
}

function isValidStatusCounts(raw: unknown): raw is ComparableStatusCounts {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    typeof c.total === 'number' &&
    typeof c.killed === 'number' &&
    typeof c.survived === 'number' &&
    typeof c.noCoverage === 'number' &&
    typeof c.timeout === 'number' &&
    typeof c.compileError === 'number' &&
    typeof c.ignored === 'number'
  );
}

function mutantIdentityKey(
  shardId: string,
  mutatorName: string,
  line: number,
  replacement: string,
): string {
  return `${shardId}::${mutatorName}::${line}::${replacement}`;
}

function collectBaselineUndetectedIdentities(shards: readonly ShardCheckpoint[]): Set<string> {
  const identities = new Set<string>();
  for (const shard of shards) {
    if (!Array.isArray(shard.clusters)) continue;
    for (const rawCluster of shard.clusters as MutantCluster[]) {
      if (!rawCluster || !Array.isArray(rawCluster.mutants)) continue;
      for (const m of rawCluster.mutants) {
        if (!m || typeof m.mutatorName !== 'string' || typeof m.replacement !== 'string') continue;
        if (m.status !== 'Survived' && m.status !== 'NoCoverage') continue;
        const line = m.location?.start?.line;
        if (typeof line !== 'number') continue;
        identities.add(mutantIdentityKey(shard.id, m.mutatorName, line, m.replacement));
      }
    }
  }
  return identities;
}

function resolveValidatedFinalCounts(
  checkpoint: NightshiftCheckpoint | null,
): Record<string, ComparableStatusCounts> | undefined {
  const finalRescan = checkpoint?.finalRescan;
  if (!checkpoint || !finalRescan || typeof finalRescan.integrationHead !== 'string' || !finalRescan.integrationHead) {
    return undefined;
  }
  const shardEntries = Object.entries(checkpoint.shards);
  const rescanEntries = Object.entries(finalRescan.shards ?? {});
  if (shardEntries.length === 0 || shardEntries.length !== rescanEntries.length) {
    return undefined;
  }

  let hasVerifiedCommit = false;
  const result: Record<string, ComparableStatusCounts> = {};
  for (const [id, shard] of shardEntries) {
    const entry = finalRescan.shards[id];
    if (!entry || !isValidStatusCounts(entry.statusCounts)) return undefined;
    if (!isValidBaselineFingerprint(shard.baselineFingerprint)) return undefined;
    if (typeof entry.baselineFingerprintSha256 !== 'string') return undefined;
    if (entry.baselineFingerprintSha256 !== computeFingerprintDigest(shard.baselineFingerprint)) return undefined;
    if (entry.shardState !== shard.state) return undefined;
    if (entry.commitSha !== shard.commitSha) return undefined;
    if (entry.stableMutantCount !== shard.baselineFingerprint.identities.length) return undefined;
    if (shard.state === 'VERIFIED' && typeof shard.commitSha === 'string' && shard.commitSha.length > 0) {
      hasVerifiedCommit = true;
    }
    result[id] = entry.statusCounts;
  }

  return hasVerifiedCommit ? result : undefined;
}

function computeComparableFinalScore(
  shards: readonly ShardCheckpoint[],
  finalCountsByShard: Record<string, ComparableStatusCounts> | undefined,
  incompleteShift: boolean,
): ScoreMetric {
  if (!finalCountsByShard || shards.length === 0) {
    return { value: null, status: 'unknown' };
  }
  let valid = 0;
  let detected = 0;
  let coveredShards = 0;
  for (const shard of shards) {
    const counts = finalCountsByShard[shard.id];
    if (!isValidStatusCounts(counts)) continue;
    coveredShards += 1;
    const shardDetected = counts.killed + counts.timeout;
    const shardValid = shardDetected + counts.survived + counts.noCoverage;
    detected += shardDetected;
    valid += shardValid;
  }
  if (coveredShards === 0 || valid === 0) {
    return { value: null, status: 'unknown' };
  }
  const status: MetricStatus = coveredShards === shards.length && !incompleteShift ? 'measured' : 'partial';
  return {
    value: Number(Math.min(100, (detected / valid) * 100).toFixed(2)),
    status,
  };
}

export function buildMorningReportData(options: BuildMorningReportOptions): MorningReportData {
  const env = options.env ?? process.env;
  const generatedAt = (options.now ?? (() => new Date()))().toISOString();
  const checkpoint = options.checkpoint ?? null;
  const rawLogEntries = options.logEntries
    ? [...options.logEntries]
    : options.rawLogText
      ? parseStructuredLogText(options.rawLogText, env)
      : [];
  const checkpointCreatedMs = checkpoint?.createdAt ? Date.parse(checkpoint.createdAt) : Number.NaN;
  const logEntries = !Number.isNaN(checkpointCreatedMs)
    ? rawLogEntries.filter(entry => {
        const ms = Date.parse(entry.timestamp);
        return Number.isNaN(ms) || ms >= checkpointCreatedMs;
      })
    : rawLogEntries;

  const shards = checkpoint ? Object.values(checkpoint.shards) : [];
  const incompleteShards = shards.filter(s => !isTerminal(s.state));
  const incompleteShift = checkpoint === null || incompleteShards.length > 0;

  const timestamps: number[] = [];
  if (checkpoint?.createdAt) timestamps.push(Date.parse(checkpoint.createdAt));
  if (checkpoint?.updatedAt) timestamps.push(Date.parse(checkpoint.updatedAt));
  for (const entry of logEntries) {
    const ms = Date.parse(entry.timestamp);
    if (!Number.isNaN(ms)) timestamps.push(ms);
  }
  const validTs = timestamps.filter(t => !Number.isNaN(t));
  const shiftStartAt = validTs.length > 0 ? new Date(Math.min(...validTs)).toISOString() : null;
  const shiftEndAt = validTs.length > 0 ? new Date(Math.max(...validTs)).toISOString() : null;
  const durationMs =
    shiftStartAt && shiftEndAt ? Math.max(0, Date.parse(shiftEndAt) - Date.parse(shiftStartAt)) : null;

  // Deduplicated verified commits
  const verifiedCommits: VerifiedCommitRow[] = [];
  const seenCommits = new Set<string>();
  const killedIdentityKeys = new Set<string>();

  for (const shard of shards) {
    const surgeonState = (shard.surgeonState ?? {}) as PersistedSurgeonState;
    const clusters = surgeonState.clusters ?? {};
    const originalByMutantKey = new Map<string, string>();
    for (const rawCluster of shard.clusters ?? []) {
      const cluster = rawCluster as MutantCluster;
      for (const m of cluster.mutants ?? []) {
        if (m.original !== undefined) {
          originalByMutantKey.set(m.id, m.original);
          originalByMutantKey.set(
            mutantIdentityKey(shard.id, m.mutatorName, m.location.start.line, m.replacement),
            m.original,
          );
        }
      }
    }
    for (const [clusterKey, cluster] of Object.entries(clusters)) {
      if (!cluster.verified || !cluster.commitSha) continue;
      const dedupeKey = `${shard.id}::${clusterKey}::${cluster.commitSha}`;
      if (seenCommits.has(dedupeKey)) continue;
      seenCommits.add(dedupeKey);

      const ev = cluster.verifiedEvidence;
      const killedMutants = (ev?.killedMutants ?? []).map(m => {
        const original =
          m.original ??
          originalByMutantKey.get(m.id) ??
          originalByMutantKey.get(mutantIdentityKey(shard.id, m.mutatorName, m.line, m.replacement));
        return original !== undefined ? { ...m, original } : m;
      });
      for (const m of killedMutants) {
        killedIdentityKeys.add(mutantIdentityKey(shard.id, m.mutatorName, m.line, m.replacement));
      }

      verifiedCommits.push({
        shardId: shard.id,
        clusterKey,
        commitSha: cluster.commitSha,
        testPath: cluster.testPath,
        killedMutants,
        vitestPassed: ev ? true : null,
        vitestSummary: redactSecrets(ev?.vitestSummary ?? 'not recorded', env),
        qualityGatePassed: ev ? ev.qualityGatePassed : null,
        qualityGateSummary: redactSecrets(ev?.qualityGateSummary ?? 'not recorded', env),
        attempts: cluster.attempts,
      });
    }
  }

  // Honest stops (DEFERRED_TO_HUMAN, EQUIVALENT_SKIP, NO_ACTIONABLE, INCOMPLETE)
  const honestStops: HonestStopRow[] = [];
  const equivalentMutants: EquivalentMutantEvidence[] = [];
  for (const shard of shards) {
    const handoff = shard.triageHandoff as {
      reason?: string;
      equivalentMutants?: EquivalentMutantRecord[];
    } | undefined;
    if (Array.isArray(handoff?.equivalentMutants)) {
      for (const eq of handoff.equivalentMutants) {
        if (!eq || typeof eq.id !== 'string' || typeof eq.reason !== 'string') continue;
        equivalentMutants.push({
          ...eq,
          shardId: shard.id,
          shardState: shard.state,
          reason: redactSecrets(eq.reason, env),
        });
      }
    }

    if (shard.state === 'VERIFIED') continue;
    const category: HonestStopCategory =
      shard.state === 'DEFERRED_TO_HUMAN'
        ? 'DEFERRED_TO_HUMAN'
        : shard.state === 'EQUIVALENT_SKIP'
          ? 'EQUIVALENT_SKIP'
          : shard.state === 'NO_ACTIONABLE'
            ? 'NO_ACTIONABLE'
            : 'INCOMPLETE';

    const rawReason =
      shard.lastError ??
      handoff?.reason ??
      (category === 'INCOMPLETE' ? `Shard stopped in non-terminal state ${shard.state}` : `Shard ended in ${shard.state}`);
    const reason = redactSecrets(rawReason, env);

    honestStops.push({
      shardId: shard.id,
      category,
      state: shard.state,
      reason,
      attempts: shard.attempts,
      attemptDetails: collectShardAttempts(shard).map(a => ({
        ...a,
        ...(a.stopReason ? { stopReason: redactSecrets(a.stopReason, env) } : {}),
      })),
      recommendedAction: recommendedActionForStop(category, reason),
    });
  }

  // Baseline Stryker score semantics: valid = killed + timeout + survived + noCoverage; detected = killed + timeout
  let totalMutants = 0;
  let validMutants = 0;
  let detectedMutants = 0;
  let killedMutants = 0;
  let timeoutMutants = 0;
  let survivedMutants = 0;
  let noCoverageMutants = 0;
  let compileErrorMutants = 0;
  let ignoredMutants = 0;
  let shardsWithCounts = 0;

  for (const shard of shards) {
    if (!isValidStatusCounts(shard.statusCounts)) continue;
    const counts = shard.statusCounts;
    shardsWithCounts += 1;
    totalMutants += counts.total;
    killedMutants += counts.killed;
    timeoutMutants += counts.timeout;
    survivedMutants += counts.survived;
    noCoverageMutants += counts.noCoverage;
    compileErrorMutants += counts.compileError;
    ignoredMutants += counts.ignored;
    const shardDetected = counts.killed + counts.timeout;
    detectedMutants += shardDetected;
    validMutants += shardDetected + counts.survived + counts.noCoverage;
  }

  const countsStatus: MetricStatus =
    shards.length === 0 || shardsWithCounts === 0
      ? 'unknown'
      : shardsWithCounts === shards.length
        ? 'measured'
        : 'partial';

  const mutationScoreBefore: ScoreMetric = {
    value: shardsWithCounts > 0 && validMutants > 0
      ? Number(((detectedMutants / validMutants) * 100).toFixed(2))
      : null,
    status: shardsWithCounts > 0 && validMutants > 0 ? countsStatus : 'unknown',
  };

  const baselineKilledFraction: ScoreMetric = {
    value: shardsWithCounts > 0 && totalMutants > 0
      ? Number(((killedMutants / totalMutants) * 100).toFixed(2))
      : null,
    status: shardsWithCounts > 0 && totalMutants > 0 ? countsStatus : 'unknown',
  };

  const persistedFinalCounts = resolveValidatedFinalCounts(checkpoint);

  const mutationScoreAfter = computeComparableFinalScore(
    shards,
    options.finalStatusCountsByShard ?? persistedFinalCounts,
    incompleteShift,
  );
  const touchedFilesMeasuredAfter = computeTouchedFilesMeasuredAfter(
    shards,
    options.verificationEvidence,
    incompleteShift,
  );

  // Projected after score: only using verified kills matched against baseline Survived/NoCoverage identities, clamped <= 100
  const baselineUndetected = collectBaselineUndetectedIdentities(shards);
  let matchedNewKills = 0;
  for (const killKey of killedIdentityKeys) {
    if (baselineUndetected.has(killKey)) {
      matchedNewKills += 1;
    }
  }
  const projectedMutationScoreAfter: ProjectedScoreMetric =
    shardsWithCounts > 0 && validMutants > 0
      ? {
          value: Number(Math.min(100, ((detectedMutants + matchedNewKills) / validMutants) * 100).toFixed(2)),
          status: countsStatus === 'measured' && !incompleteShift ? 'projected' : 'partial',
          basis: `Projected from baseline detected (${detectedMutants}) + ${matchedNewKills} baseline-matched verified kills over ${validMutants} valid mutants (no final full-scope rescan).`,
        }
      : {
          value: null,
          status: 'unknown',
          basis: 'Baseline Stryker statusCounts unavailable; cannot project post-shift mutation score.',
        };

  // Recovery & skip timeline
  const recoveryEvents: RecoveryTimelineEvent[] = [];
  const skippedSet = new Set<string>();
  const reusedSet = new Set<string>();
  let interruptionTimestamp: string | null = null;
  let detectionTimestamp: string | null = null;
  let seenDetectionInCycle = false;

  for (const entry of logEntries) {
    const kind = entry.event ? RECOVERY_EVENT_KINDS[entry.event] : undefined;
    if (!kind || !entry.event) continue;

    if (kind === 'interruption') {
      interruptionTimestamp = entry.timestamp;
      detectionTimestamp = null;
      seenDetectionInCycle = false;
    }
    if (entry.event === 'recovery-inventory') {
      if (seenDetectionInCycle) {
        // New recovery cycle with no observed interruption since the previous detection.
        interruptionTimestamp = null;
      }
      detectionTimestamp = entry.timestamp;
      seenDetectionInCycle = true;
    }
    if (entry.event === 'shard-skip-terminal' && entry.shard) {
      skippedSet.add(entry.shard);
    }
    if (entry.event === 'surgeon-reuse-generated' && entry.shard) {
      reusedSet.add(entry.shard);
    }

    recoveryEvents.push({
      kind,
      event: entry.event,
      timestamp: entry.timestamp,
      ...(entry.shard ? { shardId: entry.shard } : {}),
      message: entry.message,
    });
  }

  const boundaryInfo = determineExecutionBoundary(options, logEntries, shards, verifiedCommits);

  return {
    header: {
      generatedAt,
      shiftStartAt,
      shiftEndAt,
      durationMs,
      incompleteShift,
      repoPath: checkpoint?.repoPath ?? options.repoPath ?? 'unknown',
      integrationBranch: options.integrationBranch ?? INTEGRATION_BRANCH,
      overallQualityGate: determineOverallQualityGate(shards, verifiedCommits, incompleteShift),
      executionBoundary: boundaryInfo.boundary,
      executionBoundaryDetail: boundaryInfo.detail,
    },
    kpis: {
      shardsTotal: shards.length,
      shardsVerified: shards.filter(s => s.state === 'VERIFIED').length,
      shardsSkippedTerminal: skippedSet.size,
      shardsNoActionable: shards.filter(s => s.state === 'NO_ACTIONABLE').length,
      shardsEquivalentSkipped: shards.filter(s => s.state === 'EQUIVALENT_SKIP').length,
      shardsDeferred: shards.filter(s => s.state === 'DEFERRED_TO_HUMAN').length,
      shardsIncomplete: incompleteShards.length,
      baselineTotalMutants: shardsWithCounts > 0 ? totalMutants : null,
      baselineValidMutants: shardsWithCounts > 0 ? validMutants : null,
      baselineDetectedMutants: shardsWithCounts > 0 ? detectedMutants : null,
      baselineKilledMutants: shardsWithCounts > 0 ? killedMutants : null,
      baselineTimeoutMutants: shardsWithCounts > 0 ? timeoutMutants : null,
      baselineSurvivedMutants: shardsWithCounts > 0 ? survivedMutants : null,
      baselineNoCoverageMutants: shardsWithCounts > 0 ? noCoverageMutants : null,
      baselineCompileErrorMutants: shardsWithCounts > 0 ? compileErrorMutants : null,
      baselineIgnoredMutants: shardsWithCounts > 0 ? ignoredMutants : null,
      mutantsKilledByNightshift: killedIdentityKeys.size,
      mutationScoreBefore,
      baselineKilledFraction,
      mutationScoreAfter,
      touchedFilesMeasuredAfter,
      projectedMutationScoreAfter,
      cost: aggregateCost(shards),
      tokenSavings: {
        status: 'not_measured',
        reason: 'No baseline token comparison recorded',
      },
    },
    verifiedCommits,
    moduleBreakdown: buildModuleBreakdown(shards, verifiedCommits),
    honestStops,
    equivalentMutants,
    recovery: {
      interruptionTimestamp,
      detectionTimestamp,
      skippedTerminalShards: [...skippedSet],
      reusedGeneratedShards: [...reusedSet],
      events: recoveryEvents,
    },
  };
}

export async function loadVerifiedVerificationEvidence(
  checkpoint: NightshiftCheckpoint | null | undefined,
): Promise<PersistedVerificationEvidence | null> {
  const ref = checkpoint?.verificationRef;
  if (!ref) return null;
  const raw = await readFile(ref.path, 'utf8');
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (actualSha !== ref.sha256) {
    throw new Error(`Verification evidence SHA-256 mismatch at ${ref.path}`);
  }
  if (ref.bytes !== undefined && Buffer.byteLength(raw, 'utf8') !== ref.bytes) {
    throw new Error(`Verification evidence byte size mismatch at ${ref.path}`);
  }
  return JSON.parse(raw) as PersistedVerificationEvidence;
}

export async function loadMorningReportData(options: {
  statePath?: string;
  logPath?: string;
  repoPath?: string;
  integrationBranch?: string;
  simulationMode?: boolean;
  liveProvenance?: boolean;
  finalStatusCountsByShard?: Record<string, ComparableStatusCounts>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
} = {}): Promise<MorningReportData> {
  const store = new CheckpointStore(options.statePath);
  const checkpoint = await store.load();
  let rawLogText = '';
  try {
    rawLogText = await readFile(options.logPath ?? DEFAULT_LOG_PATH, 'utf8');
  } catch {
    rawLogText = '';
  }
  const verificationEvidence = await loadVerifiedVerificationEvidence(checkpoint);

  const data = buildMorningReportData({
    checkpoint,
    rawLogText,
    verificationEvidence,
    ...(options.repoPath ? { repoPath: options.repoPath } : {}),
    ...(options.integrationBranch ? { integrationBranch: options.integrationBranch } : {}),
    ...(options.simulationMode !== undefined ? { simulationMode: options.simulationMode } : {}),
    ...(options.liveProvenance !== undefined ? { liveProvenance: options.liveProvenance } : {}),
    ...(options.finalStatusCountsByShard ? { finalStatusCountsByShard: options.finalStatusCountsByShard } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  await enrichVerifiedCommitDiffs(data.verifiedCommits, data.header.repoPath, options.env);
  return data;
}

const execFileAsync = promisify(execFile);

function extractModuleName(shardId: string): string {
  const normalized = shardId.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  if (parts.length === 2) return parts[0]!;
  return 'root';
}

function buildModuleBreakdown(
  shards: readonly ShardCheckpoint[],
  verifiedCommits: readonly VerifiedCommitRow[],
): ModuleScoreSummary[] {
  const killedByShard = new Map<string, number>();
  for (const commit of verifiedCommits) {
    killedByShard.set(
      commit.shardId,
      (killedByShard.get(commit.shardId) ?? 0) + commit.killedMutants.length,
    );
  }

  const byModule = new Map<
    string,
    {
      shardsTotal: number;
      shardsVerified: number;
      shardsDeferred: number;
      mutantsKilledByNightshift: number;
      baselineValidMutants: number;
      baselineDetectedMutants: number;
    }
  >();

  for (const shard of shards) {
    const mod = extractModuleName(shard.id);
    const entry = byModule.get(mod) ?? {
      shardsTotal: 0,
      shardsVerified: 0,
      shardsDeferred: 0,
      mutantsKilledByNightshift: 0,
      baselineValidMutants: 0,
      baselineDetectedMutants: 0,
    };
    entry.shardsTotal += 1;
    if (shard.state === 'VERIFIED') entry.shardsVerified += 1;
    if (shard.state === 'DEFERRED_TO_HUMAN') entry.shardsDeferred += 1;
    entry.mutantsKilledByNightshift += killedByShard.get(shard.id) ?? 0;
    if (shard.statusCounts) {
      const counts = shard.statusCounts as ComparableStatusCounts;
      const valid =
        (counts.killed ?? 0) +
        (counts.timeout ?? 0) +
        (counts.survived ?? 0) +
        (counts.noCoverage ?? 0);
      const detected = (counts.killed ?? 0) + (counts.timeout ?? 0);
      entry.baselineValidMutants += valid;
      entry.baselineDetectedMutants += detected;
    }
    byModule.set(mod, entry);
  }

  return [...byModule.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([module, stats]) => {
      let scorePercent: number | null = null;
      if (stats.baselineValidMutants > 0) {
        const pct = ((stats.baselineDetectedMutants + stats.mutantsKilledByNightshift) / stats.baselineValidMutants) * 100;
        scorePercent = Number(Math.min(100, pct).toFixed(2));
      } else if (stats.shardsTotal > 0) {
        scorePercent = Number(((stats.shardsVerified / stats.shardsTotal) * 100).toFixed(2));
      }
      return { module, ...stats, scorePercent };
    });
}

async function enrichVerifiedCommitDiffs(
  commits: VerifiedCommitRow[],
  repoPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (!repoPath || repoPath === 'unknown' || commits.length === 0) return;
  for (const commit of commits) {
    if (commit.testDiff !== undefined || !commit.commitSha || !commit.testPath) continue;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['show', '--no-color', '--unified=3', '--format=', commit.commitSha, '--', commit.testPath],
        { cwd: repoPath, encoding: 'utf8', timeout: 1500, maxBuffer: 64 * 1024 },
      );
      const trimmed = stdout.trim();
      if (trimmed.length > 0) {
        const lines = trimmed.split(/\r?\n/).slice(0, 40);
        commit.testDiff = redactSecrets(lines.join('\n'), env);
      }
    } catch {
      // Git commit may be synthetic in tests or unavailable offline; fallback diff is rendered in UI.
    }
  }
}
