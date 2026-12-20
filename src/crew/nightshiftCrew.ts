import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  jsonObjectSchema,
  mapStep,
  outputStep,
  tool,
  toolStep,
} from '@future-agi/omega-core';
import { execResolvedFile } from '../utils/executable.js';
import { safeCall } from '../utils/safeCall.js';
import {
  INTEGRATION_BRANCH,
  computeCandidateDiffHash,
  getBranchSha,
  promoteVerifiedPatch,
  readOwnershipRecord,
  removeShardWorktree,
  resolveGitRepoRoot,
  type ShardWorktreeHandle,
} from '../git/worktree.js';
import { collectLocalFileMetrics } from '../risk/localMetrics.js';
import { RiskMemoryClient } from '../risk/memory.js';
import {
  buildAndPersistRiskQueue,
  getRiskEntryForTarget,
  loadRiskQueue,
  type RiskQueueArtifactRef,
  type RiskQueueDocument,
} from '../risk/riskQueue.js';
import { fetchSonarTargetMetrics } from '../risk/sonarMetrics.js';
import { discoverSourceShards, validateMutateFile, validateRepoPath } from '../scan.js';
import { collectShardSpend, evaluateBudget } from '../state/budget.js';
import { CheckpointStore, type ShardCheckpoint } from '../state/checkpoint.js';
import { Logger } from '../state/logger.js';
import { runStryker } from '../stryker/runner.js';
import type { MutantCluster, StrykerExec } from '../stryker/types.js';
import {
  runGatekeeper,
  type GateTestRunner,
  type QualityChecker,
} from './gatekeeper.js';
import { runScoutPhase, type ScoutPhaseResult } from './scout.js';
import {
  MAX_SURGEON_ATTEMPTS,
  computeClusterKey,
  runSurgeon,
  type PersistedSurgeonState,
  type SurgeonCandidate,
  type VerifiedClusterEvidence,
} from './surgeon.js';
import {
  runContractGuard,
  type SpecQuestion,
} from '../discovery/contractGuard.js';
import {
  analyzeBarrelReachability,
  classifySurvivingMutants,
  persistClassifiedEvidence,
  type MutantClassification,
  type ReachabilityResult,
} from '../discovery/mutantClassifier.js';
import {
  assertNoHoldoutLeak,
  partitionAndPersistHoldout,
  readSealedHoldoutForEvaluator,
  sanitizeRepairText,
  verifySealedHoldoutIntegrity,
  type HoldoutSplitCounts,
} from '../challenger/holdoutSplit.js';
import {
  runHistoricalReplayForCandidate,
  type ReplayVitestRunner,
} from '../challenger/historicalReplay.js';
import type { SonarCloudEuCheckerConfig } from './sonarCloudQuality.js';
import {
  verifyCandidate,
  type AfterTouchedFileScore,
  type SonarCandidateEvidence,
  type SonarVerificationInput,
  type VerificationVitestRunner,
  type VerifyCandidateResult,
} from '../verification/verifyCandidate.js';
import { redactSecrets, type TirionProcessRunner, type runTirionWorker } from '../workers/tirionWorker.js';
import {
  classifyAndRankClusters,
  parsePersistedClusters,
  triageShard,
  type EquivalentMutantRecord,
  type RankedCluster,
} from './triage.js';

export interface SurgeonHandoff {
  shardId: string;
  testPath: string;
  rankedClusters: RankedCluster[];
  actionableCount: number;
  heuristicHints: string[];
}

export interface NightshiftCrewOptions {
  repoPath: string;
  mutate?: string;
  maxShards?: number;
  store?: CheckpointStore;
  logger?: Logger;
  runStrykerFn?: typeof runStryker;
  strykerExec?: StrykerExec;
  reportPath?: string;
  executeSurgeon?: boolean;
  executeGatekeeper?: boolean;
  runWorker?: typeof runTirionWorker;
  tirionBin?: string;
  tirionRunner?: TirionProcessRunner;
  workerEnv?: NodeJS.ProcessEnv;
  runTests?: GateTestRunner;
  gatekeeperStrykerExec?: StrykerExec;
  runQualityCheck?: QualityChecker;
  promoteFn?: typeof promoteVerifiedPatch;
  budgetUsdMicros?: number;
  onProgress?: (line: string) => void;
  runId?: string;
  runsRoot?: string;
  enableRiskQueue?: boolean;
  riskQueue?: RiskQueueDocument;
  riskQueueRef?: RiskQueueArtifactRef;
  riskQueuePath?: string;
  workerCount?: number;
  sonarProjectKey?: string;
  sonarHostUrl?: string;
  sonarToken?: string;
  memoryPath?: string;
  caughtCheatsPath?: string;
  enableDiscovery?: boolean;
  specQuestionsPath?: string;
  skippedPath?: string;
  classifiedEvidencePath?: string;
  contractGuardFn?: typeof runContractGuard;
  classifyMutantsFn?: typeof classifySurvivingMutants;
  enableHoldoutSplit?: boolean;
  holdoutSplitFn?: typeof partitionAndPersistHoldout;
  enableHistoricalReplay?: boolean;
  historicalReplayPath?: string;
  historicalReplayFn?: typeof runHistoricalReplayForCandidate;
  runReplayVitest?: ReplayVitestRunner;
  enableCandidateVerification?: boolean;
  verificationEvidencePath?: string;
  qualityMode?: 'sonar-eu' | 'external';
  sonarConfig?: SonarCloudEuCheckerConfig;
  runVerificationVitest?: VerificationVitestRunner;
  runSonarEuFn?: (input: SonarVerificationInput) => Promise<SonarCandidateEvidence>;
  verifyCandidateFn?: typeof verifyCandidate;
  fetchFn?: typeof fetch;
}

export interface PromotedShardRecord {
  shardId: string;
  commitShas: string[];
}

export interface NightshiftCrewResult {
  workflowId: string;
  workflowStatus: string;
  executedSteps: string[];
  scout: ScoutPhaseResult;
  handoffs: SurgeonHandoff[];
  candidates: SurgeonCandidate[];
  verified: PromotedShardRecord[];
  reusedTriaged: string[];
  noActionable: string[];
  equivalentSkipped: string[];
  deferred: Array<{ shardId: string; reason: string }>;
  budgetStopped: Array<{ shardId: string; reason: string }>;
  skippedTerminal: string[];
  leftForRecovery: string[];
  riskQueue?: RiskQueueDocument;
  riskQueueRef?: RiskQueueArtifactRef;
}

interface PersistedTriageHandoff {
  testPath: string;
  actionableCount: number;
  heuristicHints: string[];
  rankedClusters: RankedCluster[];
  equivalentMutants?: EquivalentMutantRecord[];
  classificationCounts?: Record<MutantClassification, number>;
}

interface DiscoveryTriageContext {
  specQuestions: SpecQuestion[];
  reachability: ReachabilityResult;
  classifiedEvidencePath?: string;
  classifyMutantsFn: typeof classifySurvivingMutants;
}

interface HoldoutTriageContext {
  runId: string;
  runsRoot: string;
  expectedManifestSha256?: string;
  partitionFn: typeof partitionAndPersistHoldout;
  guardTokensByShard: Map<string, string[]>;
}

