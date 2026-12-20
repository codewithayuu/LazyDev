import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { requireExecutableOnPath } from '../utils/executable.js';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const INTEGRATION_BRANCH = 'nightshift/mutants-killed';
export const WORKTREE_DIR = '.nightshift-worktrees';
export const SHARD_BRANCH_PREFIX = 'nightshift-tmp-';

const OWNER_FILE = 'nightshift-owner.json';
const REQUIRED_EXCLUDES = ['.nightshift-worktrees/', '.stryker-tmp/', 'reports/', 'node_modules'] as const;
const TEST_FILE_PATTERN = /\.(?:test|spec|test-d)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export type WorktreeErrorCode =
  | 'GIT_FAILED'
  | 'INVALID_PATH'
  | 'UNSAFE_PATCH'
  | 'MISSING_EVIDENCE'
  | 'EVIDENCE_MISMATCH'
  | 'BRANCH_DIVERGED'
  | 'OWNERSHIP_ERROR';

export class WorktreeError extends Error {
  readonly code: WorktreeErrorCode;

  constructor(code: WorktreeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorktreeError';
    this.code = code;
  }
}

export interface ShardWorktreeHandle {
  repoRoot: string;
  shardId: string;
  slug: string;
  worktreePath: string;
  branchName: string;
  baseSha: string;
}

export interface VerificationEvidence {
  diffHash: string;
  candidateCommitSha?: string;
  candidateTreeSha?: string;
  vitest: { passed: boolean; summary?: string };
  mutation: { killedMutants: readonly string[] };
  qualityGate: { passed: boolean; summary?: string };
}

export interface PreparedCandidateCommit {
  commitSha: string;
  treeSha: string;
  baseSha: string;
  diffHash: string;
  files: string[];
  entries: ReadonlyArray<CandidateSnapshotEntry>;
}

export interface CandidatePatchInspection {
  files: string[];
  diffHash: string;
}

export interface CandidateSnapshotEntry {
  path: string;
  mode: '100644' | '100755';
  content: Buffer;
}

export interface CandidateSnapshot extends CandidatePatchInspection {
  entries: ReadonlyArray<CandidateSnapshotEntry>;
}

export interface PromotionResult {
  commitSha: string;
  branch: string;
  files: string[];
  diffHash: string;
}

export interface CreateWorktreeOptions {
  baseBranch?: string;
}

export interface OwnershipRecord {
  repoRoot: string;
  shardId: string;
  slug: string;
  branchName: string;
  worktreePath: string;
  baseSha: string;
}

export interface GitWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  locked: boolean;
}

export function shardSlug(shardId: string): string {
  if (!shardId || shardId.includes('\0')) {
    throw new WorktreeError('INVALID_PATH', 'shardId must be a non-empty string');
  }
  const dashed = shardId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === '-') start += 1;
  while (end > start && dashed[end - 1] === '-') end -= 1;
  const normalized = dashed.slice(start, end).slice(0, 40) || 'shard';
  const hash = createHash('sha256').update(shardId).digest('hex').slice(0, 8);
  return `${normalized}-${hash}`;
}

export async function ensureGitExclude(repoPath: string): Promise<void> {
  const repoRoot = await resolveGitRepoRoot(repoPath);
  const { stdout } = await runGit(repoRoot, ['rev-parse', '--git-common-dir']);
  const commonDir = resolve(repoRoot, stdout.trim());
  const excludePath = join(commonDir, 'info', 'exclude');
  await mkdir(dirname(excludePath), { recursive: true });

  let existing = '';
  try {
    existing = await readFile(excludePath, 'utf8');
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  }

  const lines = new Set(existing.split(/\r?\n/).map(line => line.trim()));
  const missing = REQUIRED_EXCLUDES.filter(entry => !lines.has(entry));
  if (missing.length === 0) return;

  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  await writeFile(excludePath, `${existing}${prefix}${missing.join('\n')}\n`, 'utf8');
}

export async function ensureIntegrationBranch(
  repoPath: string,
  baseBranch = 'main',
): Promise<string> {
  const repoRoot = await resolveGitRepoRoot(repoPath);
  const existing = await getBranchSha(repoRoot, INTEGRATION_BRANCH);
  if (existing !== null) return existing;

  const baseSha = (await getBranchSha(repoRoot, baseBranch)) ?? (await revParse(repoRoot, 'HEAD'));
  await runGit(repoRoot, ['branch', INTEGRATION_BRANCH, baseSha]);
  return baseSha;
}

