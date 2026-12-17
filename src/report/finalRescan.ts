import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { INTEGRATION_BRANCH } from '../git/worktree.js';
import type {
  Checkpoint,
  CheckpointStore,
  PersistedFinalRescan,
  PersistedFinalRescanShard,
  ShardCheckpoint,
} from '../state/checkpoint.js';
import {
  buildBaselineFingerprint,
  compareBaselineFingerprints,
  computeFingerprintDigest,
  isValidBaselineFingerprint,
} from '../stryker/fingerprint.js';
import { parseMutationReport } from '../stryker/parser.js';
import type { StatusCounts } from '../stryker/types.js';

const execFileAsync = promisify(execFile);

export type FinalRescanErrorCode =
  | 'MISSING_CHECKPOINT'
  | 'REPO_MISMATCH'
  | 'INVALID_INTEGRATION_HEAD'
  | 'INCOMPLETE_SCOPE'
  | 'SOURCE_MISMATCH'
  | 'IDENTITY_MISMATCH'
  | 'SCOPE_MISMATCH';

export class FinalRescanError extends Error {
  readonly code: FinalRescanErrorCode;

  constructor(code: FinalRescanErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FinalRescanError';
    this.code = code;
  }
}

export interface IngestFinalRescanOptions {
  store: CheckpointStore;
  repoPath: string;
  rawMutationReport: string;
  integrationBranch?: string;
  expectedIntegrationHead?: string;
  now?: () => Date;
}

export interface IngestFinalRescanResult {
  checkpoint: Checkpoint;
  finalRescan: PersistedFinalRescan;
}

async function gitStdout(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function isValidCounts(raw: unknown): raw is StatusCounts {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    typeof c.total === 'number' &&
    typeof c.killed === 'number' &&
    typeof c.timeout === 'number' &&
    typeof c.survived === 'number' &&
    typeof c.noCoverage === 'number' &&
    typeof c.compileError === 'number' &&
    typeof c.ignored === 'number'
  );
}

function countMutantStatuses(mutants: readonly { status: string }[]): StatusCounts {
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  let noCoverage = 0;
  let compileError = 0;
  let ignored = 0;
  for (const m of mutants) {
    if (m.status === 'Killed') killed += 1;
    else if (m.status === 'Timeout') timeout += 1;
    else if (m.status === 'Survived') survived += 1;
    else if (m.status === 'NoCoverage') noCoverage += 1;
    else if (m.status === 'CompileError') compileError += 1;
    else if (m.status === 'Ignored') ignored += 1;
  }
  return {
    total: mutants.length,
    actionable: survived + noCoverage,
    killed,
    timeout,
    survived,
    noCoverage,
    compileError,
    ignored,
    runtimeError: 0,
    pending: 0,
    byStatus: {
      Killed: killed,
      Timeout: timeout,
      Survived: survived,
      NoCoverage: noCoverage,
      CompileError: compileError,
      Ignored: ignored,
      RuntimeError: 0,
      Pending: 0,
    },
  };
}

async function verifyPromotedIntegrationHead(
  repoRoot: string,
  integrationBranch: string,
  shards: readonly ShardCheckpoint[],
  expectedHead?: string,
): Promise<string> {
  let integrationHead: string;
  try {
    integrationHead = (await gitStdout(repoRoot, ['rev-parse', '--verify', integrationBranch])).trim();
  } catch (cause) {
    throw new FinalRescanError(
      'INVALID_INTEGRATION_HEAD',
      `Integration branch '${integrationBranch}' could not be resolved in ${repoRoot}`,
      { cause },
    );
  }

  if (expectedHead && integrationHead !== expectedHead) {
    throw new FinalRescanError(
      'INVALID_INTEGRATION_HEAD',
      `Integration HEAD ${integrationHead} does not match expected ${expectedHead}`,
    );
  }

  const verifiedShards = shards.filter(s => s.state === 'VERIFIED' && typeof s.commitSha === 'string' && s.commitSha.length > 0);
  if (verifiedShards.length === 0) {
    throw new FinalRescanError(
      'INVALID_INTEGRATION_HEAD',
      'No verified shard commits recorded in checkpoint to bind integration HEAD',
    );
  }

  for (const shard of verifiedShards) {
    try {
      await gitStdout(repoRoot, ['merge-base', '--is-ancestor', shard.commitSha!, integrationHead]);
    } catch (cause) {
      throw new FinalRescanError(
        'INVALID_INTEGRATION_HEAD',
        `Verified commit ${shard.commitSha} for ${shard.id} is not an ancestor of ${integrationBranch} (${integrationHead})`,
        { cause },
      );
    }
  }

  const matchesHead = verifiedShards.some(s => s.commitSha === integrationHead);
  if (!matchesHead) {
    throw new FinalRescanError(
      'INVALID_INTEGRATION_HEAD',
      `Integration HEAD ${integrationHead} does not match any promoted verified shard commit`,
    );
  }

  return integrationHead;
}