export async function runNightshiftCrew(
  options: NightshiftCrewOptions,
): Promise<NightshiftCrewResult> {
  const store = options.store ?? new CheckpointStore();
  const logger = options.logger ?? new Logger();

  let scoutResult: ScoutPhaseResult | undefined;
  let handoffs: SurgeonHandoff[] = [];
  let candidates: SurgeonCandidate[] = [];
  const verified: PromotedShardRecord[] = [];
  let reusedTriaged: string[] = [];
  let resumedPatching: string[] = [];
  let noActionable: string[] = [];
  let equivalentSkipped: string[] = [];
  let deferred: Array<{ shardId: string; reason: string }> = [];
  const budgetStopped: Array<{ shardId: string; reason: string }> = [];
  const recordBudgetStop = (shardId: string, reason: string): void => {
    if (!budgetStopped.some(b => b.shardId === shardId)) {
      budgetStopped.push({ shardId, reason });
    }
  };
  const executedSteps: string[] = [];
  const enableSurgeon = Boolean(options.executeSurgeon || options.executeGatekeeper);
  const enableGatekeeper = Boolean(options.executeGatekeeper);
  const candidateByShard = new Map<string, SurgeonCandidate>();
  const handoffByShard = new Map<string, SurgeonHandoff>();
  const shardOrderIndex = new Map<string, number>();
  const emitProgress = (line: string): void => {
    options.onProgress?.(line);
  };

  let activeRiskQueue: RiskQueueDocument | undefined = options.riskQueue;
  let activeRiskQueueRef: RiskQueueArtifactRef | undefined = options.riskQueueRef;
  const holdoutGuardTokensByShard = new Map<string, string[]>();

  const scoutTool = tool({
    name: 'nightshift_scout',
    description: 'Discover source shards and run scan-only Stryker on PENDING shards.',
    inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
    async execute() {
      executedSteps.push('Scout');
      if (activeRiskQueue) {
        const resolvedRepo = await validateRepoPath(options.repoPath);
        if (activeRiskQueue.repoPath !== resolvedRepo) {
          throw new Error(`Risk queue repoPath mismatch: expected ${resolvedRepo}, got ${activeRiskQueue.repoPath}`);
        }
        const existingCheckpoint = await store.load();
        if (existingCheckpoint?.queueRef && activeRiskQueueRef && existingCheckpoint.queueRef.sha256 !== activeRiskQueueRef.sha256) {
          throw new Error(`Risk queue SHA-256 mismatch against checkpoint (${activeRiskQueueRef.sha256} !== ${existingCheckpoint.queueRef.sha256})`);
        }
      } else if (options.enableRiskQueue || options.riskQueuePath) {
        const resolvedQueue = await resolveOrBuildRiskQueue(options, store, logger);
        activeRiskQueue = resolvedQueue?.queue;
        activeRiskQueueRef = resolvedQueue?.ref;
      }
      const skippedSet = activeRiskQueue
        ? new Set(activeRiskQueue.skippedTargets.map(item => item.file))
        : undefined;
      scoutResult = await runScoutPhase({
        repoPath: options.repoPath,
        mutate: options.mutate,
        maxShards: options.maxShards,
        ...(activeRiskQueue ? { orderedTargets: activeRiskQueue.orderedTargets } : {}),
        ...(skippedSet ? { skippedTargets: skippedSet } : {}),
        store,
        logger,
        runStrykerFn: options.runStrykerFn,
        strykerExec: options.strykerExec,
        reportPath: options.reportPath,
      });
      if (activeRiskQueueRef) {
        await store.recordQueueRef(activeRiskQueueRef);
      }
      emitProgress(
        `[Scout] ${scoutResult.targets.length} shard(s) (${scoutResult.scanned.length} scanned, ${scoutResult.reusedScanned.length} reused, ${scoutResult.skippedTerminal.length} skipped)`,
      );
      return {
        repoPath: scoutResult.repoPath,
        targets: scoutResult.targets,
        scanned: scoutResult.scanned,
        reusedScanned: scoutResult.reusedScanned,
        alreadyTriaged: scoutResult.alreadyTriaged,
        skippedTerminal: scoutResult.skippedTerminal,
        leftForRecovery: scoutResult.leftForRecovery,
      };
    },
  });

  const triageTool = tool({
    name: 'nightshift_triage',
    description: 'Triage SCANNED shards, verify tracked test files at Git HEAD, and emit Surgeon handoffs.',
    inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
    async execute() {
      executedSteps.push('Triage');
      if (!scoutResult) {
        throw new Error('Scout step must complete before Triage');
      }
      const checkpoint = await store.load();
      if (!checkpoint) {
        throw new Error('Checkpoint missing after Scout step');
      }

      const discovery = options.enableDiscovery
        ? await prepareDiscoveryContext({
            repoPath: scoutResult.repoPath,
            targets: scoutResult.targets,
            shards: checkpoint.shards,
            options,
            logger,
          })
        : undefined;

      const holdoutContext = await prepareHoldoutContext({
        options,
        checkpoint,
        guardTokensByShard: holdoutGuardTokensByShard,
      });

      const triageOut = await executeTriageStep({
        repoPath: scoutResult.repoPath,
        targets: scoutResult.targets,
        shards: checkpoint.shards,
        store,
        logger,
        resumePatching: enableGatekeeper,
        riskQueue: activeRiskQueue,
        ...(discovery ? { discovery } : {}),
        ...(holdoutContext ? { holdoutContext } : {}),
      });
      handoffs = triageOut.handoffs;
      handoffByShard.clear();
      shardOrderIndex.clear();
      handoffs.forEach((h, idx) => {
        handoffByShard.set(h.shardId, h);
        shardOrderIndex.set(h.shardId, idx + 1);
      });
      emitProgress(
        `[Triage] ${handoffs.length} actionable, ${triageOut.noActionable.length} covered, ${triageOut.equivalentSkipped.length} equivalent`,
      );
      reusedTriaged = triageOut.reusedTriaged;
      resumedPatching = triageOut.resumedPatching;
      noActionable = triageOut.noActionable;
      equivalentSkipped = triageOut.equivalentSkipped;
      deferred = triageOut.deferred;

      return {
        handoffCount: handoffs.length,
        reusedTriaged,
        noActionable,
        deferredCount: deferred.length,
        shardTargets: handoffs.map(h => ({ shardId: h.shardId })),
      };
    },
  });

  const surgeonTool = tool({
    name: 'nightshift_surgeon',
    description: 'Invoke Surgeon worker inside isolated worktrees for TRIAGED shards.',
    inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
    async execute() {
      executedSteps.push('Surgeon');
      if (!scoutResult) {
        throw new Error('Scout step must complete before Surgeon');
      }
      const checkpoint = await store.load();
      if (!checkpoint) {
        throw new Error('Checkpoint missing before Surgeon step');
      }
      const nextCandidates: SurgeonCandidate[] = [];
      for (const handoff of handoffs) {
        const shard = checkpoint.shards[handoff.shardId];
        if (!shard || shard.state !== 'TRIAGED') continue;
        const budgetCheck = await checkBudgetOrStop(
          store,
          logger,
          handoff.shardId,
          options.budgetUsdMicros,
          getRiskEntryForTarget(activeRiskQueue, handoff.shardId)?.tokenBudget,
        );
        if (!budgetCheck.allowed) {
          recordBudgetStop(handoff.shardId, budgetCheck.reason);
          break;
        }
        const queueEntry = getRiskEntryForTarget(activeRiskQueue, handoff.shardId);
        const candidate = await runSurgeon({
          repoPath: scoutResult.repoPath,
          shard,
          store,
          logger,
          runWorker: options.runWorker,
          tirionBin: options.tirionBin,
          tirionRunner: options.tirionRunner,
          env: options.workerEnv,
          ...(queueEntry ? { timeoutSec: Math.max(1, Math.ceil(queueEntry.timeBudgetMs / 1000)) } : {}),
        });
        nextCandidates.push(candidate);
      }
      candidates = nextCandidates;
      return { candidateCount: candidates.length };
    },
  });

  const perShardSurgeonTool = tool({
    name: 'nightshift_shard_surgeon',
    description: 'Invoke Surgeon worker inside an isolated worktree for a single TRIAGED shard on the latest integration base.',
    inputSchema: jsonObjectSchema(
      { shardId: { type: 'string' } },
      { required: ['shardId'], additionalProperties: true },
    ),
    async execute(rawInput) {
      executedSteps.push('Surgeon');
      if (!scoutResult) {
        throw new Error('Scout step must complete before Surgeon');
      }
      const shardId = (rawInput as { shardId: string }).shardId;
      const handoff = handoffByShard.get(shardId);
      if (!handoff) {
        return { shardId, generated: false };
      }
      const checkpoint = await store.load();
      if (!checkpoint) {
        throw new Error('Checkpoint missing before Surgeon step');
      }
      const shard = checkpoint.shards[shardId];
      if (!shard || (shard.state !== 'TRIAGED' && shard.state !== 'PATCHING')) {
        return { shardId, generated: false };
      }

      const surgeonState = (shard.surgeonState ?? {}) as PersistedSurgeonState;
      if (shard.state === 'PATCHING' && surgeonState.promotionIntent) {
        return { shardId, generated: false };
      }

      const targetEntry = handoff.rankedClusters.find((item) => {
        const key = computeClusterKey(item.cluster);
        const prog = surgeonState.clusters?.[key];
        return !(prog?.verified && prog.commitSha);
      });
      if (!targetEntry) {
        return { shardId, generated: false };
      }
      const targetCluster = targetEntry.cluster;
      const targetKey = computeClusterKey(targetCluster);

      if (shard.state === 'PATCHING') {
        if (surgeonState.phase === 'generated' && surgeonState.clusterKey === targetKey) {
          const reused = await tryReuseGeneratedCandidate(
            scoutResult.repoPath,
            shard,
            handoff.testPath,
            targetKey,
            targetCluster,
            surgeonState,
          );
          if (reused) {
            candidateByShard.set(shardId, reused);
            logger.info(`Reusing intact generated candidate for ${targetKey} directly into Gatekeeper.`, {
              shard: shardId,
              component: 'Surgeon',
              event: 'surgeon-reuse-generated',
            });
            return { shardId, generated: false };
          }
        }

        const progress = surgeonState.clusters?.[targetKey];
        if (surgeonState.phase === 'PENDING_FIX' && surgeonState.pendingFix?.clusterKey === targetKey) {
          const spent = progress?.attempts ?? shard.attempts;
          if (!progress?.sessionId || spent >= MAX_SURGEON_ATTEMPTS) {
            const reason = !progress?.sessionId
              ? `PENDING_FIX on cluster ${targetKey} at attempt ${spent}/${MAX_SURGEON_ATTEMPTS} without recoverable sessionId`
              : `PENDING_FIX on cluster ${targetKey} reached max attempts (${spent}/${MAX_SURGEON_ATTEMPTS})`;
            await deferShard(store, logger, shardId, reason);
            deferred.push({ shardId, reason });
            return { shardId, generated: false };
          }
          const budgetCheck = await checkBudgetOrStop(
            store,
            logger,
            shardId,
            options.budgetUsdMicros,
            getRiskEntryForTarget(activeRiskQueue, shardId)?.tokenBudget,
          );
          if (!budgetCheck.allowed) {
            recordBudgetStop(shardId, budgetCheck.reason);
            return { shardId, generated: false };
          }
          const candidate = await runSurgeon({
            repoPath: scoutResult.repoPath,
            shard,
            clusterKey: targetKey,
            retryFeedback: surgeonState.pendingFix.feedback,
            priorSessionId: progress.sessionId,
            store,
            logger,
            runWorker: options.runWorker,
            tirionBin: options.tirionBin,
            tirionRunner: options.tirionRunner,
            env: options.workerEnv,
            timeoutSec: 120,
          });
          candidates.push(candidate);
          candidateByShard.set(shardId, candidate);
          return { shardId, generated: true };
        }
        if (surgeonState.phase === 'generating' || (progress && !progress.verified && progress.attempts > 0)) {
          const spent = progress?.attempts ?? shard.attempts;
          if (!progress?.sessionId || spent >= MAX_SURGEON_ATTEMPTS) {
            const reason = !progress?.sessionId
              ? `Interrupted generation on cluster ${targetKey} at attempt ${spent}/${MAX_SURGEON_ATTEMPTS} without recoverable sessionId`
              : `Interrupted generation on cluster ${targetKey} reached max attempts (${spent}/${MAX_SURGEON_ATTEMPTS})`;
            await deferShard(store, logger, shardId, reason);
            deferred.push({ shardId, reason });
            return { shardId, generated: false };
          }
          const budgetCheck = await checkBudgetOrStop(
            store,
            logger,
            shardId,
            options.budgetUsdMicros,
            getRiskEntryForTarget(activeRiskQueue, shardId)?.tokenBudget,
          );
          if (!budgetCheck.allowed) {
            recordBudgetStop(shardId, budgetCheck.reason);
            return { shardId, generated: false };
          }
          const resumeEntry = getRiskEntryForTarget(activeRiskQueue, shardId);
          const candidate = await runSurgeon({
            repoPath: scoutResult.repoPath,
            shard,
            clusterKey: targetKey,
            retryFeedback: 'Resuming after interrupted Surgeon generation; continue on a fresh worktree.',
            priorSessionId: progress.sessionId,
            store,
            logger,
            runWorker: options.runWorker,
            tirionBin: options.tirionBin,
            tirionRunner: options.tirionRunner,
            env: options.workerEnv,
            ...(resumeEntry ? { timeoutSec: Math.max(1, Math.ceil(resumeEntry.timeBudgetMs / 1000)) } : {}),
          });
          candidates.push(candidate);
          candidateByShard.set(shardId, candidate);
          return { shardId, generated: true };
        }
      }

      const queueEntry = getRiskEntryForTarget(activeRiskQueue, shardId);
      const budgetCheck = await checkBudgetOrStop(
        store,
        logger,
        shardId,
        options.budgetUsdMicros,
        queueEntry?.tokenBudget,
      );
      if (!budgetCheck.allowed) {
        recordBudgetStop(shardId, budgetCheck.reason);
        return { shardId, generated: false };
      }

      const shardIdx = shardOrderIndex.get(shardId) ?? 1;
      const totalShards = Math.max(handoffs.length, 1);
      emitProgress(`[${shardIdx}/${totalShards}] ${shardId} -> Surgeon`);

      const candidate = await runSurgeon({
        repoPath: scoutResult.repoPath,
        shard,
        clusterKey: targetKey,
        store,
        logger,
        runWorker: options.runWorker,
        tirionBin: options.tirionBin,
        tirionRunner: options.tirionRunner,
        env: options.workerEnv,
        ...(queueEntry ? { timeoutSec: Math.max(1, Math.ceil(queueEntry.timeBudgetMs / 1000)) } : {}),
      });
      candidates.push(candidate);
      candidateByShard.set(shardId, candidate);
      return { shardId, generated: true };
    },
  });

  const perShardGatekeeperTool = tool({
    name: 'nightshift_shard_gatekeeper',
    description: 'Verify and promote a single shard serially on the latest integration base.',
    inputSchema: jsonObjectSchema(
      { shardId: { type: 'string' } },
      { required: ['shardId'], additionalProperties: true },
    ),
    async execute(rawInput) {
      executedSteps.push('Gatekeeper');
      if (!scoutResult) {
        throw new Error('Scout step must complete before Gatekeeper');
      }
      const shardId = (rawInput as { shardId: string }).shardId;
      if (budgetStopped.some(b => b.shardId === shardId)) {
        return { shardId, verified: false, deferred: false };
      }
      const handoff = handoffByShard.get(shardId);
      if (!handoff) {
        return { shardId, verified: false, deferred: false };
      }
      const shardIdx = shardOrderIndex.get(shardId) ?? 1;
      const totalShards = Math.max(handoffs.length, 1);
      emitProgress(`[${shardIdx}/${totalShards}] ${shardId} -> Gatekeeper`);
      const outcome = await executeGatekeeperForShard({
        repoPath: scoutResult.repoPath,
        handoff,
        initialCandidate: candidateByShard.get(shardId),
        store,
        logger,
        options,
      });
      if (outcome.verifiedRecord) {
        verified.push(outcome.verifiedRecord);
        emitProgress(`[${shardIdx}/${totalShards}] ${shardId} -> VERIFIED (${outcome.verifiedRecord.commitShas.length} commit(s))`);
        return { shardId, verified: true, deferred: false };
      }
      if (outcome.deferredRecord) {
        deferred.push(outcome.deferredRecord);
        emitProgress(`[${shardIdx}/${totalShards}] ${shardId} -> DEFERRED (${outcome.deferredRecord.reason})`);
        return { shardId, verified: false, deferred: true };
      }
      if (outcome.budgetStoppedRecord) {
        recordBudgetStop(outcome.budgetStoppedRecord.shardId, outcome.budgetStoppedRecord.reason);
        return { shardId, verified: false, deferred: false };
      }
      return { shardId, verified: false, deferred: false };
    },
  });

  const shardSubworkflow = defineWorkflow({
    id: 'stryker-nightshift-shard-pipeline',
    name: 'Stryker Nightshift Per-Shard Surgeon and Gatekeeper',
    steps: [
      inputStep('input'),
      toolStep('Surgeon', perShardSurgeonTool, { inputFrom: 'nodes.input' }),
      toolStep('Gatekeeper', perShardGatekeeperTool, { inputFrom: 'nodes.input' }),
      outputStep('output'),
    ],
  });

  const steps = enableGatekeeper
    ? [
        inputStep('input'),
        toolStep('Scout', scoutTool),
        toolStep('Triage', triageTool),
        mapStep('ShardPipeline', shardSubworkflow, {
          maxConcurrency: 1,
          inputFrom: 'nodes.Triage.content.shardTargets',
        }),
        outputStep('output'),
      ]
    : enableSurgeon
      ? [
          inputStep('input'),
          toolStep('Scout', scoutTool),
          toolStep('Triage', triageTool),
          toolStep('Surgeon', surgeonTool),
          outputStep('output'),
        ]
      : [
          inputStep('input'),
          toolStep('Scout', scoutTool),
          toolStep('Triage', triageTool),
          outputStep('output'),
        ];

  const workflowId = enableGatekeeper
    ? 'stryker-nightshift-full-crew'
    : enableSurgeon
      ? 'stryker-nightshift-scout-triage-surgeon'
      : 'stryker-nightshift-scout-triage';

  const omegaWorkflow = defineWorkflow({
    id: workflowId,
    name: enableGatekeeper
      ? 'Stryker Nightshift Full Crew'
      : enableSurgeon
        ? 'Stryker Nightshift Scout, Triage, and Surgeon'
        : 'Stryker Nightshift Scout and Triage',
    steps,
  });

  const tools = new ToolRegistry().register(scoutTool).register(triageTool);
  if (enableGatekeeper) {
    tools.register(perShardSurgeonTool).register(perShardGatekeeperTool);
  } else if (enableSurgeon) {
    tools.register(surgeonTool);
  }

  const runtime = new OmegaRuntime({ tools });
  const runner = new AgentWorkflowRunner({ runtime, journal: false });
  const runOutput = await runner.run(omegaWorkflow.workflow, {
    input: {
      repoPath: options.repoPath,
      ...(options.mutate === undefined ? {} : { mutate: options.mutate }),
      ...(options.maxShards === undefined ? {} : { maxShards: options.maxShards }),
    },
  });

  if (runOutput.status !== 'succeeded' || !scoutResult) {
    const failedStep = runOutput.steps.find(s => s.status === 'failed');
    const detail = failedStep?.error ?? 'unknown';
    throw new Error(`Omega workflow failed with status ${runOutput.status}: ${String(detail)}`);
  }

  return {
    workflowId: omegaWorkflow.workflow.id,
    workflowStatus: runOutput.status,
    executedSteps,
    scout: scoutResult,
    handoffs,
    candidates,
    verified,
    reusedTriaged,
    noActionable,
    equivalentSkipped,
    deferred,
    budgetStopped,
    skippedTerminal: scoutResult.skippedTerminal,
    leftForRecovery: scoutResult.leftForRecovery.filter(id => !resumedPatching.includes(id)),
    ...(activeRiskQueue ? { riskQueue: activeRiskQueue } : {}),
    ...(activeRiskQueueRef ? { riskQueueRef: activeRiskQueueRef } : {}),
  };
}