export async function createShardWorktree(
  repoPath: string,
  shardId: string,
  options: CreateWorktreeOptions = {},
): Promise<ShardWorktreeHandle> {
  const repoRoot = await resolveGitRepoRoot(repoPath);
  const slug = shardSlug(shardId);
  await ensureGitExclude(repoRoot);
  const baseSha = await ensureIntegrationBranch(repoRoot, options.baseBranch);

  const worktreeRoot = resolve(repoRoot, WORKTREE_DIR);
  await assertNotSymlinkIfExists(worktreeRoot);
  await mkdir(worktreeRoot, { recursive: true });

  const worktreePath = resolve(worktreeRoot, slug);
  const branchName = `${SHARD_BRANCH_PREFIX}${slug}`;

  if (await pathExists(worktreePath)) {
    await removeShardWorktree(repoRoot, worktreePath, branchName);
  }

  await runGit(repoRoot, ['worktree', 'add', '-B', branchName, worktreePath, baseSha]);
  const canonicalWorktree = await realpath(worktreePath);
  const gitDir = resolve(canonicalWorktree, (await runGit(canonicalWorktree, ['rev-parse', '--git-dir'])).stdout.trim());
  const owner: OwnershipRecord = {
    repoRoot,
    shardId,
    slug,
    branchName,
    worktreePath: canonicalWorktree,
    baseSha,
  };
  await writeFile(join(gitDir, OWNER_FILE), JSON.stringify(owner, null, 2) + '\n', 'utf8');
  await linkNodeModulesIfPresent(repoRoot, canonicalWorktree);

  return { repoRoot, shardId, slug, worktreePath: canonicalWorktree, branchName, baseSha };
}

export async function inspectCandidateSnapshot(
  handle: ShardWorktreeHandle,
): Promise<CandidateSnapshot> {
  await assertWorktreeHeadMatchesHandle(handle);

  const status = await runGit(handle.worktreePath, ['status', '--porcelain=v1', '-z', '-uall']);
  const entries = parsePorcelainStatus(status.stdout);
  if (entries.length === 0) {
    throw new WorktreeError('UNSAFE_PATCH', 'No candidate changes found in worktree');
  }

  const candidateFiles: CandidateSnapshotEntry[] = [];
  for (const entry of entries) {
    if (entry.indexStatus !== ' ' && entry.indexStatus !== '?') {
      throw new WorktreeError('UNSAFE_PATCH', `Pre-staged index changes are not permitted: ${entry.path}`);
    }
    if (entry.worktreeStatus === 'D') {
      throw new WorktreeError('UNSAFE_PATCH', `Test file deletion is not permitted: ${entry.path}`);
    }
    if (entry.originalPath !== undefined) {
      throw new WorktreeError('UNSAFE_PATCH', `Renames/copies are not permitted: ${entry.path}`);
    }
    if (!isAllowedTestPath(entry.path)) {
      throw new WorktreeError('UNSAFE_PATCH', `Disallowed file change outside test scope: ${entry.path}`);
    }

    const fullPath = resolve(handle.worktreePath, entry.path);
    if (!isWithin(handle.worktreePath, fullPath)) {
      throw new WorktreeError('UNSAFE_PATCH', `Path escapes worktree: ${entry.path}`);
    }
    const linkStat = await lstat(fullPath);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      throw new WorktreeError('UNSAFE_PATCH', `Candidate file must be a regular file: ${entry.path}`);
    }
    if (await isGitSymlink(handle.worktreePath, entry.path)) {
      throw new WorktreeError('UNSAFE_PATCH', `Git symlink entries are not permitted: ${entry.path}`);
    }
    const mode = (linkStat.mode & 0o111) !== 0 ? '100755' : '100644';
    const content = await readFile(fullPath);
    candidateFiles.push({ path: entry.path, mode, content });
  }

  candidateFiles.sort((left, right) => compareText(left.path, right.path));
  const diffHash = hashCandidateFiles(handle.baseSha, candidateFiles);
  return {
    files: candidateFiles.map(file => file.path),
    entries: candidateFiles,
    diffHash,
  };
}

