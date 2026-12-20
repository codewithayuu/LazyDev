import { createHash } from 'node:crypto';
import { execResolvedFile } from '../utils/executable.js';
import {
  computeCandidateDiffHash,
  createShardWorktree,
  removeShardWorktree,
  type ShardWorktreeHandle,
} from '../git/worktree.js';
import { CheckpointError, CheckpointStore, type ShardCheckpoint } from '../state/checkpoint.js';
import { Logger } from '../state/logger.js';
import type { MutantCluster } from '../stryker/types.js';
import {
  runTirionWorker,
  type TirionProcessRunner,
  type TirionUsage,
  type TirionWorkerResult,
} from '../workers/tirionWorker.js';
import { buildSurgeonContext } from './surgeonContext.js';
import { parsePersistedClusters, type RankedCluster } from './triage.js';

export const MAX_SURGEON_ATTEMPTS = 2;

export type SurgeonErrorCode =
  | 'INVALID_HANDOFF'
  | 'STALE_CALLER_STATE'
  | 'ATTEMPT_LIMIT_REACHED'
  | 'RETRY_CONTEXT_REQUIRED'
  | 'STALE_SOURCE'
  | 'WORKER_FAILED';

export class SurgeonError extends Error {
  readonly code: SurgeonErrorCode;

  constructor(code: SurgeonErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SurgeonError';
    this.code = code;
  }
}

export interface SurgeonOptions {
  repoPath: string;
  shard: ShardCheckpoint;
  clusterKey?: string;
  focusedCluster?: MutantCluster;
  store?: CheckpointStore;
  logger?: Logger;
  retryFeedback?: string;
  priorSessionId?: string;
  baseBranch?: string;
  runWorker?: typeof runTirionWorker;
  createWorktree?: typeof createShardWorktree;
  buildContext?: typeof buildSurgeonContext;
  tirionBin?: string;
  tirionRunner?: TirionProcessRunner;
  env?: NodeJS.ProcessEnv;
  timeoutSec?: number;
}

export interface SurgeonCandidate {
  shardId: string;
  worktree: ShardWorktreeHandle;
  expectedTestPath: string;
  cluster: MutantCluster;
  clusterKey: string;
  attempt: 1 | 2;
  workerResult: TirionWorkerResult;
  verified: false;
}

export interface ClusterAttemptRecord {
  attempt: number;
  sessionId?: string;
  usage?: TirionUsage;
  outcomeStatus?: string;
  gateCode?: string;
  stopReason?: string;
  recordedAt?: string;
}

export interface VerifiedMutantDetail {
  id: string;
  mutatorName: string;
  line: number;
  original?: string;
  replacement: string;
}

export interface VerifiedClusterEvidence {
  killedMutants: VerifiedMutantDetail[];
  vitestSummary: string;
  qualityGatePassed: boolean;
  qualityGateSummary: string;
  diffHash: string;
  afterTouchedFileScore?: {
    filePath: string;
    total: number;
    killed: number;
    survived: number;
    timeout: number;
    noCoverage: number;
    compileError: number;
    ignored: number;
    mutationScore: number;
  };
  executionBoundary?: 'live' | 'simulated';
}

export interface ClusterProgressRecord {
  clusterKey: string;
  attempts: number;
  sessionId?: string;
  usage?: TirionUsage;
  lastFeedback?: string;
  outcomeStatus?: string;
  commitSha?: string;
  testPath: string;
  verified: boolean;
  verifiedEvidence?: VerifiedClusterEvidence;
  attemptRecords?: ClusterAttemptRecord[];
}

export interface PromotionIntentRecord {
  clusterKey: string;
  diffHash: string;
  baseSha: string;
  expectedTestPath: string;
  candidateCommitSha?: string;
  candidateTreeSha?: string;
  verifiedEvidence?: VerifiedClusterEvidence;
}

export type SurgeonPhase = 'generating' | 'generated' | 'PENDING_FIX' | 'promoting' | 'verified';

export interface PendingFixRecord {
  clusterKey: string;
  code: string;
  reason: string;
  feedback: string;
  attempt: number;
  recordedAt: string;
}

export interface ActiveWorktreeRecord {
  worktreePath: string;
  branchName: string;
  baseSha: string;
  slug: string;
}

