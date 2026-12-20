import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { INTEGRATION_BRANCH } from '../git/worktree.js';
import type { Checkpoint, DiskArtifactRef, ShardCheckpoint } from '../state/checkpoint.js';
import type {
  PersistedVerificationEvidence,
  ShardVerificationEvidence,
} from '../verification/verifyCandidate.js';

const execFileAsync = promisify(execFile);
const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_VERIFICATION_ARTIFACT_BYTES = 1_048_576;

export interface VerifiedPromotionTarget {
  integrationBranch: string;
  expectedHeadSha: string;
}

interface VerifiedShardRecord {
  commitSha: string;
  verifiedAtMs: number;
  updatedAtMs: number;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function loadTrustedVerificationEvidence(
  ref: DiskArtifactRef | undefined,
  runId: string,
): Promise<PersistedVerificationEvidence> {
  if (!ref) {
    throw new Error('Missing M5 verificationRef in checkpoint');
  }
  const raw = await readFile(ref.path, 'utf8');
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > MAX_VERIFICATION_ARTIFACT_BYTES) {
    throw new Error(`Verification evidence exceeds 1 MiB limit (${bytes} bytes)`);
  }
  if (ref.bytes !== undefined && bytes !== ref.bytes) {
    throw new Error(`Verification evidence byte size mismatch (${bytes} !== ${ref.bytes})`);
  }
  if (sha256Hex(raw) !== ref.sha256) {
    throw new Error('Verification evidence SHA-256 mismatch');
  }
  const parsed = JSON.parse(raw) as Partial<PersistedVerificationEvidence>;
  if (
    parsed.version !== 1 ||
    parsed.runId !== runId ||
    typeof parsed.shards !== 'object' ||
    parsed.shards === null
  ) {
    throw new Error(`Invalid M5 verification evidence for run "${runId}"`);
  }
  return parsed as PersistedVerificationEvidence;
}

function findMatchingM5Evidence(
  evidence: PersistedVerificationEvidence,
  shard: ShardCheckpoint,
): ShardVerificationEvidence | undefined {
  const clusters = evidence.shards[shard.id];
  if (!clusters) return undefined;
  return Object.values(clusters).find(
    (entry) =>
      entry.candidateCommitSha === shard.commitSha &&
      Number.isFinite(Date.parse(entry.verifiedAt)),
  );
}

async function assertAncestor(
  repoPath: string,
  ancestorSha: string,
  descendantSha: string,
): Promise<void> {
  try {
    await execFileAsync(
      'git',
      ['merge-base', '--is-ancestor', ancestorSha, descendantSha],
      { cwd: repoPath, encoding: 'utf8' },
    );
  } catch {
    throw new Error(
      `Verified commit ${ancestorSha} is not an ancestor of ${descendantSha} in ${repoPath}`,
    );
  }
}

function collectVerifiedShardRecords(
  checkpoint: Checkpoint,
  evidence: PersistedVerificationEvidence,
): VerifiedShardRecord[] {
  const verifiedShards = Object.values(checkpoint.shards).filter((s) => s.state === 'VERIFIED');
  if (verifiedShards.length === 0) {
    throw new Error('No verified shards recorded in checkpoint');
  }
  return verifiedShards.map((shard) => {
    if (!shard.commitSha || !GIT_SHA_RE.test(shard.commitSha)) {
      throw new Error(`Verified shard "${shard.id}" is missing a valid promoted commitSha`);
    }
    const matched = findMatchingM5Evidence(evidence, shard);
    if (!matched) {
      throw new Error(
        `Verified shard "${shard.id}" commit ${shard.commitSha} lacks matching M5 verification evidence`,
      );
    }
    return {
      commitSha: shard.commitSha,
      verifiedAtMs: Date.parse(matched.verifiedAt),
      updatedAtMs: Date.parse(shard.updatedAt),
    };
  });
}

function selectExpectedHeadSha(
  checkpoint: Checkpoint,
  records: readonly VerifiedShardRecord[],
): string {
  if (checkpoint.finalRescan) {
    const head = checkpoint.finalRescan.integrationHead;
    if (!GIT_SHA_RE.test(head) || !records.some((r) => r.commitSha === head)) {
      throw new Error(
        `Checkpoint finalRescan.integrationHead (${head}) does not match any verified promoted commit`,
      );
    }
    return head;
  }
  const sorted = [...records].sort(
    (a, b) => a.verifiedAtMs - b.verifiedAtMs || a.updatedAtMs - b.updatedAtMs,
  );
  return sorted.at(-1)!.commitSha;
}

export async function resolveVerifiedPromotion(input: {
  checkpoint: Checkpoint;
  runId: string;
  repoPath: string;
  requestedFeatureBranch?: string;
}): Promise<VerifiedPromotionTarget> {
  if (
    input.checkpoint.repoPath !== undefined &&
    resolve(input.checkpoint.repoPath) !== resolve(input.repoPath)
  ) {
    throw new Error(
      `Checkpoint repoPath "${input.checkpoint.repoPath}" does not match "${input.repoPath}"`,
    );
  }
  const integrationBranch = input.checkpoint.finalRescan?.integrationBranch ?? INTEGRATION_BRANCH;
  if (integrationBranch !== INTEGRATION_BRANCH) {
    throw new Error(
      `Checkpoint integrationBranch "${integrationBranch}" does not match "${INTEGRATION_BRANCH}"`,
    );
  }
  const requested = input.requestedFeatureBranch?.trim();
  if (requested && requested !== integrationBranch) {
    throw new Error(
      `Requested feature branch "${requested}" does not match verified integration branch "${integrationBranch}"`,
    );
  }
  const evidence = await loadTrustedVerificationEvidence(
    input.checkpoint.verificationRef,
    input.runId,
  );
  const records = collectVerifiedShardRecords(input.checkpoint, evidence);
  const expectedHeadSha = selectExpectedHeadSha(input.checkpoint, records);
  for (const record of records) {
    await assertAncestor(input.repoPath, record.commitSha, expectedHeadSha);
  }
  return { integrationBranch, expectedHeadSha };
}