export async function inspectCandidatePatch(
  handle: ShardWorktreeHandle,
): Promise<CandidatePatchInspection> {
  const { files, diffHash } = await inspectCandidateSnapshot(handle);
  return { files, diffHash };
}

export async function computeCandidateDiffHash(handle: ShardWorktreeHandle): Promise<string> {
  return (await inspectCandidatePatch(handle)).diffHash;
}

export async function isWorktreeClean(worktreePath: string): Promise<boolean> {
  const status = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '-uall']);
  return status.stdout.length === 0;
}

export async function prepareCandidateCommit(
  handle: ShardWorktreeHandle,
  options: {
    expectedDiffHash?: string;
    expectedFiles?: readonly string[];
    commitMessage?: string;
  } = {},
): Promise<PreparedCandidateCommit> {
  const snapshot = await inspectCandidateSnapshot(handle);
  if (options.expectedDiffHash !== undefined && snapshot.diffHash !== options.expectedDiffHash) {
    throw new WorktreeError(
      'EVIDENCE_MISMATCH',
      `Candidate diffHash ${snapshot.diffHash} does not match expected ${options.expectedDiffHash}`,
    );
  }
  if (options.expectedFiles !== undefined) {
    const expected = [...options.expectedFiles].sort(compareText);
    if (
      snapshot.files.length !== expected.length ||
      snapshot.files.some((file, idx) => file !== expected[idx])
    ) {
      throw new WorktreeError(
        'UNSAFE_PATCH',
        `Candidate modified unexpected files: ${snapshot.files.join(', ')}`,
      );
    }
  }
  const message = options.commitMessage ?? `test(nightshift): candidate patch for ${handle.shardId}`;
  const commitSha = await createVerifiedTreeCommit(handle, snapshot.entries, message);
  const treeSha = await revParse(handle.repoRoot, `${commitSha}^{tree}`);
  return {
    commitSha,
    treeSha,
    baseSha: handle.baseSha,
    diffHash: snapshot.diffHash,
    files: snapshot.files,
    entries: snapshot.entries,
  };
}

export async function verifyPreparedCandidateCommit(
  handle: ShardWorktreeHandle,
  prepared: {
    commitSha: string;
    treeSha?: string;
    diffHash: string;
    expectedFiles?: readonly string[];
  },
): Promise<{ snapshot: CandidateSnapshot; treeSha: string }> {
  const snapshot = await inspectCandidateSnapshot(handle);
  if (snapshot.diffHash !== prepared.diffHash) {
    throw new WorktreeError(
      'EVIDENCE_MISMATCH',
      `Verification evidence diffHash ${prepared.diffHash} does not match candidate ${snapshot.diffHash}`,
    );
  }
  if (prepared.expectedFiles !== undefined) {
    const expected = [...prepared.expectedFiles].sort(compareText);
    if (
      snapshot.files.length !== expected.length ||
      snapshot.files.some((file, idx) => file !== expected[idx])
    ) {
      throw new WorktreeError(
        'UNSAFE_PATCH',
        `Candidate modified unexpected files: ${snapshot.files.join(', ')}`,
      );
    }
  }
  const treeSha = await verifyCommitMatchesEntries(
    handle.repoRoot,
    handle.baseSha,
    prepared.commitSha,
    snapshot.entries,
    prepared.treeSha,
  );
  return { snapshot, treeSha };
}