async function executeGatekeeperForShard(input: {
  repoPath: string;
  handoff: SurgeonHandoff;
  initialCandidate: SurgeonCandidate | undefined;
  store: CheckpointStore;
  logger: Logger;
  options: NightshiftCrewOptions;
}): Promise<{
  verifiedRecord?: PromotedShardRecord;
  deferredRecord?: { shardId: string; reason: string };
  budgetStoppedRecord?: { shardId: string; reason: string };
}> {
  const promote = input.options.promoteFn ?? promoteVerifiedPatch;
  const { handoff } = input;
  const commitShas: string[] = [];

  for (let index = 0; index < handoff.rankedClusters.length; index += 1) {
    const cluster = handoff.rankedClusters[index]!.cluster;
    const clusterKey = computeClusterKey(cluster);
    const liveBefore = (await input.store.load())?.shards[handoff.shardId];
    if (!liveBefore || (liveBefore.state !== 'TRIAGED' && liveBefore.state !== 'PATCHING')) break;

    const surgeonState = (liveBefore.surgeonState ?? {}) as PersistedSurgeonState;
    const existingProgress = surgeonState.clusters?.[clusterKey];
    if (existingProgress?.verified && existingProgress.commitSha) {
      commitShas.push(existingProgress.commitSha);
      continue;
    }

    let candidate = input.initialCandidate?.clusterKey === clusterKey ? input.initialCandidate : undefined;
    if (!candidate || candidate.clusterKey !== clusterKey) {
      const budgetCheck = await checkBudgetOrStop(
        input.store,
        input.logger,
        handoff.shardId,
        input.options.budgetUsdMicros,
      );
      if (!budgetCheck.allowed) {
        return { budgetStoppedRecord: { shardId: handoff.shardId, reason: budgetCheck.reason } };
      }
      candidate = await runSurgeon({
        repoPath: input.repoPath,
        shard: liveBefore,
        clusterKey,
        store: input.store,
        logger: input.logger,
        runWorker: input.options.runWorker,
        tirionBin: input.options.tirionBin,
        tirionRunner: input.options.tirionRunner,
        env: input.options.workerEnv,
      });
    }

    const outcome = await verifyAndMaybeRetryCluster({
      repoPath: input.repoPath,
      candidate,
      store: input.store,
      logger: input.logger,
      options: input.options,
      promote,
    });

    if (!outcome.ok) {
      if (outcome.budgetStopped) {
        return { budgetStoppedRecord: { shardId: handoff.shardId, reason: outcome.reason } };
      }
      await deferShard(input.store, input.logger, handoff.shardId, outcome.reason);
      return { deferredRecord: { shardId: handoff.shardId, reason: outcome.reason } };
    }
    commitShas.push(outcome.commitSha);
  }

  const finalShard = (await input.store.load())?.shards[handoff.shardId];
  if (finalShard && finalShard.state === 'PATCHING') {
    const lastSha = commitShas.at(-1);
    await input.store.transition(
      handoff.shardId,
      'VERIFIED',
      { ...(lastSha === undefined ? {} : { commitSha: lastSha }) },
      { revision: finalShard.revision, state: 'PATCHING', attempts: finalShard.attempts },
    );
    input.logger.info(`Shard VERIFIED (${commitShas.length} cluster commit(s) promoted).`, {
      shard: handoff.shardId,
      component: 'Gatekeeper',
      event: 'shard-verified',
    });
    return { verifiedRecord: { shardId: handoff.shardId, commitShas } };
  }

  return {};
}

