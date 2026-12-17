import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildSurgeonContext } from '../src/crew/surgeonContext.js';
import {
  TriageError,
  classifyAndRankClusters,
  parsePersistedClusters,
  resolveVitestTestFile,
  triageShard,
} from '../src/crew/triage.js';
import { parseMutationReport } from '../src/stryker/parser.js';

const fixturePath = new URL('./fixtures/radashi-mutation.json', import.meta.url);

let tempRoot: string;
let repoDir: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-triage-'));
  repoDir = join(tempRoot, 'repo');
  await mkdir(join(repoDir, 'src', 'array'), { recursive: true });
  await mkdir(join(repoDir, 'tests', 'array'), { recursive: true });
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('triages persisted clusters, preserves IDs/locations, and keeps StringLiteral heuristics advisory only', async () => {
  const rawFixture = await readFile(fixturePath, 'utf8');
  const parsed = parseMutationReport(rawFixture);
  const sourceCode = parsed.files['src/array/alphabetical.ts']!.source!;

  await writeFile(join(repoDir, 'src', 'array', 'alphabetical.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'tests', 'array', 'alphabetical.test.ts'), 'export {};\n', 'utf8');

  const decision = await triageShard({
    repoPath: repoDir,
    shard: { id: 'src/array/alphabetical.ts', clusters: parsed.clusters },
  });

  expect(decision.decision).toBe('ACTIONABLE');
  if (decision.decision !== 'ACTIONABLE') return;

  expect(decision.testPath).toBe('tests/array/alphabetical.test.ts');
  expect(decision.actionableCount).toBe(2);
  expect(decision.clusters[0]?.cluster.mutants.map(m => m.id)).toEqual(['mutant-011', 'mutant-012']);
  expect(decision.clusters[0]?.cluster.mutants[0]?.location).toEqual({
    start: { line: 13, column: 60 },
    end: { line: 13, column: 69 },
  });

  // Provably equivalent StringLiteral default param (direction = 'asc' -> "" compared only against 'desc')
  // is excluded with explicit evidence, while non-equivalent StringLiteral stays ACTIONABLE.
  const equivStringCluster = {
    filePath: 'src/array/alphabetical.ts',
    startLine: 11,
    endLine: 11,
    mutants: [{
      id: 'str-equiv',
      filePath: 'src/array/alphabetical.ts',
      mutatorName: 'StringLiteral',
      original: "'asc'",
      replacement: '""',
      status: 'Survived' as const,
      statusReason: undefined,
      location: { start: { line: 11, column: 31 }, end: { line: 11, column: 36 } },
    }],
  };
  const equivDecision = await triageShard({
    repoPath: repoDir,
    shard: { id: 'src/array/alphabetical.ts', clusters: [equivStringCluster] },
  });
  expect(equivDecision.decision).toBe('EQUIVALENT_SKIP');
  if (equivDecision.decision === 'EQUIVALENT_SKIP') {
    expect(equivDecision.equivalentMutants).toHaveLength(1);
    expect(equivDecision.equivalentMutants[0]?.id).toBe('str-equiv');
  }

  const nonEquivStringCluster = {
    filePath: 'src/array/alphabetical.ts',
    startLine: 11,
    endLine: 11,
    mutants: [{
      id: 'str-non-equiv',
      filePath: 'src/array/alphabetical.ts',
      mutatorName: 'StringLiteral',
      original: "'asc'",
      replacement: '"desc"',
      status: 'Survived' as const,
      statusReason: undefined,
      location: { start: { line: 11, column: 31 }, end: { line: 11, column: 36 } },
    }],
  };
  const strDecision = await triageShard({
    repoPath: repoDir,
    shard: { id: 'src/array/alphabetical.ts', clusters: [nonEquivStringCluster] },
  });
  expect(strDecision.decision).toBe('ACTIONABLE');
  if (strDecision.decision === 'ACTIONABLE') {
    expect(strDecision.heuristicHints).toHaveLength(1);
  }
});

it('handles zero actionable mutants as NO_ACTIONABLE without claiming equivalence and rejects malformed persisted clusters', async () => {
  const empty = await triageShard({
    repoPath: repoDir,
    shard: { id: 'src/array/alphabetical.ts', clusters: [] },
  });
  expect(empty).toEqual({
    decision: 'NO_ACTIONABLE',
    shardId: 'src/array/alphabetical.ts',
    reason: 'Zero actionable Survived or NoCoverage mutants in persisted clusters; equivalence is not assumed',
    clusters: [],
    actionableCount: 0,
  });

  expect(() => parsePersistedClusters([{ bad: true }])).toThrow(TriageError);
  expect(() => parsePersistedClusters([{ bad: true }])).toThrow(/Malformed/);
});

it('ranks NoCoverage clusters ahead of Survived clusters deterministically', () => {
  const survived = {
    filePath: 'src/a.ts',
    startLine: 1,
    endLine: 1,
    mutants: [{
      id: 's1', filePath: 'src/a.ts', mutatorName: 'EqualityOperator',
      original: '===', replacement: '!==', status: 'Survived' as const,
      statusReason: undefined,
      location: { start: { line: 1, column: 1 }, end: { line: 1, column: 4 } },
    }],
  };
  const noCov = {
    filePath: 'src/a.ts',
    startLine: 10,
    endLine: 10,
    mutants: [{
      id: 'n1', filePath: 'src/a.ts', mutatorName: 'BlockStatement',
      original: '{ return 1; }', replacement: '{}', status: 'NoCoverage' as const,
      statusReason: undefined,
      location: { start: { line: 10, column: 1 }, end: { line: 10, column: 14 } },
    }],
  };

  const ranked = classifyAndRankClusters([survived, noCov]);
  expect(ranked.map(r => r.cluster.mutants[0]?.id)).toEqual(['n1', 's1']);
});

it('defers missing or ambiguous test files and rejects traversal or symlink escapes', async () => {
  await writeFile(join(repoDir, 'src', 'array', 'alphabetical.ts'), 'export const x = 1;\n', 'utf8');

  // Missing test file -> DEFERRED_TO_HUMAN
  const missingDecision = await triageShard({
    repoPath: repoDir,
    shard: {
      id: 'src/array/alphabetical.ts',
      clusters: [{
        filePath: 'src/array/alphabetical.ts',
        startLine: 1,
        endLine: 1,
        mutants: [{
          id: 'm1', filePath: 'src/array/alphabetical.ts', mutatorName: 'BlockStatement',
          original: '1', replacement: '2', status: 'Survived',
          statusReason: undefined,
          location: { start: { line: 1, column: 18 }, end: { line: 1, column: 19 } },
        }],
      }],
    },
  });
  expect(missingDecision.decision).toBe('DEFERRED_TO_HUMAN');
  if (missingDecision.decision === 'DEFERRED_TO_HUMAN') {
    expect(missingDecision.errorCode).toBe('MISSING_TEST_FILE');
  }

  // Ambiguous matches (tests/...test.ts + src/...test.ts) -> DEFERRED_TO_HUMAN
  await writeFile(join(repoDir, 'tests', 'array', 'alphabetical.test.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'array', 'alphabetical.test.ts'), 'export {};\n', 'utf8');
  await expect(resolveVitestTestFile(repoDir, 'src/array/alphabetical.ts')).rejects.toSatisfy(
    (e: unknown) => e instanceof TriageError && e.code === 'AMBIGUOUS_TEST_FILE',
  );

  // Traversal and symlink escape
  await expect(resolveVitestTestFile(repoDir, '../outside.ts')).rejects.toSatisfy(
    (e: unknown) => e instanceof TriageError && e.code === 'INVALID_SOURCE_PATH',
  );
  await writeFile(join(tempRoot, 'outside.test.ts'), 'export {};\n', 'utf8');
  await rm(join(repoDir, 'tests', 'array', 'alphabetical.test.ts'));
  await rm(join(repoDir, 'src', 'array', 'alphabetical.test.ts'));
  await symlink(join(tempRoot, 'outside.test.ts'), join(repoDir, 'tests', 'array', 'alphabetical.test.ts'));
  await expect(resolveVitestTestFile(repoDir, 'src/array/alphabetical.ts')).rejects.toSatisfy(
    (e: unknown) => e instanceof TriageError && e.code === 'MISSING_TEST_FILE',
  );
});

it('builds bounded deterministic Surgeon context with multiline/empty replacements and rejects stale source', async () => {
  const source = [
    'export function demo(a: number, b: number): number {',
    '  if (a > b) {',
    '    return a - b;',
    '  }',
    '  return 0;',
    '}',
  ].join('\n');
  await writeFile(join(repoDir, 'src', 'array', 'alphabetical.ts'), source, 'utf8');
  await writeFile(join(repoDir, 'tests', 'array', 'alphabetical.test.ts'), 'export {};\n', 'utf8');

  const cluster = {
    filePath: 'src/array/alphabetical.ts',
    startLine: 2,
    endLine: 4,
    mutants: [
      {
        id: 'multi',
        filePath: 'src/array/alphabetical.ts',
        mutatorName: 'BlockStatement',
        original: '{\n    return a - b;\n  }',
        replacement: '{}',
        status: 'Survived' as const,
        statusReason: undefined,
        location: { start: { line: 2, column: 14 }, end: { line: 4, column: 4 } },
      },
      {
        id: 'empty-repl',
        filePath: 'src/array/alphabetical.ts',
        mutatorName: 'StringLiteral',
        original: 'return 0;',
        replacement: '',
        status: 'NoCoverage' as const,
        statusReason: undefined,
        location: { start: { line: 5, column: 3 }, end: { line: 5, column: 12 } },
      },
    ],
  };

  const ctx = await buildSurgeonContext({
    repoPath: repoDir,
    sourcePath: 'src/array/alphabetical.ts',
    testPath: 'tests/array/alphabetical.test.ts',
    cluster,
  });

  expect(ctx.prompt).toContain('src/array/alphabetical.ts');
  expect(ctx.prompt).toContain('tests/array/alphabetical.test.ts');
  expect(ctx.prompt).not.toContain(tempRoot);
  expect(ctx.prompt).toContain('   2 |   if (a > b) {');
  expect(ctx.prompt).toContain(JSON.stringify('{\n    return a - b;\n  }'));
  expect(ctx.prompt).toContain('replacement: ""');
  expect(ctx.prompt).toContain('Edit ONLY tests/array/alphabetical.test.ts');

  // Stale source mismatch -> STALE_SOURCE
  await writeFile(join(repoDir, 'src', 'array', 'alphabetical.ts'), source.replace('a - b', 'a + b'), 'utf8');
  await expect(buildSurgeonContext({
    repoPath: repoDir,
    sourcePath: 'src/array/alphabetical.ts',
    testPath: 'tests/array/alphabetical.test.ts',
    cluster: { ...cluster, mutants: [cluster.mutants[0]!] },
  })).rejects.toSatisfy((e: unknown) => e instanceof TriageError && e.code === 'STALE_SOURCE');
});