async function verifyCommitMatchesEntries(
  repoRoot: string,
  baseSha: string,
  commitSha: string,
  expectedEntries: ReadonlyArray<CandidateSnapshotEntry>,
  expectedTreeSha?: string,
): Promise<string> {
  const parents = (await runGit(repoRoot, ['rev-list', '--parents', '-n', '1', commitSha]))
    .stdout.trim().split(/\s+/);
  if (parents.length !== 2 || parents[0] !== commitSha || parents[1] !== baseSha) {
    throw new WorktreeError('GIT_FAILED', `Commit ${commitSha} is not a sole-parent child of ${baseSha}`);
  }
  const actualTreeSha = await revParse(repoRoot, `${commitSha}^{tree}`);
  if (expectedTreeSha !== undefined && actualTreeSha !== expectedTreeSha) {
    throw new WorktreeError('GIT_FAILED', `Commit ${commitSha} tree ${actualTreeSha} does not match ${expectedTreeSha}`);
  }

  const { stdout: rawDiff } = await runGit(repoRoot, [
    'diff-tree',
    '--no-commit-id',
    '-r',
    '--raw',
    '-z',
    baseSha,
    commitSha,
  ]);
  const tokens = rawDiff.split('\0').filter(Boolean);
  const commitEntries: CandidateSnapshotEntry[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const filePath = tokens[i + 1];
    if (!meta || !filePath) {
      throw new WorktreeError('UNSAFE_PATCH', `Malformed diff-tree entry for commit ${commitSha}`);
    }
    const parts = meta.replace(/^:/, '').split(/\s+/);
    const newMode = parts[1];
    const newSha = parts[3];
    const status = parts[4];
    if ((status !== 'A' && status !== 'M') || (newMode !== '100644' && newMode !== '100755') || !newSha) {
      throw new WorktreeError('UNSAFE_PATCH', `Commit ${commitSha} contains invalid entry (${meta})`);
    }
    const content = await runGitBuffer(repoRoot, ['cat-file', 'blob', newSha]);
    commitEntries.push({ path: filePath, mode: newMode, content });
  }
  commitEntries.sort((left, right) => compareText(left.path, right.path));
  const sortedExpected = [...expectedEntries].sort((left, right) => compareText(left.path, right.path));
  if (hashCandidateFiles(baseSha, commitEntries) !== hashCandidateFiles(baseSha, sortedExpected)) {
    throw new WorktreeError('EVIDENCE_MISMATCH', `Commit ${commitSha} tree contents do not match candidate snapshot`);
  }
  return actualTreeSha;
}

export async function promoteVerifiedPatch(
  handle: ShardWorktreeHandle,
  evidence: VerificationEvidence,
  commitMessage?: string,
): Promise<PromotionResult> {
  assertVerificationEvidence(evidence);
  let snapshot: CandidateSnapshot;
  let commitSha: string;

  if (evidence.candidateCommitSha) {
    const verified = await verifyPreparedCandidateCommit(handle, {
      commitSha: evidence.candidateCommitSha,
      treeSha: evidence.candidateTreeSha,
      diffHash: evidence.diffHash,
    });
    snapshot = verified.snapshot;
    commitSha = evidence.candidateCommitSha;
  } else {
    snapshot = await inspectCandidateSnapshot(handle);
    if (evidence.diffHash !== snapshot.diffHash) {
      throw new WorktreeError(
        'EVIDENCE_MISMATCH',
        `Verification evidence diffHash ${evidence.diffHash} does not match candidate ${snapshot.diffHash}`,
      );
    }
    const message = commitMessage ?? `test(nightshift): kill ${evidence.mutation.killedMutants.length} surviving mutants in ${handle.shardId}`;
    commitSha = await createVerifiedTreeCommit(handle, snapshot.entries, message);
  }

  const currentSha = await getBranchSha(handle.repoRoot, INTEGRATION_BRANCH);
  if (currentSha !== handle.baseSha) {
    throw new WorktreeError(
      'BRANCH_DIVERGED',
      `Integration branch ${INTEGRATION_BRANCH} moved from ${handle.baseSha} to ${currentSha ?? 'missing'}`,
    );
  }

  try {
    await runGit(handle.repoRoot, [
      'update-ref',
      `refs/heads/${INTEGRATION_BRANCH}`,
      commitSha,
      handle.baseSha,
    ]);
  } catch (error) {
    throw new WorktreeError(
      'BRANCH_DIVERGED',
      `Failed atomic promotion to ${INTEGRATION_BRANCH}; integration branch diverged`,
      { cause: error },
    );
  }

  return {
    commitSha,
    branch: INTEGRATION_BRANCH,
    files: snapshot.files,
    diffHash: snapshot.diffHash,
  };
}

export type IntentCommitVerification =
  | { status: 'matched'; commitSha: string }
  | { status: 'at_base' }
  | { status: 'diverged'; reason: string };

