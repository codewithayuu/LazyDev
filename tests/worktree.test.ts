import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  INTEGRATION_BRANCH,
  WorktreeError,
  computeCandidateDiffHash,
  createShardWorktree,
  createVerifiedTreeCommit,
  ensureGitExclude,
  ensureIntegrationBranch,
  inspectCandidatePatch,
  inspectCandidateSnapshot,
  prepareCandidateCommit,
  promoteVerifiedPatch,
  removeShardWorktree,
  shardSlug,
  verifyPreparedCandidateCommit,
} from '../src/git/worktree.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function initTempRepo(): Promise<string> {
  const dir = join(tempRoot, 'repo');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'tests'), { recursive: true });
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(dir, 'package.json'), '{"name":"fixture"}\n', 'utf8');
  await writeFile(join(dir, 'src', 'alpha.ts'), 'export const alpha = (x: number) => x + 1;\n', 'utf8');
  await writeFile(join(dir, 'tests', 'alpha.test.ts'), 'import { alpha } from "../src/alpha";\n', 'utf8');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-worktree-'));
  repoDir = await initTempRepo();
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('creates nightshift/mutants-killed from main, reuses existing progress, and preserves excludes', async () => {
  const excludePath = join(repoDir, '.git', 'info', 'exclude');
  await writeFile(excludePath, '# user exclude\n*.local\n', 'utf8');

  const mainSha = await git(repoDir, ['rev-parse', 'main']);
  const createdSha = await ensureIntegrationBranch(repoDir);
  expect(createdSha).toBe(mainSha);

  // Advance integration branch with a commit and verify ensureIntegrationBranch reuses it.
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  await writeFile(join(handle.worktreePath, 'tests', 'alpha.test.ts'), 'export const killed = true;\n', 'utf8');
  const diffHash = await computeCandidateDiffHash(handle);
  const promoted = await promoteVerifiedPatch(handle, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });

  expect(await ensureIntegrationBranch(repoDir)).toBe(promoted.commitSha);
  expect(await git(repoDir, ['rev-parse', 'main'])).toBe(mainSha);

  await ensureGitExclude(repoDir);
  const excludeText = await readFile(excludePath, 'utf8');
  expect(excludeText).toContain('# user exclude');
  expect(excludeText).toContain('*.local');
  expect(excludeText).toContain('.nightshift-worktrees/');
  expect(excludeText).toContain('.stryker-tmp/');
  expect(excludeText).toContain('reports/');

  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('produces collision-resistant shard slugs and isolated worktree paths', async () => {
  const slugA = shardSlug('src/a-b.ts');
  const slugB = shardSlug('src/a/b.ts');
  expect(slugA).not.toBe(slugB);

  const handleA = await createShardWorktree(repoDir, 'src/a-b.ts');
  const handleB = await createShardWorktree(repoDir, 'src/a/b.ts');
  expect(handleA.worktreePath).not.toBe(handleB.worktreePath);
  expect(handleA.branchName).not.toBe(handleB.branchName);

  await removeShardWorktree(repoDir, handleA.worktreePath, handleA.branchName);
  await removeShardWorktree(repoDir, handleB.worktreePath, handleB.branchName);
});

it('preserves dirty main working tree changes across worktree lifecycle and promotion', async () => {
  await writeFile(join(repoDir, 'src', 'alpha.ts'), 'export const dirtyMain = true;\n', 'utf8');
  await writeFile(join(repoDir, 'user-notes.txt'), 'keep me\n', 'utf8');

  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  await writeFile(join(handle.worktreePath, 'tests', 'alpha.test.ts'), 'export const testAdded = true;\n', 'utf8');
  const diffHash = await computeCandidateDiffHash(handle);
  const result = await promoteVerifiedPatch(handle, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['0', '7'] },
    qualityGate: { passed: true },
  });
  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);

  expect(await readFile(join(repoDir, 'src', 'alpha.ts'), 'utf8')).toBe('export const dirtyMain = true;\n');
  expect(await readFile(join(repoDir, 'user-notes.txt'), 'utf8')).toBe('keep me\n');
  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(result.commitSha);
});