export interface PersistedSurgeonState {
  phase?: SurgeonPhase;
  clusterKey?: string;
  attempt?: number;
  sessionId?: string;
  usage?: TirionUsage;
  outcomeStatus?: string;
  testPath?: string;
  verified?: boolean;
  activeWorktree?: ActiveWorktreeRecord;
  candidateDiffHash?: string;
  promotionIntent?: PromotionIntentRecord;
  pendingFix?: PendingFixRecord;
  clusters?: Record<string, ClusterProgressRecord>;
}

export function computeClusterKey(cluster: MutantCluster): string {
  const canonical = JSON.stringify({
    filePath: cluster.filePath,
    startLine: cluster.startLine,
    endLine: cluster.endLine,
    mutants: cluster.mutants.map(m => ({
      id: m.id,
      mutatorName: m.mutatorName,
      replacement: m.replacement,
      location: m.location,
    })),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export async function runSurgeon(options: SurgeonOptions): Promise<SurgeonCandidate> {
  const store = options.store ?? new CheckpointStore();
  const logger = options.logger ?? new Logger();
  const workerFn = options.runWorker ?? runTirionWorker;

  const liveCheckpoint = await store.load();
  const liveShard = liveCheckpoint?.shards[options.shard.id];
  if (!liveShard) {
    throw new SurgeonError('INVALID_HANDOFF', `Shard ${options.shard.id} not found in persisted checkpoint`);
  }
  if (liveShard.state !== options.shard.state ||
      liveShard.attempts !== options.shard.attempts ||
      (liveShard.revision ?? 0) !== (options.shard.revision ?? 0) ||
      liveShard.updatedAt !== options.shard.updatedAt) {
    throw new SurgeonError(
      'STALE_CALLER_STATE',
      `Caller shard state for ${options.shard.id} is stale compared to persisted checkpoint`,
    );
  }

  if (liveShard.state !== 'TRIAGED' && liveShard.state !== 'PATCHING') {
    throw new SurgeonError(
      'INVALID_HANDOFF',
      `Surgeon requires TRIAGED (or explicit retry on PATCHING) shard, received ${liveShard.state}`,
    );
  }

  const { testPath, candidates } = extractTargetsFromShard(liveShard);
  const existingClusters = readClusterProgressMap(liveShard);
  const selected = selectTargetCluster(candidates, existingClusters, options.clusterKey);
  const { clusterKey, cluster } = selected;
  const clusterProgress = existingClusters[clusterKey];
  const clusterAttempts = clusterProgress?.attempts ?? 0;

  const nextClusterAttemptNumber = clusterAttempts + 1;
  if (nextClusterAttemptNumber > MAX_SURGEON_ATTEMPTS) {
    throw new SurgeonError(
      'ATTEMPT_LIMIT_REACHED',
      `Cluster ${clusterKey} in ${liveShard.id} already reached max ${MAX_SURGEON_ATTEMPTS} attempts`,
    );
  }
  const attempt = nextClusterAttemptNumber as 1 | 2;

  if (attempt === 2 || (liveShard.state === 'PATCHING' && clusterAttempts > 0)) {
    if (!clusterProgress?.sessionId) {
      throw new SurgeonError(
        'RETRY_CONTEXT_REQUIRED',
        `Persisted session is missing for interrupted cluster ${clusterKey}; preserve for recovery`,
      );
    }
    if (!options.retryFeedback?.trim() || !options.priorSessionId?.trim()) {
      throw new SurgeonError(
        'RETRY_CONTEXT_REQUIRED',
        `Attempt ${attempt} on cluster ${clusterKey} requires explicit retryFeedback and matching priorSessionId`,
      );
    }
    if (clusterProgress.sessionId !== options.priorSessionId) {
      throw new SurgeonError(
        'RETRY_CONTEXT_REQUIRED',
        `Provided priorSessionId does not match persisted session for cluster ${clusterKey}`,
      );
    }
  } else if (liveShard.state === 'PATCHING' && options.clusterKey === undefined) {
    throw new SurgeonError(
      'RETRY_CONTEXT_REQUIRED',
      `PATCHING shard ${liveShard.id} requires explicit clusterKey or retry context; no implicit restart`,
    );
  }

  const createWorktreeFn = options.createWorktree ?? createShardWorktree;
  const buildContextFn = options.buildContext ?? buildSurgeonContext;

  const worktree = await createWorktreeFn(options.repoPath, liveShard.id, {
    baseBranch: options.baseBranch,
  });

  let context;
  try {
    const tracked = await isTrackedAtGitHead(worktree.worktreePath, testPath);
    if (!tracked) {
      throw new SurgeonError(
        'INVALID_HANDOFF',
        `Target test file ${testPath} is not tracked at HEAD inside worktree`,
      );
    }
    context = await buildContextFn({
      repoPath: worktree.worktreePath,
      sourcePath: liveShard.id,
      testPath,
      cluster: options.focusedCluster ?? cluster,
    });
  } catch (error) {
    await removeShardWorktree(options.repoPath, worktree.worktreePath, worktree.branchName).catch(() => undefined);
    throw error;
  }

  const priorAttemptRecords = (clusterProgress?.attemptRecords ?? []).filter(r => r.attempt !== attempt);
  const preInvokeAttemptRecords: ClusterAttemptRecord[] = [
    ...priorAttemptRecords,
    {
      attempt,
      ...(options.priorSessionId ? { sessionId: options.priorSessionId } : {}),
      recordedAt: new Date().toISOString(),
    },
  ];

  const preInvokeClusters: Record<string, ClusterProgressRecord> = {
    ...existingClusters,
    [clusterKey]: {
      clusterKey,
      attempts: attempt,
      ...(options.priorSessionId ? { sessionId: options.priorSessionId } : {}),
      ...(options.retryFeedback ? { lastFeedback: options.retryFeedback.slice(0, 500) } : {}),
      testPath,
      verified: false,
      attemptRecords: preInvokeAttemptRecords,
    },
  };

  const activeWorktree: ActiveWorktreeRecord = {
    worktreePath: worktree.worktreePath,
    branchName: worktree.branchName,
    baseSha: worktree.baseSha,
    slug: worktree.slug,
  };

  let reserved: ShardCheckpoint;
  try {
    const totalAttempts = sumClusterAttempts(preInvokeClusters);
    reserved = await store.transition(
      liveShard.id,
      'PATCHING',
      {
        attempts: totalAttempts,
        surgeonState: {
          phase: 'generating',
          clusterKey,
          attempt,
          testPath,
          ...(options.priorSessionId ? { sessionId: options.priorSessionId } : {}),
          verified: false,
          activeWorktree,
          clusters: preInvokeClusters,
        },
      },
      {
        revision: liveShard.revision ?? 0,
        state: liveShard.state,
        attempts: liveShard.attempts,
      },
    );
  } catch (error) {
    // Never remove a worktree on STALE_STATE conflict because another caller may own it.
    if (!(error instanceof CheckpointError && error.code === 'STALE_STATE')) {
      await removeShardWorktree(options.repoPath, worktree.worktreePath, worktree.branchName).catch(() => undefined);
    }
    throw error;
  }

  logger.info(`Invoking Surgeon worker attempt ${attempt}/${MAX_SURGEON_ATTEMPTS} (${clusterKey}).`, {
    shard: liveShard.id,
    component: 'Surgeon',
    event: 'surgeon-start',
  });

  const workerResult = await workerFn({
    worktree,
    context,
    attempt,
    sessionId: options.priorSessionId,
    feedback: options.retryFeedback,
    tirionBin: options.tirionBin,
    runner: options.tirionRunner,
    env: options.env,
    timeoutSec: options.timeoutSec,
  });

  const postInvokeAttemptRecords: ClusterAttemptRecord[] = [
    ...priorAttemptRecords,
    {
      attempt,
      sessionId: workerResult.sessionId,
      usage: workerResult.usage,
      outcomeStatus: workerResult.outcomeStatus,
      recordedAt: new Date().toISOString(),
    },
  ];

  const postInvokeClusters: Record<string, ClusterProgressRecord> = {
    ...preInvokeClusters,
    [clusterKey]: {
      clusterKey,
      attempts: attempt,
      sessionId: workerResult.sessionId,
      usage: workerResult.usage,
      ...(options.retryFeedback ? { lastFeedback: options.retryFeedback.slice(0, 500) } : {}),
      outcomeStatus: workerResult.outcomeStatus,
      testPath,
      verified: false,
      attemptRecords: postInvokeAttemptRecords,
    },
  };

  const candidateDiffHash = await computeCandidateDiffHash(worktree).catch(() => undefined);

  await store.transition(
    liveShard.id,
    'PATCHING',
    {
      surgeonState: {
        phase: 'generated',
        clusterKey,
        attempt,
        sessionId: workerResult.sessionId,
        usage: workerResult.usage,
        outcomeStatus: workerResult.outcomeStatus,
        testPath,
        verified: false,
        activeWorktree,
        ...(candidateDiffHash ? { candidateDiffHash } : {}),
        clusters: postInvokeClusters,
      },
    },
    {
      revision: reserved.revision,
      state: 'PATCHING',
      attempts: reserved.attempts,
    },
  );

  logger.info(
    `Surgeon attempt ${attempt} finished (${workerResult.sessionId}, usage=${workerResult.usage.status}, verified=false).`,
    {
      shard: liveShard.id,
      component: 'Surgeon',
      event: 'surgeon-complete',
    },
  );

  return {
    shardId: liveShard.id,
    worktree,
    expectedTestPath: testPath,
    cluster,
    clusterKey,
    attempt,
    workerResult,
    verified: false,
  };
}

function extractTargetsFromShard(shard: ShardCheckpoint): {
  testPath: string;
  candidates: Array<{ clusterKey: string; cluster: MutantCluster }>;
} {
  const handoff = shard.triageHandoff as { testPath?: unknown; rankedClusters?: unknown } | undefined;
  if (!handoff || typeof handoff.testPath !== 'string' || handoff.testPath.length === 0) {
    throw new SurgeonError('INVALID_HANDOFF', `Shard ${shard.id} missing persisted triageHandoff.testPath`);
  }
  if (!Array.isArray(handoff.rankedClusters) || handoff.rankedClusters.length === 0) {
    throw new SurgeonError('INVALID_HANDOFF', `Shard ${shard.id} missing persisted rankedClusters`);
  }

  const rawClusters = handoff.rankedClusters.map((item) => {
    const ranked = item as Partial<RankedCluster>;
    return ranked?.cluster ?? item;
  });
  const parsed = parsePersistedClusters(rawClusters, shard.id);
  if (parsed.length === 0) {
    throw new SurgeonError('INVALID_HANDOFF', `Shard ${shard.id} has no actionable cluster for Surgeon`);
  }
  return {
    testPath: handoff.testPath,
    candidates: parsed.map(cluster => ({ clusterKey: computeClusterKey(cluster), cluster })),
  };
}

function readClusterProgressMap(shard: ShardCheckpoint): Record<string, ClusterProgressRecord> {
  const state = (shard.surgeonState ?? {}) as PersistedSurgeonState;
  if (state.clusters && typeof state.clusters === 'object') {
    return { ...state.clusters };
  }
  // Backward-compatible lift for single-cluster checkpoints created before per-cluster map.
  if (typeof state.clusterKey === 'string' && typeof state.attempt === 'number' && typeof state.testPath === 'string') {
    return {
      [state.clusterKey]: {
        clusterKey: state.clusterKey,
        attempts: state.attempt,
        sessionId: state.sessionId,
        usage: state.usage,
        outcomeStatus: state.outcomeStatus,
        testPath: state.testPath,
        verified: false,
      },
    };
  }
  return {};
}

function selectTargetCluster(
  candidates: ReadonlyArray<{ clusterKey: string; cluster: MutantCluster }>,
  existing: Record<string, ClusterProgressRecord>,
  requestedKey?: string,
): { clusterKey: string; cluster: MutantCluster } {
  if (requestedKey !== undefined) {
    const found = candidates.find(item => item.clusterKey === requestedKey);
    if (!found) {
      throw new SurgeonError('INVALID_HANDOFF', `Unknown clusterKey: ${requestedKey}`);
    }
    return found;
  }
  const firstEligible = candidates.find(
    item => !existing[item.clusterKey]?.verified && (existing[item.clusterKey]?.attempts ?? 0) === 0,
  );
  return firstEligible ?? candidates[0]!;
}

function sumClusterAttempts(clusters: Record<string, ClusterProgressRecord>): number {
  return Object.values(clusters).reduce((sum, entry) => sum + entry.attempts, 0);
}

async function isTrackedAtGitHead(repoPath: string, relPath: string): Promise<boolean> {
  try {
    await runGit(repoPath, ['ls-files', '--error-unmatch', '--', relPath]);
    await runGit(repoPath, ['cat-file', '-e', `HEAD:${relPath}`]);
    return true;
  } catch {
    return false;
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execResolvedFile('git', args, { cwd });
  return stdout;
}