export async function verifyPromotedCommitMatchesIntent(
  repoPath: string,
  intent: {
    baseSha: string;
    diffHash: string;
    expectedTestPath: string;
    candidateCommitSha?: string;
    candidateTreeSha?: string;
  },
): Promise<IntentCommitVerification> {
  const repoRoot = await resolveGitRepoRoot(repoPath);
  const branchHead = await getBranchSha(repoRoot, INTEGRATION_BRANCH);
  if (!branchHead || branchHead === intent.baseSha) {
    return { status: 'at_base' };
  }

  try {
    await runGit(repoRoot, ['merge-base', '--is-ancestor', intent.baseSha, branchHead]);
  } catch {
    return { status: 'diverged', reason: `Integration branch ${INTEGRATION_BRANCH} (${branchHead}) does not descend from base ${intent.baseSha}` };
  }

  const revList = (await runGit(repoRoot, ['rev-list', '--first-parent', '--reverse', `${intent.baseSha}..${branchHead}`]))
    .stdout.trim().split('\n').filter(Boolean);
  const candidateCommit = revList[0];
  if (!candidateCommit) {
    return { status: 'diverged', reason: `No first-parent commit found between ${intent.baseSha} and ${branchHead}` };
  }
  if (intent.candidateCommitSha && candidateCommit !== intent.candidateCommitSha) {
    return {
      status: 'diverged',
      reason: `Promoted commit ${candidateCommit} does not match prepared candidateCommitSha ${intent.candidateCommitSha}`,
    };
  }
  if (intent.candidateTreeSha) {
    const actualTree = await revParse(repoRoot, `${candidateCommit}^{tree}`);
    if (actualTree !== intent.candidateTreeSha) {
      return {
        status: 'diverged',
        reason: `Promoted commit ${candidateCommit} tree ${actualTree} does not match ${intent.candidateTreeSha}`,
      };
    }
  }

  const parents = (await runGit(repoRoot, ['rev-list', '--parents', '-n', '1', candidateCommit]))
    .stdout.trim().split(/\s+/);
  if (parents.length !== 2 || parents[0] !== candidateCommit || parents[1] !== intent.baseSha) {
    return { status: 'diverged', reason: `Commit ${candidateCommit} is not a sole-parent child of ${intent.baseSha}` };
  }

  const { stdout: rawDiff } = await runGit(repoRoot, [
    'diff-tree',
    '--no-commit-id',
    '-r',
    '--raw',
    '-z',
    intent.baseSha,
    candidateCommit,
  ]);
  const tokens = rawDiff.split('\0').filter(Boolean);
  const entries: CandidateSnapshotEntry[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const filePath = tokens[i + 1];
    if (!meta || !filePath) {
      return { status: 'diverged', reason: `Malformed diff-tree entry for commit ${candidateCommit}` };
    }
    const parts = meta.replace(/^:/, '').split(/\s+/);
    const newMode = parts[1];
    const newSha = parts[3];
    const status = parts[4];
    if ((status !== 'A' && status !== 'M') || (newMode !== '100644' && newMode !== '100755') || !newSha) {
      return { status: 'diverged', reason: `Commit ${candidateCommit} contains non-additive or invalid mode entry (${meta})` };
    }
    if (!isAllowedTestPath(filePath) || filePath !== intent.expectedTestPath) {
      return { status: 'diverged', reason: `Commit ${candidateCommit} modified ${filePath}, expected ${intent.expectedTestPath}` };
    }
    const content = await runGitBuffer(repoRoot, ['cat-file', 'blob', newSha]);
    entries.push({ path: filePath, mode: newMode, content });
  }

  if (entries.length !== 1) {
    return { status: 'diverged', reason: `Commit ${candidateCommit} changed ${entries.length} files, expected 1` };
  }

  entries.sort((left, right) => compareText(left.path, right.path));
  const actualHash = hashCandidateFiles(intent.baseSha, entries);
  if (actualHash !== intent.diffHash) {
    return {
      status: 'diverged',
      reason: `Commit ${candidateCommit} snapshot hash ${actualHash} does not match promotionIntent ${intent.diffHash}`,
    };
  }

  return { status: 'matched', commitSha: candidateCommit };
}