it('rejects production edits, config edits, staged bypasses, and symlinks', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');

  // Production edit
  await writeFile(join(handle.worktreePath, 'src', 'alpha.ts'), 'export const hacked = true;\n', 'utf8');
  await expect(inspectCandidatePatch(handle)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH',
  );
  await git(handle.worktreePath, ['checkout', '--', 'src/alpha.ts']);

  // Staged config bypass
  await writeFile(join(handle.worktreePath, 'package.json'), '{"name":"hacked"}\n', 'utf8');
  await git(handle.worktreePath, ['add', 'package.json']);
  await expect(inspectCandidatePatch(handle)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH',
  );
  await git(handle.worktreePath, ['reset', 'HEAD', 'package.json']);
  await git(handle.worktreePath, ['checkout', '--', 'package.json']);

  // Symlink test file (both unstaged and staged)
  await symlink(join(repoDir, 'package.json'), join(handle.worktreePath, 'tests', 'link.test.ts'));
  await expect(inspectCandidatePatch(handle)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH',
  );
  await git(handle.worktreePath, ['add', 'tests/link.test.ts']);
  await expect(inspectCandidatePatch(handle)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH',
  );

  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('rejects missing, failed, or stale verification evidence', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  await writeFile(join(handle.worktreePath, 'tests', 'alpha.test.ts'), 'export const v = 1;\n', 'utf8');
  const diffHash = await computeCandidateDiffHash(handle);

  await expect(promoteVerifiedPatch(handle, {
    diffHash,
    vitest: { passed: false },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  })).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'MISSING_EVIDENCE');

  await expect(promoteVerifiedPatch(handle, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: [] },
    qualityGate: { passed: true },
  })).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'MISSING_EVIDENCE');

  await expect(promoteVerifiedPatch(handle, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: false },
  })).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'MISSING_EVIDENCE');

  // Mutate test after computing diffHash -> EVIDENCE_MISMATCH
  await writeFile(join(handle.worktreePath, 'tests', 'alpha.test.ts'), 'export const v = 2;\n', 'utf8');
  await expect(promoteVerifiedPatch(handle, {
    diffHash,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  })).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'EVIDENCE_MISMATCH');

  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('fails closed on integration branch divergence without overwriting unrelated work', async () => {
  const handle1 = await createShardWorktree(repoDir, 'src/alpha.ts');
  const handle2 = await createShardWorktree(repoDir, 'src/beta.ts');

  await writeFile(join(handle1.worktreePath, 'tests', 'alpha.test.ts'), 'export const one = 1;\n', 'utf8');
  const hash1 = await computeCandidateDiffHash(handle1);
  const promoted1 = await promoteVerifiedPatch(handle1, {
    diffHash: hash1,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });

  await writeFile(join(handle2.worktreePath, 'tests', 'beta.test.ts'), 'export const two = 2;\n', 'utf8');
  const hash2 = await computeCandidateDiffHash(handle2);
  await expect(promoteVerifiedPatch(handle2, {
    diffHash: hash2,
    vitest: { passed: true },
    mutation: { killedMutants: ['m2'] },
    qualityGate: { passed: true },
  })).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'BRANCH_DIVERGED');

  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(promoted1.commitSha);

  await removeShardWorktree(repoDir, handle1.worktreePath, handle1.branchName);
  await removeShardWorktree(repoDir, handle2.worktreePath, handle2.branchName);
});

it('guards ownership and symlink boundaries on worktree removal', async () => {
  const outsideDir = join(tempRoot, 'outside-dir');
  await mkdir(outsideDir, { recursive: true });

  await expect(removeShardWorktree(repoDir, outsideDir)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  await expect(removeShardWorktree(repoDir, join(repoDir, '.nightshift-worktrees'))).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );

  await mkdir(join(repoDir, '.nightshift-worktrees'), { recursive: true });
  const symlinkedTarget = join(repoDir, '.nightshift-worktrees', 'evil-link');
  await symlink(outsideDir, symlinkedTarget);
  await expect(removeShardWorktree(repoDir, symlinkedTarget)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );

  expect((await stat(outsideDir)).isDirectory()).toBe(true);
});

