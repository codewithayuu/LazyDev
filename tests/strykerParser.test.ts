import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { parseMutationReport } from '../src/stryker/parser.js';
import { StrykerError, type StrykerLocation, type StrykerMutantStatus } from '../src/stryker/types.js';

const fixturePath = new URL('./fixtures/radashi-mutation.json', import.meta.url);

function mutant(
  id: string,
  line: number,
  status: StrykerMutantStatus = 'Survived',
  startColumn = 1,
  endColumn = 2,
): Record<string, unknown> {
  const location: StrykerLocation = {
    start: { line, column: startColumn },
    end: { line, column: endColumn },
  };
  return {
    id,
    mutatorName: 'EqualityOperator',
    replacement: '!==',
    location,
    status,
    statusReason: status === 'NoCoverage' ? 'No tests cover this location' : 'Tests ran: 1 passed, 0 failed',
  };
}

function report(
  files: Record<string, { source?: string; mutants: unknown[] }>,
): Record<string, unknown> {
  return { schemaVersion: '1.0', files };
}

function simpleFile(mutants: unknown[], source = 'xxxxx\n'.repeat(30)) {
  return { source, mutants };
}

function expectMalformed(raw: unknown): void {
  let thrown: unknown;
  try {
    parseMutationReport(raw);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(StrykerError);
  expect(thrown).toMatchObject({ code: 'MALFORMED_REPORT' });
}

it('parses the radashi-shaped report, extracts snippets, and clusters deterministically', async () => {
  const fixture = await readFile(fixturePath, 'utf8');
  const parsed = parseMutationReport(fixture);
  const again = parseMutationReport(fixture);

  expect(parsed.schemaVersion).toBe('1.0');
  expect(parsed.statusCounts).toMatchObject({ total: 12, killed: 10, survived: 2, actionable: 2 });
  expect(parsed.clusters).toHaveLength(1);
  expect(parsed.clusters[0]?.mutants.map(({ id }) => id)).toEqual(['mutant-011', 'mutant-012']);
  expect(parsed.clusters).toStrictEqual(again.clusters);

  const [first, second] = parsed.clusters[0]!.mutants;
  expect(first).toMatchObject({
    id: 'mutant-011',
    filePath: 'src/array/alphabetical.ts',
    mutatorName: 'MethodExpression',
    original: 'getter(b)',
    replacement: 'getter()',
    status: 'Survived',
    location: { start: { line: 13, column: 60 }, end: { line: 13, column: 69 } },
  });
  expect(second).toMatchObject({
    id: 'mutant-012',
    original: 'getter(a)',
    replacement: 'getter()',
    location: { start: { line: 14, column: 60 }, end: { line: 14, column: 69 } },
  });
});

it('treats NoCoverage mutants as actionable', () => {
  const parsed = parseMutationReport(report({ 'src/a.ts': simpleFile([mutant('no-coverage', 1, 'NoCoverage')]) }));
  expect(parsed.statusCounts).toMatchObject({ total: 1, noCoverage: 1, actionable: 1 });
  expect(parsed.clusters[0]?.mutants[0]).toMatchObject({ id: 'no-coverage', status: 'NoCoverage' });
});

it('sorts actionable mutants by file, line, and column regardless of report insertion order', () => {
  const files = {
    'z/file.ts': simpleFile([mutant('z-late', 8), mutant('z-early', 2)]),
    'a/file.ts': simpleFile([mutant('a-late', 9, 'Survived', 3, 4), mutant('a-early', 1)]),
  };
  const parsed = parseMutationReport(report(files));
  expect(parsed.clusters.flatMap(cluster => cluster.mutants.map(({ id }) => id))).toEqual([
    'a-early', 'a-late', 'z-early', 'z-late',
  ]);
});

it('groups mutants at 10-line proximity and separates those beyond it', () => {
  const parsed = parseMutationReport(report({
    'src/a.ts': simpleFile([mutant('line-23', 23), mutant('line-12', 12), mutant('line-2', 2)]),
  }));
  expect(parsed.clusters.map(cluster => cluster.mutants.map(({ id }) => id))).toEqual([
    ['line-2', 'line-12'],
    ['line-23'],
  ]);
});

it('splits nearby mutants into clusters of at most four', () => {
  const parsed = parseMutationReport(report({
    'src/a.ts': simpleFile([1, 2, 3, 4, 5].map(line => mutant(`mutant-${line}`, line))),
  }));
  expect(parsed.clusters.map(cluster => cluster.mutants.length)).toEqual([4, 1]);
});

it.each([
  ['invalid JSON', '{not-json'],
  ['missing schemaVersion', { files: {} }],
  ['missing files', { schemaVersion: '1.0' }],
  ['invalid status', report({ 'src/a.ts': simpleFile([{ ...mutant('bad-status', 1), status: 'Escaped' }]) })],
  ['invalid location', report({
    'src/a.ts': simpleFile([{ ...mutant('bad-location', 1), location: {
      start: { line: 2, column: 4 }, end: { line: 2, column: 3 },
    } }]),
  })],
  ['location outside source bounds', report({
    'src/a.ts': { source: 'x\n', mutants: [mutant('outside', 2)] },
  })],
] as const)('rejects malformed reports: %s', (_description, raw) => {
  expectMalformed(raw);
});