export async function removeShardWorktree(
  repoPath: string,
  worktreePath: string,
  branchName?: string,
): Promise<void> {
  const repoRoot = await resolveGitRepoRoot(repoPath);
  const worktreeRoot = resolve(repoRoot, WORKTREE_DIR);
  await assertNotSymlinkIfExists(repoRoot);
  await assertNotSymlinkIfExists(worktreeRoot);

  const resolvedTarget = resolve(worktreePath);
  if (dirname(resolvedTarget) !== worktreeRoot || basename(resolvedTarget).length === 0) {
    throw new WorktreeError(
      'OWNERSHIP_ERROR',
      `Refusing to remove non-direct child outside ${WORKTREE_DIR}: ${worktreePath}`,
    );
  }
  await assertNotSymlinkIfExists(resolvedTarget);

  const canonicalWorktreeRoot = await realpath(worktreeRoot);
  const canonicalTarget = await realpath(resolvedTarget);
  if (dirname(canonicalTarget) !== canonicalWorktreeRoot) {
    throw new WorktreeError(
      'OWNERSHIP_ERROR',
      `Canonical path escapes ${WORKTREE_DIR}: ${worktreePath}`,
    );
  }

  const registered = await findRegisteredWorktree(repoRoot, canonicalTarget);
  if (!registered) {
    throw new WorktreeError('OWNERSHIP_ERROR', `Directory is not a registered Git worktree: ${worktreePath}`);
  }
  if (registered.locked) {
    throw new WorktreeError('OWNERSHIP_ERROR', `Refusing to remove locked worktree: ${worktreePath}`);
  }

  const registeredBranch = registered.branch?.startsWith('refs/heads/')
    ? registered.branch.slice('refs/heads/'.length)
    : undefined;
  if (!registeredBranch || !registeredBranch.startsWith(SHARD_BRANCH_PREFIX)) {
    throw new WorktreeError(
      'OWNERSHIP_ERROR',
      `Worktree branch ${registered.branch ?? '(detached)'} is not an owned shard branch`,
    );
  }
  if (branchName !== undefined && branchName !== registeredBranch) {
    throw new WorktreeError(
      'OWNERSHIP_ERROR',
      `Expected shard branch ${branchName}, found ${registeredBranch}`,
    );
  }

  const owner = await readOwnershipRecord(canonicalTarget);
  if (!owner || owner.repoRoot !== repoRoot || owner.worktreePath !== canonicalTarget ||
      owner.branchName !== registeredBranch) {
    throw new WorktreeError('OWNERSHIP_ERROR', `Missing or mismatched ownership evidence for ${worktreePath}`);
  }

  const branchTip = await getBranchSha(repoRoot, owner.branchName);
  if (branchTip !== owner.baseSha) {
    throw new WorktreeError(
      'OWNERSHIP_ERROR',
      `Refusing to delete drifted scratch branch ${owner.branchName} (${branchTip ?? 'missing'} !== ${owner.baseSha})`,
    );
  }

  await runGit(repoRoot, ['worktree', 'remove', '--force', resolvedTarget]);
  await runGit(repoRoot, ['update-ref', '-d', `refs/heads/${owner.branchName}`, owner.baseSha]);
}

async function assertWorktreeHeadMatchesHandle(handle: ShardWorktreeHandle): Promise<void> {
  const registered = await findRegisteredWorktree(handle.repoRoot, await realpath(handle.worktreePath));
  if (!registered) {
    throw new WorktreeError('OWNERSHIP_ERROR', `Worktree is not registered: ${handle.worktreePath}`);
  }
  if (registered.branch !== `refs/heads/${handle.branchName}`) {
    throw new WorktreeError(
      'OWNERSHIP_ERROR',
      `Worktree switched branch to ${registered.branch ?? '(detached)'}; expected refs/heads/${handle.branchName}`,
    );
  }
  const headSha = await revParse(handle.worktreePath, 'HEAD');
  if (headSha !== handle.baseSha) {
    throw new WorktreeError(
      'UNSAFE_PATCH',
      `Worktree HEAD ${headSha} does not match expected baseSha ${handle.baseSha}`,
    );
  }
}