async function verifyAndMaybeRetryCluster(input: {
  repoPath: string;
  candidate: SurgeonCandidate;
  store: CheckpointStore;
  logger: Logger;
  options: NightshiftCrewOptions;
  promote: typeof promoteVerifiedPatch;
}): Promise<{ ok: true; commitSha: string } | { ok: false; budgetStopped?: boolean; reason: string }> {
  let active = input.candidate;

  while (true) {
    const gateResult = await runGatekeeper({
      worktree: active.worktree,
      expectedTestPath: active.expectedTestPath,
      cluster: active.cluster,
      runTests: input.options.runTests,
      strykerExec: input.options.gatekeeperStrykerExec ?? input.options.strykerExec,
      runStrykerFn: input.options.runStrykerFn,
      runQualityCheck: input.options.runQualityCheck,
      reportPath: input.options.reportPath,
      runId: input.options.runId,
      runsRoot: input.options.runsRoot,
      caughtCheatsPath: input.options.caughtCheatsPath,
      memoryPath: input.options.memoryPath,
      env: input.options.workerEnv,
    });

    if (gateResult.passed) {
      let m5Summary: string | undefined;
      let m5Result:
        | {
            candidateCommitSha: string;
            candidateTreeSha: string;
            afterTouchedFileScore: AfterTouchedFileScore;
            executionBoundary: 'live' | 'simulated';
          }
        | undefined;
      if (input.options.enableCandidateVerification) {
        const m5Outcome = await runM5VerificationForCandidate({
          repoPath: input.repoPath,
          candidate: active,
          diffHash: gateResult.diffHash,
          store: input.store,
          logger: input.logger,
          options: input.options,
        });
        if (!m5Outcome.ok) {
          await removeShardWorktree(input.repoPath, active.worktree.worktreePath, active.worktree.branchName);
          await recordPendingFixOnFailure({
            store: input.store,
            shardId: active.shardId,
            clusterKey: active.clusterKey,
            attempt: active.attempt,
            code: m5Outcome.code,
            reason: m5Outcome.reason,
            feedback: m5Outcome.feedback,
          });
          if (!m5Outcome.retryable || active.attempt >= MAX_SURGEON_ATTEMPTS) {
            return { ok: false, reason: `${m5Outcome.code}: ${m5Outcome.reason}` };
          }
          const retryShard = (await input.store.load())?.shards[active.shardId];
          if (!retryShard) {
            return { ok: false, reason: 'Checkpoint missing before M5 retry' };
          }
          const budgetCheck = await checkBudgetOrStop(
            input.store,
            input.logger,
            active.shardId,
            input.options.budgetUsdMicros,
          );
          if (!budgetCheck.allowed) {
            return { ok: false, budgetStopped: true, reason: budgetCheck.reason };
          }
          active = await runSurgeon({
            repoPath: input.repoPath,
            shard: retryShard,
            clusterKey: active.clusterKey,
            retryFeedback: m5Outcome.feedback,
            priorSessionId: active.workerResult.sessionId,
            store: input.store,
            logger: input.logger,
            runWorker: input.options.runWorker,
            tirionBin: input.options.tirionBin,
            tirionRunner: input.options.tirionRunner,
            env: input.options.workerEnv,
            timeoutSec: 120,
          });
          continue;
        }
        m5Summary = m5Outcome.summary;
        m5Result = {
          candidateCommitSha: m5Outcome.candidateCommitSha,
          candidateTreeSha: m5Outcome.candidateTreeSha,
          afterTouchedFileScore: m5Outcome.afterTouchedFileScore,
          executionBoundary: m5Outcome.executionBoundary,
        };
      } else {
        await maybeRunHistoricalReplayOnCandidate({
          repoPath: input.repoPath,
          candidate: active,
          diffHash: gateResult.diffHash,
          store: input.store,
          logger: input.logger,
          options: input.options,
        });
      }

      const beforePromote = (await input.store.load())?.shards[active.shardId];
      if (!beforePromote) {
        await removeShardWorktree(input.repoPath, active.worktree.worktreePath, active.worktree.branchName).catch(() => undefined);
        return { ok: false, reason: 'Checkpoint missing before promotion' };
      }

      const verifiedEvidence: VerifiedClusterEvidence = {
        killedMutants: active.cluster.mutants.map(m => ({
          id: m.id,
          mutatorName: m.mutatorName,
          line: m.location.start.line,
          replacement: m.replacement,
        })),
        vitestSummary: gateResult.evidence.vitest.summary ?? 'passed',
        qualityGatePassed: gateResult.evidence.qualityGate.passed,
        qualityGateSummary: m5Summary ?? gateResult.evidence.qualityGate.summary ?? 'passed',
        diffHash: gateResult.diffHash,
        ...(m5Result ? {
          afterTouchedFileScore: m5Result.afterTouchedFileScore,
          executionBoundary: m5Result.executionBoundary,
        } : {}),
      };

      const priorState = (beforePromote.surgeonState ?? {}) as PersistedSurgeonState;
      const recorded = await input.store.transition(
        active.shardId,
        'PATCHING',
        {
          surgeonState: {
            ...priorState,
            phase: 'promoting',
            promotionIntent: {
              clusterKey: active.clusterKey,
              diffHash: gateResult.diffHash,
              baseSha: active.worktree.baseSha,
              expectedTestPath: active.expectedTestPath,
              ...(m5Result ? {
                candidateCommitSha: m5Result.candidateCommitSha,
                candidateTreeSha: m5Result.candidateTreeSha,
              } : {}),
              verifiedEvidence,
            },
          },
        },
        { revision: beforePromote.revision, state: 'PATCHING', attempts: beforePromote.attempts },
      );

      const promoted = await input.promote(active.worktree, {
        ...gateResult.evidence,
        ...(m5Result ? {
          candidateCommitSha: m5Result.candidateCommitSha,
          candidateTreeSha: m5Result.candidateTreeSha,
        } : {}),
      });
      await removeShardWorktree(input.repoPath, active.worktree.worktreePath, active.worktree.branchName);

      const afterPromoteState = (recorded.surgeonState ?? {}) as PersistedSurgeonState;
      const updatedClusters = { ...(afterPromoteState.clusters ?? {}) };
      const prevEntry = updatedClusters[active.clusterKey];
      if (prevEntry) {
        updatedClusters[active.clusterKey] = {
          ...prevEntry,
          verified: true,
          commitSha: promoted.commitSha,
          verifiedEvidence,
        };
      }
      const {
        promotionIntent: _cleared,
        pendingFix: _clearedPendingFix,
        activeWorktree: _clearedWt,
        candidateDiffHash: _clearedHash,
        ...restState
      } = afterPromoteState;
      await input.store.transition(
        active.shardId,
        'PATCHING',
        {
          surgeonState: {
            ...restState,
            phase: 'verified',
            verified: true,
            clusters: updatedClusters,
          },
        },
        { revision: recorded.revision, state: 'PATCHING', attempts: recorded.attempts },
      );
      if (input.options.enableCandidateVerification) {
        input.logger.info(`[CHECKPOINT_SAVED] Verified candidate ${promoted.commitSha} for ${active.clusterKey}`, {
          shard: active.shardId,
          component: 'Verification',
          event: 'checkpoint-saved',
        });
      }
      return { ok: true, commitSha: promoted.commitSha };
    }

    await removeShardWorktree(input.repoPath, active.worktree.worktreePath, active.worktree.branchName);

    const safeReason = redactSecrets(gateResult.reason, input.options.workerEnv ?? process.env);
    const afterFailShard = (await input.store.load())?.shards[active.shardId];
    if (afterFailShard && afterFailShard.state === 'PATCHING') {
      const failState = (afterFailShard.surgeonState ?? {}) as PersistedSurgeonState;
      const failClusters = { ...(failState.clusters ?? {}) };
      const clusterEntry = failClusters[active.clusterKey];
      if (clusterEntry) {
        const priorAttempts = clusterEntry.attemptRecords ?? [];
        const updatedAttempts = priorAttempts.some(r => r.attempt === active.attempt)
          ? priorAttempts.map(r => (
              r.attempt === active.attempt
                ? { ...r, gateCode: gateResult.code, stopReason: safeReason }
                : r
            ))
          : [...priorAttempts, { attempt: active.attempt, gateCode: gateResult.code, stopReason: safeReason }];
        failClusters[active.clusterKey] = {
          ...clusterEntry,
          attemptRecords: updatedAttempts,
        };
        await input.store.transition(
          active.shardId,
          'PATCHING',
          { surgeonState: { ...failState, clusters: failClusters } },
          { revision: afterFailShard.revision, state: 'PATCHING', attempts: afterFailShard.attempts },
        );
      }
    }

    if (gateResult.code === 'QUALITY_UNAVAILABLE' || active.attempt >= MAX_SURGEON_ATTEMPTS) {
      return { ok: false, reason: `${gateResult.code}: ${safeReason}` };
    }

    const retryShard = (await input.store.load())?.shards[active.shardId];
    if (!retryShard) {
      return { ok: false, reason: 'Checkpoint missing before retry' };
    }

    const budgetCheck = await checkBudgetOrStop(
      input.store,
      input.logger,
      active.shardId,
      input.options.budgetUsdMicros,
    );
    if (!budgetCheck.allowed) {
      return { ok: false, budgetStopped: true, reason: budgetCheck.reason };
    }

    let focusedCluster: MutantCluster | undefined;
    let rawFeedback = gateResult.feedback;
    if (
      gateResult.code === 'PARTIAL_KILL' &&
      (gateResult.killedMutants?.length ?? 0) >= 1 &&
      gateResult.survivingMutants?.length === 1
    ) {
      const survivor = gateResult.survivingMutants[0]!;
      focusedCluster = {
        filePath: active.cluster.filePath,
        startLine: survivor.location.start.line,
        endLine: survivor.location.end.line,
        mutants: [survivor],
      };
      rawFeedback = [
        `Focused single-mutant follow-up: ${gateResult.killedMutants!.length} target mutant(s) killed, 1 survivor remains.`,
        `Target ONLY surviving mutant ${survivor.id} (${survivor.mutatorName} at L${survivor.location.start.line}:C${survivor.location.start.column}, replacement=${JSON.stringify(survivor.replacement)}) while preserving existing passing tests.`,
        gateResult.feedback,
      ].join('\n');
      input.logger.info(
        `Partial kill (${gateResult.killedMutants!.length} killed, 1 survivor ${survivor.id}); running focused single-mutant follow-up.`,
        {
          shard: active.shardId,
          component: 'Gatekeeper',
          event: 'partial-kill-followup',
        },
      );
    }

    const guardTokens = input.options.enableHoldoutSplit
      ? await loadShardGuardTokens(input.options, active.shardId)
      : [];
    const safeFeedback = sanitizeRepairText(
      redactSecrets(rawFeedback, input.options.workerEnv ?? process.env),
      guardTokens,
    );
    assertNoHoldoutLeak(safeFeedback, guardTokens, 'retry-feedback');
    active = await runSurgeon({
      repoPath: input.repoPath,
      shard: retryShard,
      clusterKey: active.clusterKey,
      ...(focusedCluster === undefined ? {} : { focusedCluster }),
      retryFeedback: safeFeedback,
      priorSessionId: active.workerResult.sessionId,
      store: input.store,
      logger: input.logger,
      runWorker: input.options.runWorker,
      tirionBin: input.options.tirionBin,
      tirionRunner: input.options.tirionRunner,
      env: input.options.workerEnv,
    });
  }
}

