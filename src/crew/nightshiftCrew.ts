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
import { evaluateBudget } from '../state/budget.js';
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
}

interface PersistedTriageHandoff {
  testPath: string;
  actionableCount: number;
  heuristicHints: string[];
  rankedClusters: RankedCluster[];
  equivalentMutants?: EquivalentMutantRecord[];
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

  const scoutTool = tool({
    name: 'nightshift_scout',
    description: 'Discover source shards and run scan-only Stryker on PENDING shards.',
    inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
    async execute() {
      executedSteps.push('Scout');
      scoutResult = await runScoutPhase({
        repoPath: options.repoPath,
        mutate: options.mutate,
        maxShards: options.maxShards,
        store,
        logger,
        runStrykerFn: options.runStrykerFn,
        strykerExec: options.strykerExec,
        reportPath: options.reportPath,
      });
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

      const triageOut = await executeTriageStep({
        repoPath: scoutResult.repoPath,
        targets: scoutResult.targets,
        shards: checkpoint.shards,
        store,
        logger,
        resumePatching: enableGatekeeper,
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
        const budgetCheck = await checkBudgetOrStop(store, logger, handoff.shardId, options.budgetUsdMicros);
        if (!budgetCheck.allowed) {
          recordBudgetStop(handoff.shardId, budgetCheck.reason);
          break;
        }
        const candidate = await runSurgeon({
          repoPath: scoutResult.repoPath,
          shard,
          store,
          logger,
          runWorker: options.runWorker,
          tirionBin: options.tirionBin,
          tirionRunner: options.tirionRunner,
          env: options.workerEnv,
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
          const budgetCheck = await checkBudgetOrStop(store, logger, shardId, options.budgetUsdMicros);
          if (!budgetCheck.allowed) {
            recordBudgetStop(shardId, budgetCheck.reason);
            return { shardId, generated: false };
          }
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
          });
          candidates.push(candidate);
          candidateByShard.set(shardId, candidate);
          return { shardId, generated: true };
        }
      }

      const budgetCheck = await checkBudgetOrStop(store, logger, shardId, options.budgetUsdMicros);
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
    });

    if (gateResult.passed) {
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
        qualityGateSummary: gateResult.evidence.qualityGate.summary ?? 'passed',
        diffHash: gateResult.diffHash,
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
              verifiedEvidence,
            },
          },
        },
        { revision: beforePromote.revision, state: 'PATCHING', attempts: beforePromote.attempts },
      );

      const promoted = await input.promote(active.worktree, gateResult.evidence);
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

    const safeFeedback = redactSecrets(rawFeedback, input.options.workerEnv ?? process.env);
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
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  if (budgetUsdMicros === undefined) return { allowed: true };
  const checkpoint = await store.load();
  const decision = evaluateBudget(checkpoint, budgetUsdMicros);
  if (decision.allowed) return { allowed: true };
  logger.warn(decision.reason, {
    shard: shardId,
    component: 'Budget',
    event: 'budget-stopped',
  });
  return { allowed: false, reason: decision.reason };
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

async function executeTriageStep(input: {
  repoPath: string;
  targets: readonly string[];
  shards: Record<string, ShardCheckpoint>;
  store: CheckpointStore;
  logger: Logger;
  resumePatching?: boolean;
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

    const decision = await triageShard({ repoPath: input.repoPath, shard });
    if (decision.decision === 'NO_ACTIONABLE') {
      await input.store.transition(id, 'NO_ACTIONABLE', {
        triageHandoff: { decision: 'NO_ACTIONABLE', reason: decision.reason },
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

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execResolvedFile('git', args, { cwd });
  return stdout;
}