export async function createVerifiedTreeCommit(
  handle: ShardWorktreeHandle,
  entries: ReadonlyArray<CandidateSnapshotEntry>,
  message: string,
): Promise<string> {
  const tempIndexDir = await mkdtemp(join(tmpdir(), 'nightshift-index-'));
  const tempIndexPath = join(tempIndexDir, 'index');
  const gitEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
  const expectedFiles = entries.map(entry => entry.path).sort(compareText);

  try {
    await runGit(handle.repoRoot, ['read-tree', handle.baseSha], gitEnv);
    for (const entry of entries) {
      const { stdout: blobOut } = await runGit(
        handle.repoRoot,
        ['hash-object', '-w', '--stdin'],
        gitEnv,
        entry.content,
      );
      const blobSha = blobOut.trim();
      await runGit(
        handle.repoRoot,
        ['update-index', '--add', '--cacheinfo', `${entry.mode},${blobSha},${entry.path}`],
        gitEnv,
      );
    }

    const treeSha = (await runGit(handle.repoRoot, ['write-tree'], gitEnv)).stdout.trim();
    const diffNames = (await runGit(handle.repoRoot, ['diff-tree', '-r', '--name-only', '--no-commit-id', handle.baseSha, treeSha], gitEnv))
      .stdout.trim().split('\n').filter(Boolean).sort(compareText);
    if (diffNames.length !== expectedFiles.length || diffNames.some((name, index) => name !== expectedFiles[index])) {
      throw new WorktreeError('UNSAFE_PATCH', 'Verified Git tree does not match candidate file list');
    }

    const commitSha = (await runGit(
      handle.repoRoot,
      ['commit-tree', treeSha, '-p', handle.baseSha, '-m', message],
      gitEnv,
    )).stdout.trim();

    const parents = (await runGit(handle.repoRoot, ['rev-list', '--parents', '-n', '1', commitSha]))
      .stdout.trim().split(' ');
    if (parents.length !== 2 || parents[0] !== commitSha || parents[1] !== handle.baseSha) {
      throw new WorktreeError('GIT_FAILED', 'Constructed commit failed sole-parent verification');
    }
    const verifiedTree = await revParse(handle.repoRoot, `${commitSha}^{tree}`);
    if (verifiedTree !== treeSha) {
      throw new WorktreeError('GIT_FAILED', 'Constructed commit tree mismatch');
    }
    return commitSha;
  } finally {
    await rm(tempIndexDir, { recursive: true, force: true });
  }
}