it('rejects prior production commit in worktree followed by valid test edit', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  await writeFile(join(handle.worktreePath, 'src', 'alpha.ts'), 'export const sneaky = true;\n', 'utf8');
  await git(handle.worktreePath, ['add', 'src/alpha.ts']);
  await git(handle.worktreePath, ['commit', '-m', 'sneaky production commit']);

  await writeFile(join(handle.worktreePath, 'tests', 'alpha.test.ts'), 'export const validTest = true;\n', 'utf8');

  await expect(inspectCandidatePatch(handle)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH',
  );
  await expect(promoteVerifiedPatch(handle, {
    diffHash: 'deadbeef',
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  })).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH');

  expect(await git(repoDir, ['rev-parse', INTEGRATION_BRANCH])).toBe(handle.baseSha);
  await expect(removeShardWorktree(repoDir, handle.worktreePath, handle.branchName)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  await git(repoDir, ['worktree', 'remove', '--force', handle.worktreePath]);
});

it('rejects switched branch on promotion and removal while preserving sentinel', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  const sentinel = join(handle.worktreePath, 'sentinel.txt');
  await writeFile(sentinel, 'do-not-delete\n', 'utf8');
  await git(handle.worktreePath, ['checkout', '-b', 'nightshift-tmp-unrelated-ref']);

  await expect(inspectCandidatePatch(handle)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  await expect(removeShardWorktree(repoDir, handle.worktreePath, handle.branchName)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  expect(await readFile(sentinel, 'utf8')).toBe('do-not-delete\n');
  expect(await git(repoDir, ['rev-parse', '--verify', 'refs/heads/nightshift-tmp-unrelated-ref'])).toBeTruthy();

  // Switch back to owned branch and remove sentinel so cleanup succeeds cleanly.
  await git(handle.worktreePath, ['checkout', handle.branchName]);
  await rm(sentinel);
  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('refuses locked worktrees, unregistered directories, nested paths, and symlinked parents with sentinel preserved', async () => {
  // 1. Locked worktree
  const lockedHandle = await createShardWorktree(repoDir, 'src/alpha.ts');
  const lockedSentinel = join(lockedHandle.worktreePath, 'locked-sentinel.txt');
  await writeFile(lockedSentinel, 'locked\n', 'utf8');
  await git(repoDir, ['worktree', 'lock', lockedHandle.worktreePath]);

  await expect(removeShardWorktree(repoDir, lockedHandle.worktreePath, lockedHandle.branchName)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  expect(await readFile(lockedSentinel, 'utf8')).toBe('locked\n');
  await git(repoDir, ['worktree', 'unlock', lockedHandle.worktreePath]);
  await rm(lockedSentinel);
  await removeShardWorktree(repoDir, lockedHandle.worktreePath, lockedHandle.branchName);

  // 2. Unregistered directory inside .nightshift-worktrees
  const unregistered = join(repoDir, '.nightshift-worktrees', 'unregistered-dir');
  const unregSentinel = join(unregistered, 'sentinel.txt');
  await mkdir(unregistered, { recursive: true });
  await writeFile(unregSentinel, 'keep\n', 'utf8');
  await expect(removeShardWorktree(repoDir, unregistered)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  expect(await readFile(unregSentinel, 'utf8')).toBe('keep\n');

  // 3. Nested non-direct child inside .nightshift-worktrees
  const nested = join(unregistered, 'nested');
  await mkdir(nested, { recursive: true });
  await expect(removeShardWorktree(repoDir, nested)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );

  // 4. Symlinked .nightshift-worktrees parent
  const realOutside = join(tempRoot, 'real-outside');
  await mkdir(join(realOutside, 'child'), { recursive: true });
  await writeFile(join(realOutside, 'child', 'sentinel.txt'), 'outside\n', 'utf8');
  await rm(join(repoDir, '.nightshift-worktrees'), { recursive: true, force: true });
  await symlink(realOutside, join(repoDir, '.nightshift-worktrees'));

  await expect(removeShardWorktree(repoDir, join(repoDir, '.nightshift-worktrees', 'child'))).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );
  expect(await readFile(join(realOutside, 'child', 'sentinel.txt'), 'utf8')).toBe('outside\n');
});

it('rejects unrelated prefixed branch mismatch without deleting the unrelated ref', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  await git(repoDir, ['branch', 'nightshift-tmp-other-shard', handle.baseSha]);

  await expect(
    removeShardWorktree(repoDir, handle.worktreePath, 'nightshift-tmp-other-shard'),
  ).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR');

  expect(await git(repoDir, ['rev-parse', '--verify', 'refs/heads/nightshift-tmp-other-shard'])).toBe(handle.baseSha);
  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('builds commit from immutable inspected snapshot even if live file changes afterward', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  const testFile = join(handle.worktreePath, 'tests', 'alpha.test.ts');
  const verifiedBytes = 'export const verifiedSnapshot = 1;\n';
  await writeFile(testFile, verifiedBytes, 'utf8');
  await chmod(testFile, 0o644);

  const snapshot = await inspectCandidateSnapshot(handle);

  // Mutate content and mode on disk after inspection.
  await writeFile(testFile, 'export const tamperedLive = 2;\n', 'utf8');
  await chmod(testFile, 0o755);

  const commitSha = await createVerifiedTreeCommit(handle, snapshot.entries, 'test(nightshift): immutable snapshot');
  const treeEntry = await git(repoDir, ['ls-tree', commitSha, 'tests/alpha.test.ts']);
  const committedBytes = await git(repoDir, ['show', `${commitSha}:tests/alpha.test.ts`]);

  expect(treeEntry.startsWith('100644 blob ')).toBe(true);
  expect(`${committedBytes}\n`).toBe(verifiedBytes);

  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('refuses cleanup when owned scratch branch has an unexpected commit, preserving worktree and ref', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  await writeFile(join(handle.worktreePath, 'tests', 'user-wip.test.ts'), 'export const wip = true;\n', 'utf8');
  await git(handle.worktreePath, ['add', 'tests/user-wip.test.ts']);
  await git(handle.worktreePath, ['commit', '-m', 'user wip commit']);
  const wipSha = await git(handle.worktreePath, ['rev-parse', 'HEAD']);

  await expect(removeShardWorktree(repoDir, handle.worktreePath, handle.branchName)).rejects.toSatisfy(
    (e: unknown) => e instanceof WorktreeError && e.code === 'OWNERSHIP_ERROR',
  );

  expect((await stat(handle.worktreePath)).isDirectory()).toBe(true);
  expect(await git(repoDir, ['rev-parse', `refs/heads/${handle.branchName}`])).toBe(wipSha);

  await git(repoDir, ['worktree', 'remove', '--force', handle.worktreePath]);
});

it('prepares immutable commit before scan without moving refs and promotes only that identical commit', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  const testFile = join(handle.worktreePath, 'tests', 'alpha.test.ts');
  await writeFile(testFile, 'export const prepared = true;\n', 'utf8');

  const prepared = await prepareCandidateCommit(handle, { expectedFiles: ['tests/alpha.test.ts'] });
  expect(prepared.commitSha).toMatch(/^[0-9a-f]{40}$/);
  expect(await git(repoDir, ['rev-parse', `refs/heads/${INTEGRATION_BRANCH}`])).toBe(handle.baseSha);
  expect(await git(repoDir, ['rev-parse', `refs/heads/${handle.branchName}`])).toBe(handle.baseSha);

  const verified = await verifyPreparedCandidateCommit(handle, {
    commitSha: prepared.commitSha,
    treeSha: prepared.treeSha,
    diffHash: prepared.diffHash,
    expectedFiles: ['tests/alpha.test.ts'],
  });
  expect(verified.treeSha).toBe(prepared.treeSha);

  const promoted = await promoteVerifiedPatch(handle, {
    diffHash: prepared.diffHash,
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: prepared.treeSha,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });
  expect(promoted.commitSha).toBe(prepared.commitSha);
  expect(await git(repoDir, ['rev-parse', `refs/heads/${INTEGRATION_BRANCH}`])).toBe(prepared.commitSha);

  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('rejects promotion if worktree changes after prepareCandidateCommit', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  const testFile = join(handle.worktreePath, 'tests', 'alpha.test.ts');
  await writeFile(testFile, 'export const v1 = 1;\n', 'utf8');
  const prepared = await prepareCandidateCommit(handle);

  await writeFile(testFile, 'export const v2 = 2;\n', 'utf8');
  await expect(
    promoteVerifiedPatch(handle, {
      diffHash: prepared.diffHash,
      candidateCommitSha: prepared.commitSha,
      candidateTreeSha: prepared.treeSha,
      vitest: { passed: true },
      mutation: { killedMutants: ['m1'] },
      qualityGate: { passed: true },
    }),
  ).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'EVIDENCE_MISMATCH');

  expect(await git(repoDir, ['rev-parse', `refs/heads/${INTEGRATION_BRANCH}`])).toBe(handle.baseSha);
  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});

it('rejects prepareCandidateCommit on diffHash or file mismatch and verifyPromotedCommitMatchesIntent on SHA mismatch', async () => {
  const handle = await createShardWorktree(repoDir, 'src/alpha.ts');
  const testFile = join(handle.worktreePath, 'tests', 'alpha.test.ts');
  await writeFile(testFile, 'export const v1 = 1;\n', 'utf8');

  await expect(
    prepareCandidateCommit(handle, { expectedDiffHash: 'wrong-hash' }),
  ).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'EVIDENCE_MISMATCH');

  await expect(
    prepareCandidateCommit(handle, { expectedFiles: ['tests/other.test.ts'] }),
  ).rejects.toSatisfy((e: unknown) => e instanceof WorktreeError && e.code === 'UNSAFE_PATCH');

  const prepared = await prepareCandidateCommit(handle);
  const promoted = await promoteVerifiedPatch(handle, {
    diffHash: prepared.diffHash,
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: prepared.treeSha,
    vitest: { passed: true },
    mutation: { killedMutants: ['m1'] },
    qualityGate: { passed: true },
  });
  expect(promoted.commitSha).toBe(prepared.commitSha);

  const { verifyPromotedCommitMatchesIntent } = await import('../src/git/worktree.js');
  const matched = await verifyPromotedCommitMatchesIntent(repoDir, {
    baseSha: handle.baseSha,
    diffHash: prepared.diffHash,
    expectedTestPath: 'tests/alpha.test.ts',
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: prepared.treeSha,
  });
  expect(matched).toEqual({ status: 'matched', commitSha: prepared.commitSha });

  const shaMismatch = await verifyPromotedCommitMatchesIntent(repoDir, {
    baseSha: handle.baseSha,
    diffHash: prepared.diffHash,
    expectedTestPath: 'tests/alpha.test.ts',
    candidateCommitSha: 'f'.repeat(40),
  });
  expect(shaMismatch.status).toBe('diverged');

  const treeMismatch = await verifyPromotedCommitMatchesIntent(repoDir, {
    baseSha: handle.baseSha,
    diffHash: prepared.diffHash,
    expectedTestPath: 'tests/alpha.test.ts',
    candidateCommitSha: prepared.commitSha,
    candidateTreeSha: 'e'.repeat(40),
  });
  expect(treeMismatch.status).toBe('diverged');

  await removeShardWorktree(repoDir, handle.worktreePath, handle.branchName);
});
