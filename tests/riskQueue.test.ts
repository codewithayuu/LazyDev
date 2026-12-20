import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAndPersistRiskQueue,
  buildRiskQueueDocument,
  computeTargetRiskScore,
  getRiskEntryForTarget,
  getRiskQueueArtifactDir,
  loadRiskQueue,
} from '../src/risk/riskQueue.js';
import { CheckpointError, CheckpointStore, MAX_CHECKPOINT_BYTES } from '../src/state/checkpoint.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'risk-queue-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('riskQueue & checkpoint 1 MiB cap', () => {
  it('computes deterministic risk scores, LPT buckets, and per-shard budgets', () => {
    const highRisk = computeTargetRiskScore({
      file: 'src/high.ts',
      sonar: { file: 'src/high.ts', cognitiveComplexity: 25, openIssues: 3, hotspots: 1 },
      local: { file: 'src/high.ts', churn: 120, fixFrequency: 4, coverageRatio: 0.2, astLoc: 80, astComplexity: 12, locTimesComplexity: 960 },
      memory: { file: 'src/high.ts', rejectedFingerprints: [], rejectedPatches: [], cheatViolations: [], unresolvedSpecQuestions: [], shouldSkipTarget: false },
    });
    const lowRisk = computeTargetRiskScore({
      file: 'src/low.ts',
      sonar: { file: 'src/low.ts', cognitiveComplexity: 2, openIssues: 0, hotspots: 0 },
      local: { file: 'src/low.ts', churn: 5, fixFrequency: 0, coverageRatio: 0.95, astLoc: 10, astComplexity: 1, locTimesComplexity: 10 },
      memory: { file: 'src/low.ts', rejectedFingerprints: [], rejectedPatches: [], cheatViolations: [], unresolvedSpecQuestions: [], shouldSkipTarget: false },
    });
    expect(highRisk.riskScore).toBeGreaterThan(lowRisk.riskScore);
    expect(highRisk.estimatedCost).toBeGreaterThan(lowRisk.estimatedCost);

    const queue = buildRiskQueueDocument({
      runId: 'run-123',
      repoPath: '/tmp/repo',
      targets: ['src/low.ts', 'src/high.ts', 'src/mid.ts', 'src/skip.ts'],
      workerCount: 2,
      sonarByFile: {
        'src/high.ts': { file: 'src/high.ts', cognitiveComplexity: 25, openIssues: 3, hotspots: 1 },
        'src/mid.ts': { file: 'src/mid.ts', cognitiveComplexity: 10, openIssues: 1, hotspots: 0 },
        'src/low.ts': { file: 'src/low.ts', cognitiveComplexity: 2, openIssues: 0, hotspots: 0 },
      },
      localByFile: {
        'src/high.ts': { file: 'src/high.ts', churn: 120, fixFrequency: 4, coverageRatio: 0.2, astLoc: 80, astComplexity: 12, locTimesComplexity: 960 },
        'src/mid.ts': { file: 'src/mid.ts', churn: 30, fixFrequency: 1, coverageRatio: 0.5, astLoc: 30, astComplexity: 4, locTimesComplexity: 120 },
        'src/low.ts': { file: 'src/low.ts', churn: 5, fixFrequency: 0, coverageRatio: 0.95, astLoc: 10, astComplexity: 1, locTimesComplexity: 10 },
      },
      memoryByFile: {
        'src/skip.ts': {
          file: 'src/skip.ts',
          rejectedFingerprints: [],
          rejectedPatches: [],
          cheatViolations: [],
          unresolvedSpecQuestions: [{ id: 'm1', file: 'src/skip.ts', question: 'Unclear spec', resolved: false, recordedAt: '2026-01-01T00:00:00.000Z' }],
          shouldSkipTarget: true,
          skipReason: 'Unresolved Spec Question: Unclear spec',
        },
      },
    });

    expect(queue.orderedTargets).toEqual(['src/high.ts', 'src/mid.ts', 'src/low.ts']);
    expect(queue.skippedTargets).toEqual([{ file: 'src/skip.ts', reason: 'Unresolved Spec Question: Unclear spec' }]);
    expect(queue.buckets).toHaveLength(2);
    expect(queue.buckets[0]?.files).toContain('src/high.ts');
    expect(queue.buckets[1]?.files).toContain('src/mid.ts');
    const highEntry = queue.entries.find(e => e.file === 'src/high.ts')!;
    const lowEntry = queue.entries.find(e => e.file === 'src/low.ts')!;
    expect(highEntry.timeBudgetMs).toBeGreaterThan(lowEntry.timeBudgetMs);
    expect(highEntry.tokenBudget).toBeGreaterThan(lowEntry.tokenBudget);
  });

  it('persists runs/<runId>/queue.json atomically and verifies SHA-256 on load', async () => {
    const dir = await makeTempDir();
    const persisted = await buildAndPersistRiskQueue({
      runId: 'run-atomic',
      repoPath: dir,
      runsRoot: join(dir, 'runs'),
      targets: ['src/a.ts', 'src/b.ts'],
      sonarByFile: {},
      localByFile: {},
      memoryByFile: {},
    });

    expect(persisted.ref.path).toBe(join(dir, 'runs', 'run-atomic', 'queue.json'));
    const loaded = await loadRiskQueue(persisted.ref.path, persisted.ref.sha256);
    expect(loaded?.orderedTargets).toHaveLength(2);
    expect(getRiskEntryForTarget(loaded ?? undefined, 'src/a.ts')?.file).toBe('src/a.ts');
    expect(getRiskEntryForTarget(undefined, 'src/a.ts')).toBeUndefined();
    expect(getRiskQueueArtifactDir('run-atomic', join(dir, 'runs'))).toBe(join(dir, 'runs', 'run-atomic'));
    expect(await loadRiskQueue(join(dir, 'does-not-exist.json'))).toBeNull();

    await expect(loadRiskQueue(persisted.ref.path, '0'.repeat(64))).rejects.toThrow(/SHA-256 mismatch/);
  });

  it('keeps checkpoints strictly under 1 MiB UTF-8 JSON, hydrates across fresh stores, and fails closed on tampering/missing/escape', async () => {
    const dir = await makeTempDir();
    const checkpointPath = join(dir, 'nightshift-state.json');
    const store = new CheckpointStore(checkpointPath);
    await store.loadOrInit(['src/big.ts'], { repoPath: dir });

    // Create a > 1 MiB clusters payload (including multi-byte UTF-8)
    const largePayload = Array.from({ length: 1200 }, (_, i) => ({
      id: `cluster-${i}`,
      padding: 'é'.repeat(600),
    }));

    const returned = await store.transition('src/big.ts', 'SCANNED', {
      clusters: largePayload,
      triageHandoff: { note: 'y'.repeat(200_000) },
    });

    // Returned in-memory snapshot stays hydrated
    expect(returned.clusters).toHaveLength(1200);
    expect((returned.triageHandoff as { note: string }).note).toHaveLength(200_000);

    // Disk file is strictly < 1 MiB and holds content-addressed refs
    const diskBytes = (await stat(checkpointPath)).size;
    expect(diskBytes).toBeLessThan(MAX_CHECKPOINT_BYTES);
    const rawDisk = JSON.parse(await readFile(checkpointPath, 'utf8')) as {
      shards: Record<string, { clusters: unknown[]; clustersRef?: { path: string; sha256: string; bytes: number }; triageHandoffRef?: { path: string; sha256: string; bytes: number } }>;
    };
    const diskShard = rawDisk.shards['src/big.ts']!;
    expect(diskShard.clusters).toEqual([]);
    expect(diskShard.clustersRef?.path).toContain('clusters-');
    expect(diskShard.clustersRef?.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Fresh CheckpointStore transparently restores all offloaded artifacts
    const freshStore = new CheckpointStore(checkpointPath);
    const loaded = await freshStore.load();
    expect(loaded?.shards['src/big.ts']?.clusters).toHaveLength(1200);
    expect((loaded?.shards['src/big.ts']?.triageHandoff as { note: string }).note).toHaveLength(200_000);

    // Subsequent update creates a new content-addressed artifact without leaving stale refs or clobbering prior artifact
    const updated = await freshStore.transition('src/big.ts', 'TRIAGED', {
      triageHandoff: { note: 'z'.repeat(200_000) },
    });
    expect((updated.triageHandoff as { note: string }).note).toHaveLength(200_000);
    const afterUpdateLoaded = await new CheckpointStore(checkpointPath).load();
    expect((afterUpdateLoaded?.shards['src/big.ts']?.triageHandoff as { note: string }).note).toHaveLength(200_000);
    // Prior triageHandoff artifact is still intact on disk (not overwritten)
    const oldTriageRaw = await readFile(diskShard.triageHandoffRef!.path, 'utf8');
    expect(oldTriageRaw).toContain('y'.repeat(100));

    // Exact 1 MiB boundary: 1,048,575 stays inline; >= 1,048,576 fails closed when non-offloadable
    const boundaryPath = join(dir, 'boundary-state.json');
    const boundaryStore = new CheckpointStore(boundaryPath);
    await boundaryStore.loadOrInit(['src/b.ts'], { repoPath: dir });
    await boundaryStore.transition('src/b.ts', 'SCANNED', { lastError: '' });
    const baseSize = (await stat(boundaryPath)).size;
    const padLen = MAX_CHECKPOINT_BYTES - 1 - baseSize;
    await boundaryStore.transition('src/b.ts', 'TRIAGED', { lastError: 'a'.repeat(padLen) });
    expect((await stat(boundaryPath)).size).toBe(MAX_CHECKPOINT_BYTES - 1);
    await expect(
      boundaryStore.transition('src/b.ts', 'PATCHING', { lastError: 'a'.repeat(padLen + 1) }),
    ).rejects.toThrow(CheckpointError);

    // Tampered artifact fails closed
    const tamperedPath = diskShard.clustersRef!.path;
    const origClusterText = await readFile(tamperedPath, 'utf8');
    await writeFile(tamperedPath, origClusterText.replace('cluster-0', 'cluster-X'), 'utf8');
    await expect(new CheckpointStore(checkpointPath).load()).rejects.toThrow(/SHA-256 mismatch/);

    // Missing artifact fails closed
    await rm(tamperedPath);
    await expect(new CheckpointStore(checkpointPath).load()).rejects.toThrow(/Missing or unreadable/);

    // Path traversal outside artifacts/ fails closed
    const escapedCheckpoint = JSON.parse(await readFile(checkpointPath, 'utf8')) as typeof rawDisk;
    escapedCheckpoint.shards['src/big.ts']!.clustersRef!.path = join(dir, 'outside.json');
    await writeFile(checkpointPath, JSON.stringify(escapedCheckpoint, null, 2), 'utf8');
    await expect(new CheckpointStore(checkpointPath).load()).rejects.toThrow(/escapes checkpoint artifacts dir/);

    // Byte-length mismatch, invalid JSON, schema mismatch, missing bytes, and symlink rejection
    const corruptPath = join(dir, 'corrupt-state.json');
    const corruptStore = new CheckpointStore(corruptPath);
    await corruptStore.loadOrInit(['src/c.ts'], { repoPath: dir });
    await corruptStore.transition('src/c.ts', 'SCANNED', {
      clusters: Array.from({ length: 1200 }, (_, i) => ({ id: `c-${i}`, pad: 'z'.repeat(900) })),
      triageHandoff: { ok: true },
    });
    const corruptRaw = JSON.parse(await readFile(corruptPath, 'utf8')) as typeof rawDisk;
    const refPath = corruptRaw.shards['src/c.ts']!.triageHandoffRef!.path;

    // Byte-length mismatch
    await writeFile(refPath, '{"ok":true, "extra":1}\n', 'utf8');
    await expect(new CheckpointStore(corruptPath).load()).rejects.toThrow(/byte length mismatch/);

    // Invalid JSON with matching byte length and sha256
    const badJson = '{invalid-json}\n';
    await writeFile(refPath, badJson, 'utf8');
    corruptRaw.shards['src/c.ts']!.triageHandoffRef!.bytes = Buffer.byteLength(badJson, 'utf8');
    corruptRaw.shards['src/c.ts']!.triageHandoffRef!.sha256 = createHash('sha256').update(badJson, 'utf8').digest('hex');
    await writeFile(corruptPath, JSON.stringify(corruptRaw, null, 2), 'utf8');
    await expect(new CheckpointStore(corruptPath).load()).rejects.toThrow(/invalid JSON/);

    // Schema mismatch (triageHandoff must be an object record, not an array)
    const badSchema = '[1, 2, 3]\n';
    await writeFile(refPath, badSchema, 'utf8');
    corruptRaw.shards['src/c.ts']!.triageHandoffRef!.bytes = Buffer.byteLength(badSchema, 'utf8');
    corruptRaw.shards['src/c.ts']!.triageHandoffRef!.sha256 = createHash('sha256').update(badSchema, 'utf8').digest('hex');
    await writeFile(corruptPath, JSON.stringify(corruptRaw, null, 2), 'utf8');
    await expect(new CheckpointStore(corruptPath).load()).rejects.toThrow(/schema validation/);

    // Symlink artifact rejected
    const linkTarget = join(dir, 'outside-target.json');
    await writeFile(linkTarget, badSchema, 'utf8');
    await rm(refPath);
    await symlink(linkTarget, refPath);
    await expect(new CheckpointStore(corruptPath).load()).rejects.toThrow(/not a regular file/);
  });
});