async function checkBudgetOrStop(
  store: CheckpointStore,
  logger: Logger,
  shardId: string,
  budgetUsdMicros: number | undefined,
  shardTokenBudget?: number,
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const checkpoint = await store.load();
  if (shardTokenBudget !== undefined && checkpoint?.shards[shardId]) {
    const acc = {
      spentUsdMicros: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalReasoningTokens: 0,
      measuredAttempts: 0,
      unresolvedAttempts: 0,
      unresolvedDetails: [],
    };
    collectShardSpend(checkpoint.shards[shardId], acc);
    const totalTokens = acc.totalInputTokens + acc.totalOutputTokens + acc.totalReasoningTokens;
    if (totalTokens >= shardTokenBudget) {
      const reason = `Shard ${shardId} token budget exceeded (${totalTokens} >= ${shardTokenBudget})`;
      logger.warn(reason, { shard: shardId, component: 'Budget', event: 'shard-token-budget-stopped' });
      return { allowed: false, reason };
    }
  }
  if (budgetUsdMicros === undefined) return { allowed: true };
  const decision = evaluateBudget(checkpoint, budgetUsdMicros);
  if (decision.allowed) return { allowed: true };
  logger.warn(decision.reason, {
    shard: shardId,
    component: 'Budget',
    event: 'budget-stopped',
  });
  return { allowed: false, reason: decision.reason };
}

async function resolveOrBuildRiskQueue(
  options: NightshiftCrewOptions,
  store: CheckpointStore,
  logger: Logger,
): Promise<{ queue: RiskQueueDocument; ref?: RiskQueueArtifactRef } | undefined> {
  const repoPath = await validateRepoPath(options.repoPath);
  const existingCheckpoint = await store.load();
  const resumePath = options.riskQueuePath ?? existingCheckpoint?.queueRef?.path;
  if (resumePath) {
    const loaded = await loadRiskQueue(resumePath, existingCheckpoint?.queueRef?.sha256);
    if (loaded) {
      if (loaded.repoPath !== repoPath) {
        throw new Error(`Risk queue repoPath mismatch at ${resumePath}: expected ${repoPath}, got ${loaded.repoPath}`);
      }
      logger.info(`Resumed risk queue from ${resumePath} (${loaded.orderedTargets.length} active target(s)).`, {
        component: 'RiskQueue',
        event: 'risk-queue-resumed',
      });
      let ref: RiskQueueArtifactRef | undefined = existingCheckpoint?.queueRef
        ? {
            path: existingCheckpoint.queueRef.path,
            sha256: existingCheckpoint.queueRef.sha256,
            bytes: existingCheckpoint.queueRef.bytes ?? 0,
          }
        : undefined;
      if (!ref) {
        const text = await readFile(resumePath, 'utf8');
        ref = {
          path: resumePath,
          sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
          bytes: Buffer.byteLength(text, 'utf8'),
        };
      }
      return { queue: loaded, ref };
    }
  }
  if (!options.enableRiskQueue) {
    return undefined;
  }

  // Discover all targets before ranking so maxShards is applied after risk scoring.
  const targets = options.mutate === undefined
    ? await discoverSourceShards(repoPath)
    : [await validateMutateFile(repoPath, options.mutate)];
  const runId = options.runId ?? `crew-${Date.now()}`;
  const [sonarRes, localByFile, memoryByFile] = await Promise.all([
    fetchSonarTargetMetrics({
      projectKey: options.sonarProjectKey,
      hostUrl: options.sonarHostUrl,
      token: options.sonarToken,
      targets,
    }),
    collectLocalFileMetrics({ repoPath, targets }),
    new RiskMemoryClient({ memoryPath: options.memoryPath, workspaceId: repoPath }).recallDeadEnds(targets),
  ]);

  const persisted = await buildAndPersistRiskQueue({
    runId,
    repoPath,
    targets,
    sonarByFile: sonarRes.byFile,
    localByFile,
    memoryByFile,
    sonarSource: sonarRes.source,
    workerCount: options.workerCount,
    runsRoot: options.runsRoot,
    queuePath: options.riskQueuePath,
  });
  logger.info(
    `Built risk queue at ${persisted.ref.path} (${persisted.queue.orderedTargets.length} active, ${persisted.queue.skippedTargets.length} skipped).`,
    { component: 'RiskQueue', event: 'risk-queue-built' },
  );
  return persisted;
}

