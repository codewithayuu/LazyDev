import { constants } from 'node:fs';
import { execResolvedFile } from '../utils/executable.js';
import { access, lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { MAX_SURGEON_ATTEMPTS, computeClusterKey, type PersistedSurgeonState } from '../crew/surgeon.js';
import type { RankedCluster } from '../crew/triage.js';
import { CheckpointError, type CheckpointStore, type ShardCheckpoint } from '../state/checkpoint.js';
import type { Logger } from '../state/logger.js';
import type { MutantCluster } from '../stryker/types.js';
import {
  SHARD_BRANCH_PREFIX,
  WORKTREE_DIR,
  computeCandidateDiffHash,
  getBranchSha,
  isWorktreeClean,
  listRegisteredWorktrees,
  readOwnershipRecord,
  removeShardWorktree,
  resolveGitRepoRoot,
  verifyPromotedCommitMatchesIntent,
  type GitWorktreeEntry,
} from './worktree.js';

export interface InterruptedPatchingRecord {
  shardId: string;
  attempts: number;
  revision: number;
  updatedAt: string;
  hasPromotionIntent: boolean;
  promotionIntent?: PersistedSurgeonState['promotionIntent'];
  detectedAt: string;
}

export interface OwnedWorktreeRecord {
  shardId: string;
  worktreePath: string;
  branchName: string;
  baseSha: string;
  detectedAt: string;
}

export interface PreservedWorktreeRecord {
  path: string;
  branch?: string;
  reason: string;
  preserved: true;
  detectedAt: string;
}

export interface GitLockObservation {
  path: string;
  kind: 'index.lock' | 'packed-refs.lock' | 'worktree-index.lock';
  status: 'active_or_uncertain';
  preserved: true;
  detectedAt: string;
}

export interface RecoveryInventory {
  repoRoot: string;
  detectedAt: string;
  interruptedPatching: InterruptedPatchingRecord[];
  ownedWorktrees: OwnedWorktreeRecord[];
  lockedWorktrees: PreservedWorktreeRecord[];
  unexpectedCommitWorktrees: PreservedWorktreeRecord[];
  ambiguousArtifacts: PreservedWorktreeRecord[];
  unrelatedWorktrees: PreservedWorktreeRecord[];
  gitLocks: GitLockObservation[];
}

export interface InspectRecoveryOptions {
  repoPath: string;
  store: CheckpointStore;
  logger?: Logger;
  now?: () => Date;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function runGitStdout(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execResolvedFile('git', args, { cwd, timeout: 5_000 });
  return stdout.trim();
}

async function collectGitLocks(
  repoRoot: string,
  registered: readonly GitWorktreeEntry[],
  detectedAt: string,
): Promise<GitLockObservation[]> {
  const locks: GitLockObservation[] = [];
  const seen = new Set<string>();

  const commonDir = resolve(repoRoot, await runGitStdout(repoRoot, ['rev-parse', '--git-common-dir']));
  for (const [rel, kind] of [
    ['index.lock', 'index.lock'],
    ['packed-refs.lock', 'packed-refs.lock'],
  ] as const) {
    const candidate = join(commonDir, rel);
    if (!seen.has(candidate) && await exists(candidate)) {
      seen.add(candidate);
      locks.push({ path: candidate, kind, status: 'active_or_uncertain', preserved: true, detectedAt });
    }
  }

  for (const entry of registered) {
    try {
      const wtGitDir = resolve(entry.path, await runGitStdout(entry.path, ['rev-parse', '--git-dir']));
      const wtLock = join(wtGitDir, 'index.lock');
      if (!seen.has(wtLock) && await exists(wtLock)) {
        seen.add(wtLock);
        locks.push({
          path: wtLock,
          kind: 'worktree-index.lock',
          status: 'active_or_uncertain',
          preserved: true,
          detectedAt,
        });
      }
    } catch {
      // Ignore unreadable worktree gitdir during read-only inspection.
    }
  }

  return locks;
}

export async function inspectRecoveryInventory(
  options: InspectRecoveryOptions,
): Promise<RecoveryInventory> {
  const detectedAt = (options.now ?? (() => new Date()))().toISOString();
  const repoRoot = await resolveGitRepoRoot(options.repoPath);
  const worktreeRoot = resolve(repoRoot, WORKTREE_DIR);

  const interruptedPatching: InterruptedPatchingRecord[] = [];
  const checkpoint = await options.store.load();
  if (checkpoint) {
    for (const shard of Object.values(checkpoint.shards)) {
      if (shard.state !== 'PATCHING') continue;
      const surgeonState = (shard.surgeonState ?? {}) as PersistedSurgeonState;
      const promotionIntent = surgeonState.promotionIntent;
      const record: InterruptedPatchingRecord = {
        shardId: shard.id,
        attempts: shard.attempts,
        revision: shard.revision ?? 0,
        updatedAt: shard.updatedAt,
        hasPromotionIntent: Boolean(promotionIntent),
        ...(promotionIntent ? { promotionIntent } : {}),
        detectedAt,
      };
      interruptedPatching.push(record);
      options.logger?.warn(
        `Detected interrupted PATCHING shard (attempts=${shard.attempts}, revision=${shard.revision ?? 0}, intent=${String(record.hasPromotionIntent)}, detectedAt=${detectedAt}).`,
        {
          shard: shard.id,
          component: 'Recovery',
          event: 'recovery-interrupted-patching',
        },
      );
    }
  }

  const registered = await listRegisteredWorktrees(repoRoot);
  const registeredByRealPath = new Map<string, GitWorktreeEntry>();
  for (const entry of registered) {
    try {
      registeredByRealPath.set(await realpath(entry.path), entry);
    } catch {
      // Keep unregistered/missing entries out of canonical map.
    }
  }

  const ownedWorktrees: OwnedWorktreeRecord[] = [];
  const lockedWorktrees: PreservedWorktreeRecord[] = [];
  const unexpectedCommitWorktrees: PreservedWorktreeRecord[] = [];
  const ambiguousArtifacts: PreservedWorktreeRecord[] = [];
  const unrelatedWorktrees: PreservedWorktreeRecord[] = [];
  const accountedWorktrees = new Set<string>([repoRoot]);

  if (await exists(worktreeRoot)) {
    const wtRootStat = await lstat(worktreeRoot);
    if (wtRootStat.isSymbolicLink() || !wtRootStat.isDirectory()) {
      ambiguousArtifacts.push({
        path: worktreeRoot,
        reason: `${WORKTREE_DIR} is a symlink or non-directory`,
        preserved: true,
        detectedAt,
      });
    } else {
      const canonicalWorktreeRoot = await realpath(worktreeRoot);
      const dirEntries = await readdir(worktreeRoot, { withFileTypes: true });
      for (const dirEntry of dirEntries) {
        const entryPath = join(worktreeRoot, dirEntry.name);
        const entryStat = await lstat(entryPath);
        if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
          ambiguousArtifacts.push({
            path: entryPath,
            reason: 'Non-directory or symlink artifact inside worktree directory',
            preserved: true,
            detectedAt,
          });
          continue;
        }

        const canonicalEntry = await realpath(entryPath);
        if (dirname(canonicalEntry) !== canonicalWorktreeRoot) {
          ambiguousArtifacts.push({
            path: entryPath,
            reason: `Canonical path escapes ${WORKTREE_DIR}`,
            preserved: true,
            detectedAt,
          });
          continue;
        }

        const reg = registeredByRealPath.get(canonicalEntry);
        if (!reg) {
          ambiguousArtifacts.push({
            path: canonicalEntry,
            reason: 'Unregistered directory inside worktree directory',
            preserved: true,
            detectedAt,
          });
          continue;
        }
        accountedWorktrees.add(canonicalEntry);

        const registeredBranch = reg.branch?.startsWith('refs/heads/')
          ? reg.branch.slice('refs/heads/'.length)
          : undefined;
        if (reg.locked) {
          lockedWorktrees.push({
            path: canonicalEntry,
            ...(registeredBranch ? { branch: registeredBranch } : {}),
            reason: 'Worktree is locked in Git',
            preserved: true,
            detectedAt,
          });
          continue;
        }

        if (!registeredBranch || !registeredBranch.startsWith(SHARD_BRANCH_PREFIX)) {
          ambiguousArtifacts.push({
            path: canonicalEntry,
            ...(reg.branch ? { branch: reg.branch } : {}),
            reason: 'Registered worktree in nightshift dir does not use an owned shard branch',
            preserved: true,
            detectedAt,
          });
          continue;
        }

        const owner = await readOwnershipRecord(canonicalEntry);
        if (
          !owner ||
          owner.repoRoot !== repoRoot ||
          owner.worktreePath !== canonicalEntry ||
          owner.branchName !== registeredBranch
        ) {
          ambiguousArtifacts.push({
            path: canonicalEntry,
            branch: registeredBranch,
            reason: 'Missing or mismatched nightshift-owner.json evidence',
            preserved: true,
            detectedAt,
          });
          continue;
        }

        const branchTip = await getBranchSha(repoRoot, owner.branchName);
        if (branchTip !== owner.baseSha) {
          unexpectedCommitWorktrees.push({
            path: canonicalEntry,
            branch: owner.branchName,
            reason: `Scratch branch tip ${branchTip ?? 'missing'} differs from baseSha ${owner.baseSha}`,
            preserved: true,
            detectedAt,
          });
          continue;
        }

        ownedWorktrees.push({
          shardId: owner.shardId,
          worktreePath: canonicalEntry,
          branchName: owner.branchName,
          baseSha: owner.baseSha,
          detectedAt,
        });
      }
    }
  }

  for (const [canonicalPath, entry] of registeredByRealPath.entries()) {
    if (accountedWorktrees.has(canonicalPath)) continue;
    unrelatedWorktrees.push({
      path: canonicalPath,
      ...(entry.branch ? { branch: entry.branch } : {}),
      reason: 'Unrelated registered Git worktree outside nightshift ownership',
      preserved: true,
      detectedAt,
    });
  }

  const gitLocks = await collectGitLocks(repoRoot, registered, detectedAt);

  options.logger?.info(
    `Recovery inventory (${detectedAt}): ${interruptedPatching.length} interrupted PATCHING, ${ownedWorktrees.length} owned worktree(s), ${lockedWorktrees.length} locked, ${unexpectedCommitWorktrees.length} unexpected commit(s), ${ambiguousArtifacts.length} ambiguous artifact(s), ${unrelatedWorktrees.length} unrelated worktree(s), ${gitLocks.length} Git lock(s).`,
    {
      component: 'Recovery',
      event: 'recovery-inventory',
    },
  );

  return {
    repoRoot,
    detectedAt,
    interruptedPatching,
    ownedWorktrees,
    lockedWorktrees,
    unexpectedCommitWorktrees,
    ambiguousArtifacts,
    unrelatedWorktrees,
    gitLocks,
  };
}

export interface RecoveryReconciliationResult {
  inventory: RecoveryInventory;
  reconciledIntents: Array<{ shardId: string; clusterKey: string; commitSha: string }>;
  verifiedShards: Array<{ shardId: string; commitSha: string }>;
  partialShards: string[];
  pendingAtBase: string[];
  deferredShards: Array<{ shardId: string; reason: string }>;
  ambiguousDivergence: Array<{ shardId: string; reason: string }>;
  cleanedWorktrees: string[];
  preservedChangedWorktrees: string[];
}

function getRequiredClusterKeys(shard: ShardCheckpoint): string[] {
  const handoff = shard.triageHandoff as { rankedClusters?: RankedCluster[] } | undefined;
  if (handoff && Array.isArray(handoff.rankedClusters) && handoff.rankedClusters.length > 0) {
    return handoff.rankedClusters.map(item => computeClusterKey(item.cluster));
  }
  if (Array.isArray(shard.clusters) && shard.clusters.length > 0) {
    return (shard.clusters as MutantCluster[]).map(cluster => computeClusterKey(cluster));
  }
  return [];
}

export async function reconcileRecoveryOnStartup(
  options: InspectRecoveryOptions,
): Promise<RecoveryReconciliationResult> {
  const repoRoot = await resolveGitRepoRoot(options.repoPath);
  const preCheck = await options.store.load();
  if (preCheck?.repoPath !== undefined) {
    const storedRepo = await realpath(preCheck.repoPath).catch(() => resolve(preCheck.repoPath!));
    if (storedRepo !== repoRoot) {
      throw new CheckpointError(
        'REPO_MISMATCH',
        `Checkpoint repoPath ${preCheck.repoPath} does not match target repository ${repoRoot}`,
      );
    }
  }

  const inventory = await inspectRecoveryInventory(options);
  const reconciledIntents: Array<{ shardId: string; clusterKey: string; commitSha: string }> = [];
  const verifiedShards: Array<{ shardId: string; commitSha: string }> = [];
  const partialShards: string[] = [];
  const pendingAtBase: string[] = [];
  const deferredShards: Array<{ shardId: string; reason: string }> = [];
  const ambiguousDivergence: Array<{ shardId: string; reason: string }> = [];
  const cleanedWorktrees: string[] = [];
  const preservedChangedWorktrees: string[] = [];
  const safeToCleanByShard = new Map<string, { baseSha: string; diffHash?: string }>();

  for (const item of inventory.interruptedPatching) {
    if (!item.promotionIntent) {
      const liveShard = (await options.store.load())?.shards[item.shardId];
      if (!liveShard || liveShard.state !== 'PATCHING') continue;
      const surgeonState = (liveShard.surgeonState ?? {}) as PersistedSurgeonState;
      const clusters = surgeonState.clusters ?? {};
      const requiredKeys = getRequiredClusterKeys(liveShard);

      const allVerified =
        requiredKeys.length > 0 &&
        requiredKeys.every(key => Boolean(clusters[key]?.verified && clusters[key]?.commitSha));
      if (allVerified) {
        const lastKey = requiredKeys.at(-1)!;
        const lastSha = clusters[lastKey]?.commitSha;
        await options.store.transition(
          liveShard.id,
          'VERIFIED',
          { ...(lastSha ? { commitSha: lastSha } : {}) },
          { revision: liveShard.revision, state: 'PATCHING', attempts: liveShard.attempts },
        );
        if (lastSha) verifiedShards.push({ shardId: liveShard.id, commitSha: lastSha });
        options.logger?.info(
          `Completed terminal VERIFIED transition for ${liveShard.id} from persisted cluster evidence without regeneration.`,
          { shard: liveShard.id, component: 'Recovery', event: 'recovery-shard-verified-from-clusters' },
        );
        continue;
      }

      if (surgeonState.phase === 'generating' || surgeonState.phase === 'PENDING_FIX' || (!surgeonState.phase && liveShard.attempts > 0)) {
        const targetKey =
          surgeonState.clusterKey ??
          requiredKeys.find(key => !clusters[key]?.verified) ??
          'unknown';
        const progress = clusters[targetKey];
        const spent = progress?.attempts ?? liveShard.attempts;
        if (!progress?.sessionId || spent >= MAX_SURGEON_ATTEMPTS) {
          const reason = !progress?.sessionId
            ? `Interrupted generation on cluster ${targetKey} at attempt ${spent}/${MAX_SURGEON_ATTEMPTS} without recoverable sessionId`
            : `Interrupted generation on cluster ${targetKey} reached max attempts (${spent}/${MAX_SURGEON_ATTEMPTS})`;
          await options.store.transition(
            liveShard.id,
            'DEFERRED_TO_HUMAN',
            { lastError: reason },
            { revision: liveShard.revision, state: 'PATCHING', attempts: liveShard.attempts },
          );
          deferredShards.push({ shardId: liveShard.id, reason });
          options.logger?.warn(`Deferred interrupted shard to human: ${reason}`, {
            shard: liveShard.id,
            component: 'Recovery',
            event: 'recovery-interrupted-deferred',
          });
          continue;
        }
      }

      if (requiredKeys.some(key => Boolean(clusters[key]?.verified))) {
        partialShards.push(liveShard.id);
      }
      continue;
    }

    const intent = item.promotionIntent;
    const verification = await verifyPromotedCommitMatchesIntent(repoRoot, intent);

    if (verification.status === 'at_base') {
      pendingAtBase.push(item.shardId);
      options.logger?.info(
        `Retaining pending promotionIntent for ${item.shardId}: integration branch still at base ${intent.baseSha}.`,
        { shard: item.shardId, component: 'Recovery', event: 'recovery-intent-pending-base-unchanged' },
      );
      continue;
    }

    if (verification.status === 'diverged') {
      ambiguousDivergence.push({ shardId: item.shardId, reason: verification.reason });
      options.logger?.warn(
        `Preserving ambiguous divergence for ${item.shardId}: ${verification.reason}`,
        { shard: item.shardId, component: 'Recovery', event: 'recovery-ambiguous-divergence' },
      );
      continue;
    }

    const liveShard = (await options.store.load())?.shards[item.shardId];
    if (!liveShard || liveShard.state !== 'PATCHING') continue;

    const priorState = (liveShard.surgeonState ?? {}) as PersistedSurgeonState;
    const updatedClusters = { ...(priorState.clusters ?? {}) };
    const existingCluster = updatedClusters[intent.clusterKey];
    updatedClusters[intent.clusterKey] = {
      clusterKey: existingCluster?.clusterKey ?? intent.clusterKey,
      testPath: existingCluster?.testPath ?? intent.expectedTestPath,
      attempts: existingCluster?.attempts ?? liveShard.attempts,
      ...(existingCluster?.sessionId ? { sessionId: existingCluster.sessionId } : {}),
      ...(existingCluster?.usage ? { usage: existingCluster.usage } : {}),
      ...(existingCluster?.attemptRecords ? { attemptRecords: existingCluster.attemptRecords } : {}),
      ...(intent.verifiedEvidence
        ? { verifiedEvidence: intent.verifiedEvidence }
        : existingCluster?.verifiedEvidence
          ? { verifiedEvidence: existingCluster.verifiedEvidence }
          : {}),
      verified: true,
      commitSha: verification.commitSha,
    };

    const { promotionIntent: _cleared, ...restState } = priorState;
    const afterClear = await options.store.transition(
      liveShard.id,
      'PATCHING',
      {
        surgeonState: {
          ...restState,
          verified: true,
          clusters: updatedClusters,
        },
      },
      { revision: liveShard.revision, state: 'PATCHING', attempts: liveShard.attempts },
    );

    reconciledIntents.push({
      shardId: liveShard.id,
      clusterKey: intent.clusterKey,
      commitSha: verification.commitSha,
    });
    safeToCleanByShard.set(liveShard.id, { baseSha: intent.baseSha, diffHash: intent.diffHash });
    options.logger?.info(
      `Reconciled promoted commit ${verification.commitSha} for cluster ${intent.clusterKey}.`,
      { shard: liveShard.id, component: 'Recovery', event: 'recovery-intent-reconciled' },
    );

    const requiredKeys = getRequiredClusterKeys(afterClear);
    const allVerified =
      requiredKeys.length > 0 &&
      requiredKeys.every(key => Boolean(updatedClusters[key]?.verified && updatedClusters[key]?.commitSha));

    if (allVerified) {
      await options.store.transition(
        liveShard.id,
        'VERIFIED',
        { commitSha: verification.commitSha },
        { revision: afterClear.revision, state: 'PATCHING', attempts: afterClear.attempts },
      );
      verifiedShards.push({ shardId: liveShard.id, commitSha: verification.commitSha });
      options.logger?.info(
        `Shard VERIFIED during startup recovery (${verification.commitSha}).`,
        { shard: liveShard.id, component: 'Recovery', event: 'recovery-shard-verified' },
      );
    } else {
      partialShards.push(liveShard.id);
      options.logger?.info(
        `Retaining PATCHING state for ${liveShard.id}: remaining clusters still unverified.`,
        { shard: liveShard.id, component: 'Recovery', event: 'recovery-partial-clusters-retained' },
      );
    }
  }

  if (inventory.gitLocks.length === 0) {
    const latest = await options.store.load();
    for (const wt of inventory.ownedWorktrees) {
      const shardState = latest?.shards[wt.shardId]?.state;
      const safeClean = safeToCleanByShard.get(wt.shardId);
      const eligible = shardState === 'VERIFIED' || (safeClean !== undefined && safeClean.baseSha === wt.baseSha);
      if (!eligible) continue;

      const clean = await isWorktreeClean(wt.worktreePath).catch(() => false);
      let matchesPromotedCandidate = false;
      if (!clean && safeClean?.diffHash) {
        const currentHash = await computeCandidateDiffHash({
          repoRoot,
          shardId: wt.shardId,
          slug: '',
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          baseSha: wt.baseSha,
        }).catch(() => undefined);
        matchesPromotedCandidate = currentHash === safeClean.diffHash;
      }

      if (!clean && !matchesPromotedCandidate) {
        preservedChangedWorktrees.push(wt.worktreePath);
        options.logger?.warn(
          `Preserving owned worktree ${wt.worktreePath}: contains uncommitted or unexpected edits.`,
          { shard: wt.shardId, component: 'Recovery', event: 'recovery-preserved-changed-worktree' },
        );
        continue;
      }

      await removeShardWorktree(repoRoot, wt.worktreePath, wt.branchName);
      cleanedWorktrees.push(wt.worktreePath);
      options.logger?.info(
        `Cleaned proven safe owned worktree ${wt.worktreePath}.`,
        { shard: wt.shardId, component: 'Recovery', event: 'recovery-cleaned-worktree' },
      );
    }
  }

  return {
    inventory,
    reconciledIntents,
    verifiedShards,
    partialShards,
    pendingAtBase,
    deferredShards,
    ambiguousDivergence,
    cleanedWorktrees,
    preservedChangedWorktrees,
  };
}