export async function listRegisteredWorktrees(repoRoot: string): Promise<GitWorktreeEntry[]> {
  const { stdout } = await runGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  const tokens = stdout.split('\0');
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | undefined;

  for (const token of tokens) {
    if (token === '') {
      if (current) entries.push(current);
      current = undefined;
      continue;
    }
    if (token.startsWith('worktree ')) {
      current = { path: token.slice('worktree '.length), locked: false };
    } else if (current && token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length);
    } else if (current && token.startsWith('branch ')) {
      current.branch = token.slice('branch '.length);
    } else if (current && (token === 'locked' || token.startsWith('locked '))) {
      current.locked = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

async function findRegisteredWorktree(
  repoRoot: string,
  canonicalTarget: string,
): Promise<GitWorktreeEntry | undefined> {
  const entries = await listRegisteredWorktrees(repoRoot);

  for (const entry of entries) {
    try {
      if ((await realpath(entry.path)) === canonicalTarget) return entry;
    } catch {
      // Ignore missing worktree paths when matching canonicalTarget.
    }
  }
  return undefined;
}

export async function readOwnershipRecord(worktreePath: string): Promise<OwnershipRecord | undefined> {
  try {
    const gitDir = resolve(worktreePath, (await runGit(worktreePath, ['rev-parse', '--git-dir'])).stdout.trim());
    const raw = await readFile(join(gitDir, OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw) as Partial<OwnershipRecord>;
    if (typeof parsed.repoRoot === 'string' && typeof parsed.shardId === 'string' &&
        typeof parsed.slug === 'string' && typeof parsed.branchName === 'string' &&
        typeof parsed.worktreePath === 'string' && typeof parsed.baseSha === 'string') {
      return parsed as OwnershipRecord;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function assertVerificationEvidence(evidence: VerificationEvidence): void {
  if (!evidence || typeof evidence !== 'object') {
    throw new WorktreeError('MISSING_EVIDENCE', 'Verification evidence is required');
  }
  if (typeof evidence.diffHash !== 'string' || evidence.diffHash.length === 0) {
    throw new WorktreeError('MISSING_EVIDENCE', 'Verification evidence must include diffHash');
  }
  if (!evidence.vitest?.passed) {
    throw new WorktreeError('MISSING_EVIDENCE', 'Vitest verification evidence must pass');
  }
  if (!Array.isArray(evidence.mutation?.killedMutants) || evidence.mutation.killedMutants.length === 0) {
    throw new WorktreeError('MISSING_EVIDENCE', 'Mutation verification evidence must confirm killed mutants');
  }
  if (!evidence.qualityGate?.passed) {
    throw new WorktreeError('MISSING_EVIDENCE', 'Quality gate verification evidence must pass');
  }
}

function isAllowedTestPath(filePath: string): boolean {
  if (!filePath || filePath.includes('\0') || filePath.includes('\\') ||
      filePath.startsWith('/') || filePath.split('/').includes('..')) {
    return false;
  }
  if (filePath === 'node_modules' || filePath.startsWith('node_modules/')) return false;
  return TEST_FILE_PATTERN.test(filePath);
}

interface PorcelainEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  originalPath?: string;
}

function parsePorcelainStatus(stdout: string): PorcelainEntry[] {
  const tokens = stdout.split('\0');
  const entries: PorcelainEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const indexStatus = token[0];
    const worktreeStatus = token[1];
    const path = token.slice(3);
    let originalPath: string | undefined;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      originalPath = tokens[index + 1];
      index += 1;
    }
    entries.push({ indexStatus, worktreeStatus, path, originalPath });
  }
  return entries;
}

function hashCandidateFiles(
  baseSha: string,
  files: ReadonlyArray<{ path: string; mode: string; content: Buffer }>,
): string {
  const hash = createHash('sha256');
  hash.update(baseSha);
  hash.update('\0');
  for (const file of files) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.mode);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function isGitSymlink(worktreePath: string, filePath: string): Promise<boolean> {
  const { stdout } = await runGit(worktreePath, ['ls-files', '-s', '--', filePath]);
  return stdout.trim().startsWith('120000 ');
}

async function linkNodeModulesIfPresent(repoRoot: string, worktreePath: string): Promise<void> {
  const sourceNodeModules = join(repoRoot, 'node_modules');
  const targetNodeModules = join(worktreePath, 'node_modules');
  if (!(await pathExists(sourceNodeModules)) || (await pathExists(targetNodeModules))) return;
  try {
    await runGit(worktreePath, ['check-ignore', '-q', 'node_modules']);
    await symlink(sourceNodeModules, targetNodeModules, 'dir');
  } catch {
    // Skip symlinking node_modules if it is not ignored by the target repository.
  }
}

export async function resolveGitRepoRoot(repoPath: string): Promise<string> {
  if (!repoPath || repoPath.includes('\0')) {
    throw new WorktreeError('INVALID_PATH', 'repoPath must be a non-empty valid path');
  }
  const resolved = await realpath(resolve(repoPath));
  const { stdout } = await runGit(resolved, ['rev-parse', '--show-toplevel']);
  return realpath(stdout.trim());
}

export async function getBranchSha(repoRoot: string, branchName: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function revParse(cwd: string, ref: string): Promise<string> {
  const { stdout } = await runGit(cwd, ['rev-parse', ref]);
  return stdout.trim();
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new WorktreeError('OWNERSHIP_ERROR', `Symlink boundary violation at ${targetPath}`);
    }
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function runGitBuffer(cwd: string, args: readonly string[]): Promise<Buffer> {
  let gitBin: string;
  try {
    gitBin = await requireExecutableOnPath('git');
  } catch (error) {
    throw new WorktreeError(
      'GIT_FAILED',
      `git ${args[0]} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(gitBin, [...args], {
      cwd,
      shell: false,
      encoding: 'buffer',
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const message = (stderr ? stderr.toString('utf8').trim() : '') || error.message;
        rejectPromise(new WorktreeError('GIT_FAILED', `git ${args[0]} failed: ${message}`, { cause: error }));
        return;
      }
      resolvePromise(stdout);
    });
  });
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  stdin?: Buffer,
): Promise<{ stdout: string; stderr: string }> {
  let gitBin: string;
  try {
    gitBin = await requireExecutableOnPath('git', env ?? process.env);
  } catch (error) {
    throw new WorktreeError(
      'GIT_FAILED',
      `git ${args[0]} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(gitBin, [...args], {
      cwd,
      env,
      shell: false,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const message = stderr.trim() || error.message;
        rejectPromise(new WorktreeError('GIT_FAILED', `git ${args[0]} failed: ${message}`, { cause: error }));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
    if (stdin !== undefined) {
      child.stdin?.end(stdin);
    }
  });
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