async function deferShard(
  store: CheckpointStore,
  logger: Logger,
  shardId: string,
  reason: string,
): Promise<void> {
  const shard = (await store.load())?.shards[shardId];
  if (!shard || shard.state !== 'PATCHING') return;
  await store.transition(
    shardId,
    'DEFERRED_TO_HUMAN',
    { lastError: reason },
    { revision: shard.revision, state: 'PATCHING', attempts: shard.attempts },
  );
  logger.warn(`Deferred shard to human: ${reason}`, {
    shard: shardId,
    component: 'Gatekeeper',
    event: 'shard-deferred',
  });
}

async function tryReuseGeneratedCandidate(
  repoPath: string,
  shard: ShardCheckpoint,
  expectedTestPath: string,
  clusterKey: string,
  cluster: RankedCluster['cluster'],
  surgeonState: PersistedSurgeonState,
): Promise<SurgeonCandidate | undefined> {
  const wt = surgeonState.activeWorktree;
  const savedHash = surgeonState.candidateDiffHash;
  const progress = surgeonState.clusters?.[clusterKey];
  if (!wt || !savedHash || !progress?.sessionId) return undefined;

  try {
    const repoRoot = await resolveGitRepoRoot(repoPath);
    const branchHead = await getBranchSha(repoRoot, INTEGRATION_BRANCH);
    if (branchHead && branchHead !== wt.baseSha) {
      return undefined;
    }
    const owner = await readOwnershipRecord(wt.worktreePath);
    if (!owner || owner.repoRoot !== repoRoot || owner.branchName !== wt.branchName || owner.baseSha !== wt.baseSha) {
      return undefined;
    }
    const handle: ShardWorktreeHandle = {
      repoRoot,
      shardId: shard.id,
      slug: wt.slug,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseSha: wt.baseSha,
    };
    const currentHash = await computeCandidateDiffHash(handle);
    if (currentHash !== savedHash) {
      return undefined;
    }
    const attempt = (progress.attempts === 2 ? 2 : 1) as 1 | 2;
    return {
      shardId: shard.id,
      worktree: handle,
      expectedTestPath,
      cluster,
      clusterKey,
      attempt,
      workerResult: {
        attempt,
        sessionId: progress.sessionId,
        outcomeStatus: progress.outcomeStatus ?? 'completed',
        finalText: '',
        observedIdentity: {},
        usage: progress.usage ?? { status: 'unknown', reason: 'resumed' },
        verified: false,
        worktreePath: wt.worktreePath,
        args: [],
      },
      verified: false,
    };
  } catch {
    return undefined;
  }
}

async function prepareDiscoveryContext(input: {
  repoPath: string;
  targets: readonly string[];
  shards: Record<string, ShardCheckpoint>;
  options: NightshiftCrewOptions;
  logger: Logger;
}): Promise<DiscoveryTriageContext> {
  const scannedTargets = input.targets.filter(id => input.shards[id]?.state === 'SCANNED');
  const contractGuardFn = input.options.contractGuardFn ?? runContractGuard;
  const classifyMutantsFn = input.options.classifyMutantsFn ?? classifySurvivingMutants;

  const guardResult = await contractGuardFn({
    repoPath: input.repoPath,
    targets: scannedTargets,
    ...(input.options.specQuestionsPath ? { specQuestionsPath: input.options.specQuestionsPath } : {}),
    ...(input.options.skippedPath ? { skippedPath: input.options.skippedPath } : {}),
  });
  const reachability = scannedTargets.length > 0
    ? await analyzeBarrelReachability(input.repoPath)
    : { entryExists: false, graphComplete: false, reachableFiles: new Set<string>(), incompleteReasons: [] };

  if (scannedTargets.length > 0) {
    input.logger.info(
      `Discovery inspected ${guardResult.checkedFunctions} function(s): ${guardResult.specQuestions.length} spec question(s), ${guardResult.skipped.length} skipped, barrel graph ${reachability.graphComplete ? 'complete' : 'incomplete'}.`,
      { component: 'Discovery', event: 'discovery-complete' },
    );
  }

  return {
    specQuestions: guardResult.specQuestions,
    reachability,
    ...(input.options.classifiedEvidencePath ? { classifiedEvidencePath: input.options.classifiedEvidencePath } : {}),
    classifyMutantsFn,
  };
}

async function resolveShardWithDiscovery(input: {
  repoPath: string;
  shard: ShardCheckpoint;
  rejectedFingerprints: readonly string[];
  discovery: DiscoveryTriageContext;
  holdoutContext?: HoldoutTriageContext;
  store: CheckpointStore;
  logger: Logger;
}): Promise<{
  decision: Awaited<ReturnType<typeof triageShard>>;
  classificationCounts?: Record<MutantClassification, number>;
}> {
  const clusters = parsePersistedClusters(input.shard.clusters, input.shard.id);
  let sourceText: string | undefined;
  try {
    sourceText = await readFile(resolve(input.repoPath, input.shard.id), 'utf8');
  } catch {
    sourceText = undefined;
  }

  const classified = await input.discovery.classifyMutantsFn({
    repoPath: input.repoPath,
    shardId: input.shard.id,
    clusters,
    sourceText,
    rejectedFingerprints: input.rejectedFingerprints,
    specQuestions: input.discovery.specQuestions,
    reachability: input.discovery.reachability,
  });

  if (input.discovery.classifiedEvidencePath) {
    await persistClassifiedEvidence(input.discovery.classifiedEvidencePath, classified);
  }

  input.logger.info(
    `Classified ${classified.classified.length} surviving mutant(s): MISSING_TEST=${classified.counts.MISSING_TEST}, EQUIVALENT=${classified.counts.EQUIVALENT_CANDIDATE}, SPEC_QUESTION=${classified.counts.SPEC_QUESTION}, UNREACHABLE=${classified.counts.UNREACHABLE_CANDIDATE}, tombstoned=${classified.tombstonedCount}.`,
    { shard: input.shard.id, component: 'Discovery', event: 'mutant-classified' },
  );

  if (classified.missingTestClusters.length === 0) {
    if (classified.equivalentMutants.length > 0 &&
        classified.counts.SPEC_QUESTION === 0 &&
        classified.counts.UNREACHABLE_CANDIDATE === 0) {
      return {
        classificationCounts: classified.counts,
        decision: {
          decision: 'EQUIVALENT_SKIP',
          shardId: input.shard.id,
          reason: classified.equivalentMutants.map(e => `${e.id} (line ${e.line}): ${e.reason}`).join('; '),
          equivalentMutants: classified.equivalentMutants,
          clusters: [],
          actionableCount: 0,
        },
      };
    }
    return {
      classificationCounts: classified.counts,
      decision: {
        decision: 'NO_ACTIONABLE',
        shardId: input.shard.id,
        reason: `No MISSING_TEST mutants remain after discovery classification (SPEC_QUESTION=${classified.counts.SPEC_QUESTION}, UNREACHABLE=${classified.counts.UNREACHABLE_CANDIDATE}, EQUIVALENT=${classified.counts.EQUIVALENT_CANDIDATE}, tombstoned=${classified.tombstonedCount})`,
        clusters: [],
        actionableCount: 0,
      },
    };
  }

  const splitClusters = await applyHoldoutSplitIfEnabled({
    repoPath: input.repoPath,
    shardId: input.shard.id,
    missingTestClusters: classified.missingTestClusters,
    holdoutContext: input.holdoutContext,
    store: input.store,
    logger: input.logger,
  });

  const decision = await triageShard({
    repoPath: input.repoPath,
    shard: { id: input.shard.id, clusters: splitClusters },
    rejectedFingerprints: input.rejectedFingerprints,
  });
  return { decision, classificationCounts: classified.counts };
}

