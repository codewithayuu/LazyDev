import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HoldoutBoundaryError,
  assertNoHoldoutLeak,
  assertRepairBoundaryNotHoldout,
  computeHoldoutSplitCounts,
  partitionAndPersistHoldout,
  readSealedHoldoutForEvaluator,
  sanitizeRepairText,
  verifySealedHoldoutIntegrity,
} from '../src/challenger/holdoutSplit.js';
import type { MutantCluster, ParsedMutant } from '../src/stryker/types.js';

function makeMutant(id: string, line: number, replacement: string): ParsedMutant {
  return {
    id,
    filePath: 'src/math.ts',
    mutatorName: 'ArithmeticOperator',
    replacement,
    original: '+',
    status: 'Survived',
    statusReason: undefined,
    location: {
      start: { line, column: 10 },
      end: { line, column: 11 },
    },
  };
}

function makeClusters(count: number): MutantCluster[] {
  const mutants: ParsedMutant[] = [];
  for (let i = 1; i <= count; i += 1) {
    mutants.push(makeMutant(`m-${i}`, i, `-${i}`));
  }
  return [{
    filePath: 'src/math.ts',
    startLine: 1,
    endLine: Math.max(1, count),
    mutants,
  }];
}

describe('holdoutSplit', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('computes honest split counts for small and standard sets', () => {
    expect(computeHoldoutSplitCounts(0)).toMatchObject({
      dev: 0,
      sealedValidation: 0,
      finalUnseen: 0,
      holdoutAdequate: false,
    });
    expect(computeHoldoutSplitCounts(1)).toMatchObject({
      dev: 1,
      sealedValidation: 0,
      finalUnseen: 0,
      holdoutAdequate: false,
    });
    expect(computeHoldoutSplitCounts(2)).toMatchObject({
      dev: 1,
      sealedValidation: 1,
      finalUnseen: 0,
      holdoutAdequate: false,
    });
    expect(computeHoldoutSplitCounts(3)).toMatchObject({
      dev: 2,
      sealedValidation: 1,
      finalUnseen: 0,
      holdoutAdequate: false,
    });
    const ten = computeHoldoutSplitCounts(10);
    expect(ten).toEqual({
      dev: 7,
      sealedValidation: 2,
      finalUnseen: 1,
      holdoutAdequate: true,
    });
    const twenty = computeHoldoutSplitCounts(20);
    expect(twenty.dev).toBe(14);
    expect(twenty.sealedValidation + twenty.finalUnseen).toBe(6);
    expect(twenty.finalUnseen).toBeGreaterThanOrEqual(1);
  });

  it('partitions deterministically by stable fingerprint regardless of input order and persists with 0700/0600', async () => {
    const root = await mkdtemp(join(tmpdir(), 'holdout-split-'));
    tempDirs.push(root);
    const repoPath = join(root, 'repo');
    const runsRoot = join(root, 'runs');

    const clustersA = makeClusters(10);
    const reversedMutants = [...clustersA[0]!.mutants].reverse();
    const clustersB: MutantCluster[] = [{ ...clustersA[0]!, mutants: reversedMutants }];

    const resA = await partitionAndPersistHoldout({
      runId: 'run-a',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: clustersA,
    });
    const resB = await partitionAndPersistHoldout({
      runId: 'run-b',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: clustersB,
    });

    const devIdsA = resA.devClusters.flatMap((c) => c.mutants.map((m) => m.id));
    const devIdsB = resB.devClusters.flatMap((c) => c.mutants.map((m) => m.id));
    expect(devIdsA).toEqual(devIdsB);
    expect(resA.counts).toEqual({
      total: 10,
      dev: 7,
      sealedValidation: 2,
      finalUnseen: 1,
      sealedTotal: 3,
    });

    const sealedDir = join(runsRoot, 'run-a', 'sealed_holdout');
    const dirStat = await lstat(sealedDir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    const manifestStat = await lstat(resA.manifestRef.path);
    expect(manifestStat.mode & 0o777).toBe(0o600);

    const verified = await verifySealedHoldoutIntegrity({
      runId: 'run-a',
      runsRoot,
      expectedManifestSha256: resA.manifestRef.sha256,
      expectedManifestBytes: resA.manifestRef.bytes,
    });
    expect(verified.shards['src/math.ts']?.finalUnseenCount).toBe(1);

    const evalData = await readSealedHoldoutForEvaluator({
      caller: 'M5_EVALUATOR',
      runId: 'run-a',
      runsRoot,
      expectedManifestSha256: resA.manifestRef.sha256,
    });
    const shardEval = evalData.shards['src/math.ts']!;
    const sealedIds = new Set([
      ...shardEval.sealedValidation.map((m) => m.id),
      ...shardEval.finalUnseen.map((m) => m.id),
    ]);
    expect(sealedIds.size).toBe(3);
    for (const devId of devIdsA) {
      expect(sealedIds.has(devId)).toBe(false);
    }
  });

  it('enforces M4/M5 boundary guards, workspace confinement, and resume integrity checks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'holdout-guard-'));
    tempDirs.push(root);
    const repoPath = join(root, 'repo');
    const runsRoot = join(root, 'runs');

    await expect(partitionAndPersistHoldout({
      runId: 'bad-loc',
      runsRoot: join(repoPath, '.nightshift-worktrees'),
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: makeClusters(5),
    })).rejects.toThrow(HoldoutBoundaryError);

    const split = await partitionAndPersistHoldout({
      runId: 'guard-run',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: makeClusters(5),
    });

    expect(() => assertRepairBoundaryNotHoldout('M4_REPAIR')).toThrow(HoldoutBoundaryError);
    await expect(readSealedHoldoutForEvaluator({
      caller: 'SURGEON',
      runId: 'guard-run',
      runsRoot,
    })).rejects.toThrow(HoldoutBoundaryError);

    // Tamper manifest and verify resume integrity rejects it
    const original = await readFile(split.manifestRef.path, 'utf8');
    await writeFile(split.manifestRef.path, `${original} `, 'utf8');
    await expect(verifySealedHoldoutIntegrity({
      runId: 'guard-run',
      runsRoot,
      expectedManifestSha256: split.manifestRef.sha256,
    })).rejects.toThrow(/mismatch/i);

    // Restore content, loosen permissions -> rejected
    await writeFile(split.manifestRef.path, original, 'utf8');
    await chmod(split.manifestRef.path, 0o644);
    await expect(verifySealedHoldoutIntegrity({
      runId: 'guard-run',
      runsRoot,
      expectedManifestSha256: split.manifestRef.sha256,
    })).rejects.toThrow(/permissive mode/i);
  });

  it('rejects symlinks in sealed_holdout and detects/redacts holdout leaks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'holdout-leak-'));
    tempDirs.push(root);
    const repoPath = join(root, 'repo');
    const runsRoot = join(root, 'runs');

    const split = await partitionAndPersistHoldout({
      runId: 'leak-run',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: makeClusters(6),
    });

    expect(() => assertNoHoldoutLeak('clean dev prompt', split.guardTokens, 'prompt')).not.toThrow();
    expect(() => assertNoHoldoutLeak(`see ${split.guardTokens[0]}`, split.guardTokens, 'prompt')).toThrow(
      HoldoutBoundaryError,
    );
    const sanitized = sanitizeRepairText(`error near ${split.guardTokens[0]}`, split.guardTokens);
    expect(sanitized).not.toContain(split.guardTokens[0]!);
    expect(sanitized).toContain('[REDACTED_HOLDOUT]');

    const decoy = join(root, 'decoy.json');
    await writeFile(decoy, '{}', 'utf8');
    await rm(split.manifestRef.path);
    await symlink(decoy, split.manifestRef.path);
    await expect(verifySealedHoldoutIntegrity({
      runId: 'leak-run',
      runsRoot,
      expectedManifestSha256: split.manifestRef.sha256,
    })).rejects.toThrow(/not a regular file/i);
  });

  it('validates runId, worktreePath confinement, small sets end-to-end, and byte/dir integrity errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'holdout-edge-'));
    tempDirs.push(root);
    const repoPath = join(root, 'repo');
    const runsRoot = join(root, 'runs');

    await expect(partitionAndPersistHoldout({
      runId: '../bad',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: makeClusters(1),
    })).rejects.toThrow(HoldoutBoundaryError);

    await expect(partitionAndPersistHoldout({
      runId: 'wt-inside',
      runsRoot: join(root, 'wt', 'runs'),
      repoPath,
      worktreePath: join(root, 'wt'),
      shardId: 'src/math.ts',
      missingTestClusters: makeClusters(2),
    })).rejects.toThrow(HoldoutBoundaryError);

    const small0 = await partitionAndPersistHoldout({
      runId: 'small-0',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: [],
    });
    expect(small0.counts.total).toBe(0);
    expect(small0.smallSetNote).toMatch(/Empty/);

    const small1 = await partitionAndPersistHoldout({
      runId: 'small-1',
      runsRoot,
      repoPath,
      shardId: 'src/math.ts',
      missingTestClusters: makeClusters(1),
    });
    expect(small1.counts).toMatchObject({ total: 1, dev: 1, sealedTotal: 0 });

    await expect(verifySealedHoldoutIntegrity({
      runId: 'small-1',
      runsRoot,
      expectedManifestSha256: small1.manifestRef.sha256,
      expectedManifestBytes: small1.manifestRef.bytes + 5,
    })).rejects.toThrow(/byte length mismatch/i);

    await expect(verifySealedHoldoutIntegrity({
      runId: 'missing-run',
      runsRoot,
      expectedManifestSha256: small1.manifestRef.sha256,
    })).rejects.toThrow(/Missing sealed holdout dir/i);

    assertNoHoldoutLeak('', small1.guardTokens, 'empty');
  });
});
