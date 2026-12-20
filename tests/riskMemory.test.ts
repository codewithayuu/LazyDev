import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computePatchFingerprint, RiskMemoryClient } from '../src/risk/memory.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'risk-memory-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('risk/memory with real @future-agi/omega-memory', () => {
  it('computes SHA256(mutatorName+file+line+col+replacement)', () => {
    const expected = createHash('sha256')
      .update('ArithmeticOperatorsrc/a.ts105-', 'utf8')
      .digest('hex');

    expect(
      computePatchFingerprint({
        mutatorName: 'ArithmeticOperator',
        file: './src/a.ts',
        line: 10,
        col: 5,
        replacement: '-',
      }),
    ).toBe(expected);
  });

  it('persists and recalls rejected patches, cheat violations, and unresolved Spec Questions', async () => {
    const dir = await makeTempDir();
    const memoryPath = join(dir, 'omega-memory.json');

    const writer = new RiskMemoryClient({ memoryPath, workspaceId: 'repo-1' });
    const rejected = await writer.recordRejectedPatch({
      mutatorName: 'EqualityOperator',
      file: 'src/a.ts',
      line: 4,
      col: 12,
      replacement: '!==',
      reason: 'Timeout on infinite loop',
    });
    await writer.recordCheatViolation({
      file: 'src/b.ts',
      rule: 'no-src-edits',
      detail: 'Attempted to modify src/b.ts',
    });
    await writer.recordSpecQuestion({
      file: 'src/c.ts',
      question: 'Should negative inputs throw or clamp?',
      resolved: false,
    });
    await writer.recordSpecQuestion({
      file: 'src/d.ts',
      question: 'Already answered question',
      resolved: true,
    });

    // Re-open with a fresh FileMemoryStore instance to verify real disk persistence
    const reader = new RiskMemoryClient({ memoryPath, workspaceId: 'repo-1' });
    const recalled = await reader.recallDeadEnds(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);

    expect(recalled['src/a.ts']?.rejectedFingerprints).toEqual([rejected.fingerprint]);
    expect(recalled['src/a.ts']?.shouldSkipTarget).toBe(false);

    expect(recalled['src/b.ts']?.shouldSkipTarget).toBe(true);
    expect(recalled['src/b.ts']?.cheatViolations).toHaveLength(1);
    expect(recalled['src/b.ts']?.skipReason).toContain('no-src-edits');

    expect(recalled['src/c.ts']?.shouldSkipTarget).toBe(true);
    expect(recalled['src/c.ts']?.unresolvedSpecQuestions).toHaveLength(1);

    expect(recalled['src/d.ts']?.shouldSkipTarget).toBe(false);
    expect(recalled['src/d.ts']?.unresolvedSpecQuestions).toHaveLength(0);
  });
});