export async function ingestFinalRescanEvidence(
  options: IngestFinalRescanOptions,
): Promise<IngestFinalRescanResult> {
  const repoRoot = resolve(options.repoPath);
  const integrationBranch = options.integrationBranch ?? INTEGRATION_BRANCH;
  const checkpoint = await options.store.load();
  if (!checkpoint) {
    throw new FinalRescanError('MISSING_CHECKPOINT', `No checkpoint found at ${options.store.path}`);
  }
  if (checkpoint.repoPath !== undefined && resolve(checkpoint.repoPath) !== repoRoot) {
    throw new FinalRescanError(
      'REPO_MISMATCH',
      `Checkpoint repoPath ${checkpoint.repoPath} does not match ${repoRoot}`,
    );
  }

  const shards = Object.values(checkpoint.shards);
  if (shards.length === 0) {
    throw new FinalRescanError('INCOMPLETE_SCOPE', 'Checkpoint contains no shards to validate rescan against');
  }

  const integrationHead = await verifyPromotedIntegrationHead(
    repoRoot,
    integrationBranch,
    shards,
    options.expectedIntegrationHead,
  );

  const parsed = parseMutationReport(options.rawMutationReport);
  const rescanShards: Record<string, PersistedFinalRescanShard> = {};

  for (const shard of shards) {
    if (!isValidCounts(shard.statusCounts)) {
      throw new FinalRescanError(
        'INCOMPLETE_SCOPE',
        `Shard ${shard.id} lacks comparable baseline statusCounts`,
      );
    }
    if (!isValidBaselineFingerprint(shard.baselineFingerprint)) {
      throw new FinalRescanError(
        'INCOMPLETE_SCOPE',
        `Shard ${shard.id} lacks a full baseline fingerprint`,
      );
    }
    const parsedFile = parsed.files[shard.id];
    if (!parsedFile) {
      throw new FinalRescanError(
        'INCOMPLETE_SCOPE',
        `Final rescan report is missing shard ${shard.id}`,
      );
    }

    let gitSource: string;
    try {
      gitSource = await gitStdout(repoRoot, ['show', `${integrationHead}:${shard.id}`]);
    } catch (cause) {
      throw new FinalRescanError(
        'SOURCE_MISMATCH',
        `Unable to read ${shard.id} at ${integrationHead}`,
        { cause },
      );
    }

    if (typeof parsedFile.source !== 'string' || parsedFile.source !== gitSource) {
      throw new FinalRescanError(
        'SOURCE_MISMATCH',
        `Final rescan source content for ${shard.id} does not match ${integrationHead}`,
      );
    }

    const actualFingerprint = buildBaselineFingerprint(shard.id, parsedFile);
    if (!actualFingerprint) {
      throw new FinalRescanError(
        'IDENTITY_MISMATCH',
        `Unable to build mutant fingerprint for ${shard.id} from final rescan report`,
      );
    }

    const cmp = compareBaselineFingerprints(shard.id, shard.baselineFingerprint, actualFingerprint);
    if (!cmp.ok) {
      throw new FinalRescanError(cmp.reason, cmp.detail);
    }

    const counts = countMutantStatuses(parsedFile.mutants);
    if (counts.total !== shard.statusCounts.total) {
      throw new FinalRescanError(
        'SCOPE_MISMATCH',
        `Final rescan mutant total (${counts.total}) for ${shard.id} does not match baseline (${shard.statusCounts.total})`,
      );
    }

    rescanShards[shard.id] = {
      statusCounts: {
        total: counts.total,
        killed: counts.killed,
        timeout: counts.timeout,
        survived: counts.survived,
        noCoverage: counts.noCoverage,
        compileError: counts.compileError,
        ignored: counts.ignored,
      },
      sourceSha256: actualFingerprint.sourceSha256,
      stableMutantCount: actualFingerprint.identities.length,
      baselineFingerprintSha256: computeFingerprintDigest(shard.baselineFingerprint),
      shardState: shard.state,
      ...(shard.commitSha === undefined ? {} : { commitSha: shard.commitSha }),
    };
  }

  const finalRescan: PersistedFinalRescan = {
    integrationBranch,
    integrationHead,
    recordedAt: (options.now ?? (() => new Date()))().toISOString(),
    shards: rescanShards,
  };

  const updated = await options.store.saveFinalRescan(finalRescan);
  return { checkpoint: updated, finalRescan };
}
