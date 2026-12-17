import { discoverSourceShards, validateMutateFile, validateRepoPath } from '../scan.js';
import { CheckpointStore, isTerminal } from '../state/checkpoint.js';
import { Logger } from '../state/logger.js';
import { runStryker } from '../stryker/runner.js';
import type { StrykerExec } from '../stryker/types.js';

export interface ScoutPhaseOptions {
  repoPath: string;
  mutate?: string;
  maxShards?: number;
  store?: CheckpointStore;
  logger?: Logger;
  runStrykerFn?: typeof runStryker;
  strykerExec?: StrykerExec;
  reportPath?: string;
}

export interface ScoutPhaseResult {
  repoPath: string;
  targets: string[];
  scanned: string[];
  reusedScanned: string[];
  alreadyTriaged: string[];
  skippedTerminal: string[];
  leftForRecovery: string[];
}

export async function runScoutPhase(options: ScoutPhaseOptions): Promise<ScoutPhaseResult> {
  const repoPath = await validateRepoPath(options.repoPath);
  if (options.maxShards !== undefined &&
      (!Number.isSafeInteger(options.maxShards) || options.maxShards < 1)) {
    throw new Error('maxShards must be a positive integer');
  }

  const discovered = options.mutate === undefined
    ? await discoverSourceShards(repoPath)
    : [await validateMutateFile(repoPath, options.mutate)];
  const targets = options.maxShards === undefined ? discovered : discovered.slice(0, options.maxShards);

  const store = options.store ?? new CheckpointStore();
  const logger = options.logger ?? new Logger();
  const strykerFn = options.runStrykerFn ?? runStryker;
  const checkpoint = await store.loadOrInit(targets, { repoPath });

  const scanned: string[] = [];
  const reusedScanned: string[] = [];
  const alreadyTriaged: string[] = [];
  const skippedTerminal: string[] = [];
  const leftForRecovery: string[] = [];

  for (const id of targets) {
    const shard = checkpoint.shards[id];
    if (isTerminal(shard.state)) {
      skippedTerminal.push(id);
      logger.info(`Skipping terminal ${shard.state} shard.`, {
        shard: id,
        component: 'Scout',
        event: 'shard-skip-terminal',
      });
      continue;
    }
    if (shard.state === 'PATCHING') {
      leftForRecovery.push(id);
      logger.info('Leaving PATCHING shard for startup recovery.', {
        shard: id,
        component: 'Scout',
        event: 'shard-left-for-recovery',
      });
      continue;
    }
    if (shard.state === 'TRIAGED') {
      alreadyTriaged.push(id);
      continue;
    }
    if (shard.state === 'SCANNED') {
      reusedScanned.push(id);
      logger.info('Reusing saved SCANNED shard without repeat Stryker scan.', {
        shard: id,
        component: 'Scout',
        event: 'scan-reuse',
      });
      continue;
    }

    const result = await strykerFn({
      repoPath,
      mutate: id,
      exec: options.strykerExec,
      reportPath: options.reportPath,
    });

    const baselineFingerprint = result.baselineFingerprint ?? result.report?.baselineFingerprints?.[id];
    await store.transition(id, 'SCANNED', {
      clusters: result.clusters,
      statusCounts: result.statusCounts,
      ...(baselineFingerprint === undefined ? {} : { baselineFingerprint }),
    });
    scanned.push(id);
    logger.info('Scan-only Stryker scan completed; shard is SCANNED, not verified.', {
      shard: id,
      component: 'Scout',
      event: 'scan-complete',
    });
  }

  return {
    repoPath,
    targets,
    scanned,
    reusedScanned,
    alreadyTriaged,
    skippedTerminal,
    leftForRecovery,
  };
}