async function executeTriageStep(input: {
  repoPath: string;
  targets: readonly string[];
  shards: Record<string, ShardCheckpoint>;
  store: CheckpointStore;
  logger: Logger;
  resumePatching?: boolean;
  riskQueue?: RiskQueueDocument;
  discovery?: DiscoveryTriageContext;
  holdoutContext?: HoldoutTriageContext;
}): Promise<{
  handoffs: SurgeonHandoff[];
  reusedTriaged: string[];
  resumedPatching: string[];
  noActionable: string[];
  equivalentSkipped: string[];
  deferred: Array<{ shardId: string; reason: string }>;
}> {
  const handoffs: SurgeonHandoff[] = [];
  const reusedTriaged: string[] = [];
  const resumedPatching: string[] = [];
  const noActionable: string[] = [];
  const equivalentSkipped: string[] = [];
  const deferred: Array<{ shardId: string; reason: string }> = [];

  for (const id of input.targets) {
    const shard = input.shards[id];
    if (!shard) continue;

    if (shard.state === 'PATCHING' && input.resumePatching) {
      const surgeonState = (shard.surgeonState ?? {}) as PersistedSurgeonState;
      if (!surgeonState.promotionIntent) {
        const resumed = loadPersistedHandoff(shard);
        resumedPatching.push(id);
        handoffs.push(resumed);
        input.logger.info('Resuming persisted PATCHING shard for recovery/verification.', {
          shard: id,
          component: 'Triage',
          event: 'patching-resume',
        });
      }
      continue;
    }

    if (shard.state === 'TRIAGED') {
      const reused = loadPersistedHandoff(shard);
      reusedTriaged.push(id);
      handoffs.push(reused);
      input.logger.info('Reusing persisted TRIAGED handoff without repeating triage.', {
        shard: id,
        component: 'Triage',
        event: 'triage-reuse',
      });
      continue;
    }

    if (shard.state !== 'SCANNED') continue;

    const queueEntry = getRiskEntryForTarget(input.riskQueue, id);
    const rejectedFingerprints = queueEntry?.rejectedFingerprints ?? [];
    const resolved = input.discovery
      ? await resolveShardWithDiscovery({
          repoPath: input.repoPath,
          shard,
          rejectedFingerprints,
          discovery: input.discovery,
          holdoutContext: input.holdoutContext,
          store: input.store,
          logger: input.logger,
        })
      : {
          decision: await triageShard({
            repoPath: input.repoPath,
            shard: {
              id: shard.id,
              clusters: await applyHoldoutSplitIfEnabled({
                repoPath: input.repoPath,
                shardId: shard.id,
                missingTestClusters: parsePersistedClusters(shard.clusters, shard.id),
                holdoutContext: input.holdoutContext,
                store: input.store,
                logger: input.logger,
              }),
            },
            ...(rejectedFingerprints.length > 0 ? { rejectedFingerprints } : {}),
          }),
        };
    const decision = resolved.decision;
    if (decision.decision === 'NO_ACTIONABLE') {
      await input.store.transition(id, 'NO_ACTIONABLE', {
        triageHandoff: {
          decision: 'NO_ACTIONABLE',
          reason: decision.reason,
          ...(resolved.classificationCounts ? { classificationCounts: resolved.classificationCounts } : {}),
        },
      });
      noActionable.push(id);
      input.logger.info(decision.reason, {
        shard: id,
        component: 'Triage',
        event: 'triage-no-actionable',
      });
      continue;
    }

    if (decision.decision === 'EQUIVALENT_SKIP') {
      await input.store.transition(id, 'EQUIVALENT_SKIP', {
        triageHandoff: {
          decision: 'EQUIVALENT_SKIP',
          reason: decision.reason,
          equivalentMutants: decision.equivalentMutants,
        },
      });
      equivalentSkipped.push(id);
      input.logger.info(decision.reason, {
        shard: id,
        component: 'Triage',
        event: 'triage-equivalent-skip',
      });
      continue;
    }

    if (decision.decision === 'DEFERRED_TO_HUMAN') {
      await input.store.transition(id, 'DEFERRED_TO_HUMAN', {
        lastError: decision.reason,
        ...(decision.equivalentMutants?.length
          ? { triageHandoff: { equivalentMutants: decision.equivalentMutants } }
          : {}),
      });
      deferred.push({ shardId: id, reason: decision.reason });
      input.logger.warn(`Deferred shard to human: ${decision.reason}`, {
        shard: id,
        component: 'Triage',
        event: 'triage-deferred',
      });
      continue;
    }

    const trackedAtHead = await isTrackedAtGitHead(input.repoPath, decision.testPath);
    if (!trackedAtHead) {
      const reason = `Resolved test file ${decision.testPath} is untracked or missing at target Git HEAD`;
      await input.store.transition(id, 'DEFERRED_TO_HUMAN', { lastError: reason });
      deferred.push({ shardId: id, reason });
      input.logger.warn(`Deferred shard to human: ${reason}`, {
        shard: id,
        component: 'Triage',
        event: 'triage-deferred-untracked-test',
      });
      continue;
    }

    const handoff: PersistedTriageHandoff = {
      testPath: decision.testPath,
      actionableCount: decision.actionableCount,
      heuristicHints: decision.heuristicHints,
      rankedClusters: decision.clusters,
      ...(decision.equivalentMutants.length > 0 ? { equivalentMutants: decision.equivalentMutants } : {}),
      ...(resolved.classificationCounts ? { classificationCounts: resolved.classificationCounts } : {}),
    };

    await input.store.transition(id, 'TRIAGED', { triageHandoff: handoff });
    handoffs.push({ shardId: id, ...handoff });
    if (decision.equivalentMutants.length > 0) {
      input.logger.info(
        `Prefiltered ${decision.equivalentMutants.length} provably equivalent mutant(s): ${decision.equivalentMutants.map(e => `${e.id}@L${e.line}`).join(', ')}.`,
        {
          shard: id,
          component: 'Triage',
          event: 'triage-equivalent-prefilter',
        },
      );
    }
    input.logger.info(`Triaged shard -> ${decision.testPath} (${decision.actionableCount} actionable mutants).`, {
      shard: id,
      component: 'Triage',
      event: 'triage-complete',
    });
  }

  return { handoffs, reusedTriaged, resumedPatching, noActionable, equivalentSkipped, deferred };
}

function loadPersistedHandoff(shard: ShardCheckpoint): SurgeonHandoff {
  const raw = shard.triageHandoff as Partial<PersistedTriageHandoff> | undefined;
  if (raw && typeof raw.testPath === 'string' && Array.isArray(raw.rankedClusters)) {
    return {
      shardId: shard.id,
      testPath: raw.testPath,
      rankedClusters: raw.rankedClusters,
      actionableCount: typeof raw.actionableCount === 'number'
        ? raw.actionableCount
        : raw.rankedClusters.reduce((sum, item) => sum + item.cluster.mutants.length, 0),
      heuristicHints: Array.isArray(raw.heuristicHints) ? raw.heuristicHints : [],
    };
  }
  const clusters = parsePersistedClusters(shard.clusters, shard.id);
  const ranked = classifyAndRankClusters(clusters);
  throw new Error(
    `TRIAGED shard ${shard.id} is missing persisted testPath handoff (${ranked.length} clusters present)`,
  );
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

async function prepareHoldoutContext(input: {
  options: NightshiftCrewOptions;
  checkpoint: NonNullable<Awaited<ReturnType<CheckpointStore['load']>>>;
  guardTokensByShard: Map<string, string[]>;
}): Promise<HoldoutTriageContext | undefined> {
  if (!input.options.enableHoldoutSplit) return undefined;
  const runId = input.options.runId ?? 'default';
  const runsRoot = input.options.runsRoot ?? 'runs';
  if (input.checkpoint.sealedHoldoutRef) {
    await verifySealedHoldoutIntegrity({
      runId,
      runsRoot,
      expectedManifestSha256: input.checkpoint.sealedHoldoutRef.sha256,
      expectedManifestBytes: input.checkpoint.sealedHoldoutRef.bytes,
    });
  }
  return {
    runId,
    runsRoot,
    ...(input.checkpoint.sealedHoldoutRef
      ? { expectedManifestSha256: input.checkpoint.sealedHoldoutRef.sha256 }
      : {}),
    partitionFn: input.options.holdoutSplitFn ?? partitionAndPersistHoldout,
    guardTokensByShard: input.guardTokensByShard,
  };
}

async function applyHoldoutSplitIfEnabled(input: {
  repoPath: string;
  shardId: string;
  missingTestClusters: readonly MutantCluster[];
  holdoutContext?: HoldoutTriageContext;
  store: CheckpointStore;
  logger: Logger;
}): Promise<MutantCluster[]> {
  if (!input.holdoutContext) {
    return [...input.missingTestClusters];
  }
  if (input.missingTestClusters.length === 0) {
    return [];
  }
  const split = await input.holdoutContext.partitionFn({
    runId: input.holdoutContext.runId,
    runsRoot: input.holdoutContext.runsRoot,
    repoPath: input.repoPath,
    shardId: input.shardId,
    missingTestClusters: input.missingTestClusters,
    ...(input.holdoutContext.expectedManifestSha256
      ? { expectedManifestSha256: input.holdoutContext.expectedManifestSha256 }
      : {}),
  });
  input.holdoutContext.expectedManifestSha256 = split.manifestRef.sha256;
  input.holdoutContext.guardTokensByShard.set(input.shardId, split.guardTokens);
  await input.store.recordSealedHoldoutRef(split.manifestRef);

  const note = split.smallSetNote ? ` [${split.smallSetNote}]` : '';
  input.logger.info(
    `Holdout split: dev=${split.counts.dev}, sealed=${split.counts.sealedTotal} (finalUnseen=${split.counts.finalUnseen})${note}.`,
    { shard: input.shardId, component: 'Challenger', event: 'holdout-split' },
  );
  return split.devClusters;
}

async function loadShardGuardTokens(
  options: NightshiftCrewOptions,
  shardId: string,
): Promise<string[]> {
  const runId = options.runId ?? 'default';
  const runsRoot = options.runsRoot ?? 'runs';
  const res = await safeCall(
    () => readSealedHoldoutForEvaluator({ caller: 'M5_EVALUATOR', runId, runsRoot }),
    { label: 'load-holdout-guard-tokens' },
  );
  if (!res.ok) return ['sealed_holdout'];
  const entry = res.value.shards[shardId];
  const tokens = ['sealed_holdout', 'sealed_validation', 'final_unseen'];
  if (entry) {
    for (const m of [...entry.sealedValidation, ...entry.finalUnseen]) {
      tokens.push(m.id, m.fingerprint);
    }
  }
  return tokens;
}

async function maybeRunHistoricalReplayOnCandidate(input: {
  repoPath: string;
  candidate: SurgeonCandidate;
  diffHash: string;
  store: CheckpointStore;
  logger: Logger;
  options: NightshiftCrewOptions;
}): Promise<void> {
  if (!input.options.enableHistoricalReplay) return;
  const runId = input.options.runId ?? 'default';
  const runsRoot = input.options.runsRoot ?? 'runs';
  const evidencePath = input.options.historicalReplayPath ?? join(runsRoot, runId, 'historical-replay.json');
  const replayFn = input.options.historicalReplayFn ?? runHistoricalReplayForCandidate;

  const replayCall = await safeCall(async () => {
    const absTestPath = resolve(input.candidate.worktree.worktreePath, input.candidate.expectedTestPath);
    const content = await readFile(absTestPath, 'utf8');
    const cp = await input.store.load();
    return replayFn({
      runId,
      repoPath: input.repoPath,
      shardId: input.candidate.shardId,
      diffHash: input.diffHash,
      candidateTests: [{ path: input.candidate.expectedTestPath, content }],
      evidencePath,
      ...(cp?.historicalReplayRef
        ? {
            expectedEvidenceSha256: cp.historicalReplayRef.sha256,
            expectedEvidenceBytes: cp.historicalReplayRef.bytes,
          }
        : {}),
      worktreeRoot: join(input.repoPath, '.nightshift-worktrees'),
      ...(input.options.runReplayVitest ? { runVitest: input.options.runReplayVitest } : {}),
    });
  }, { label: 'candidate-historical-replay' });

  if (!replayCall.ok) {
    input.logger.warn(`Historical replay skipped: ${replayCall.error}`, {
      shard: input.candidate.shardId,
      component: 'Challenger',
      event: 'historical-replay-error',
    });
    return;
  }

  await input.store.recordHistoricalReplayRef(replayCall.value.ref);
  const { totals } = replayCall.value.evidence;
  input.logger.info(
    `Historical replay (${replayCall.value.reusedFromResume ? 'resumed' : 'fresh'}): ${totals.replayed}/${totals.mined} commit(s), ${totals.assertionRegressions} assertion regression(s) across ${totals.uniqueBugCommits} unique bug commit(s), ${totals.infraCompileFailures} infra/compile failure(s).`,
    { shard: input.candidate.shardId, component: 'Challenger', event: 'historical-replay' },
  );
}

async function runM5VerificationForCandidate(input: {
  repoPath: string;
  candidate: SurgeonCandidate;
  diffHash: string;
  store: CheckpointStore;
  logger: Logger;
  options: NightshiftCrewOptions;
}): Promise<
  | {
      ok: true;
      summary: string;
      candidateCommitSha: string;
      candidateTreeSha: string;
      afterTouchedFileScore: AfterTouchedFileScore;
      executionBoundary: 'live' | 'simulated';
    }
  | { ok: false; code: string; reason: string; feedback: string; retryable: boolean }
> {
  const runId = input.options.runId ?? 'default';
  const runsRoot = input.options.runsRoot ?? 'runs';
  const cp = await input.store.load();
  const guardTokens = input.options.enableHoldoutSplit
    ? await loadShardGuardTokens(input.options, input.candidate.shardId)
    : [];
  const verifyFn = input.options.verifyCandidateFn ?? verifyCandidate;
  const res: VerifyCandidateResult = await verifyFn({
    repoPath: input.repoPath,
    runId,
    runsRoot,
    ...(input.options.verificationEvidencePath ? { evidencePath: input.options.verificationEvidencePath } : {}),
    ...(cp?.verificationRef ? {
      expectedEvidenceSha256: cp.verificationRef.sha256,
      expectedEvidenceBytes: cp.verificationRef.bytes,
    } : {}),
    worktree: input.candidate.worktree,
    expectedTestPath: input.candidate.expectedTestPath,
    cluster: input.candidate.cluster,
    clusterKey: input.candidate.clusterKey,
    diffHash: input.diffHash,
    ...(input.options.qualityMode ? { qualityMode: input.options.qualityMode } : {}),
    ...(input.options.sonarConfig ? { sonarConfig: input.options.sonarConfig } : {}),
    ...(input.options.enableHoldoutSplit !== undefined ? { enableHoldoutSplit: input.options.enableHoldoutSplit } : {}),
    ...(cp?.sealedHoldoutRef ? { sealedHoldoutRef: cp.sealedHoldoutRef } : {}),
    ...(input.options.enableHistoricalReplay !== undefined ? { enableHistoricalReplay: input.options.enableHistoricalReplay } : {}),
    ...(input.options.historicalReplayPath ? { historicalReplayPath: input.options.historicalReplayPath } : {}),
    ...(cp?.historicalReplayRef ? { historicalReplayRef: cp.historicalReplayRef } : {}),
    guardTokens,
    ...(input.options.workerEnv ? { env: input.options.workerEnv } : {}),
    timeoutMs: 120_000,
    ...(input.options.runVerificationVitest ? { runVitestFn: input.options.runVerificationVitest } : {}),
    ...(input.options.gatekeeperStrykerExec ?? input.options.strykerExec
      ? { strykerExec: input.options.gatekeeperStrykerExec ?? input.options.strykerExec }
      : {}),
    ...(input.options.runStrykerFn ? { runStrykerFn: input.options.runStrykerFn } : {}),
    ...(input.options.runSonarEuFn ? { runSonarEuFn: input.options.runSonarEuFn } : {}),
    ...(input.options.fetchFn ? { fetchFn: input.options.fetchFn } : {}),
    ...(input.options.runReplayVitest ? { runReplayVitest: input.options.runReplayVitest } : {}),
    ...(input.options.historicalReplayFn ? { historicalReplayFn: input.options.historicalReplayFn } : {}),
  });

  if (!res.passed) {
    input.logger.warn(`M5 verification failed (${res.code}): ${res.reason}`, {
      shard: input.candidate.shardId,
      component: 'Verification',
      event: 'm5-verification-failed',
    });
    return {
      ok: false,
      code: res.code,
      reason: res.reason,
      feedback: res.structuredFeedback,
      retryable: res.retryable,
    };
  }

  await input.store.recordVerificationRef(res.evidenceRef);
  if (res.historicalReplayRef) {
    await input.store.recordHistoricalReplayRef(res.historicalReplayRef);
  }
  input.logger.info(
    `M5 verified (${res.executionBoundary}): analysis=${res.evidence.sonar.analysisId} afterScore=${res.evidence.afterTouchedFileScore.mutationScore}% blindHoldout=${String(res.evidence.blindHoldoutKillRate)} historicalBugs=${res.evidence.historicalBugsCaught}`,
    { shard: input.candidate.shardId, component: 'Verification', event: 'm5-verification-passed' },
  );
  return {
    ok: true,
    summary: res.evidence.sonar.summary,
    candidateCommitSha: res.candidateCommitSha,
    candidateTreeSha: res.candidateTreeSha,
    afterTouchedFileScore: res.evidence.afterTouchedFileScore,
    executionBoundary: res.executionBoundary,
  };
}

async function recordPendingFixOnFailure(input: {
  store: CheckpointStore;
  shardId: string;
  clusterKey: string;
  attempt: number;
  code: string;
  reason: string;
  feedback: string;
}): Promise<void> {
  const shard = (await input.store.load())?.shards[input.shardId];
  if (!shard || shard.state !== 'PATCHING') return;
  const state = (shard.surgeonState ?? {}) as PersistedSurgeonState;
  const clusters = { ...(state.clusters ?? {}) };
  const entry = clusters[input.clusterKey];
  if (entry) {
    const prior = entry.attemptRecords ?? [];
    const updated = prior.some(r => r.attempt === input.attempt)
      ? prior.map(r => (r.attempt === input.attempt ? { ...r, gateCode: input.code, stopReason: input.reason } : r))
      : [...prior, { attempt: input.attempt, gateCode: input.code, stopReason: input.reason }];
    clusters[input.clusterKey] = { ...entry, attemptRecords: updated };
  }
  await input.store.transition(
    input.shardId,
    'PATCHING',
    {
      surgeonState: {
        ...state,
        phase: 'PENDING_FIX',
        pendingFix: {
          clusterKey: input.clusterKey,
          code: input.code,
          reason: input.reason,
          feedback: input.feedback,
          attempt: input.attempt,
          recordedAt: new Date().toISOString(),
        },
        clusters,
      },
    },
    { revision: shard.revision, state: 'PATCHING', attempts: shard.attempts },
  );
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execResolvedFile('git', args, { cwd });
  return stdout;
}
