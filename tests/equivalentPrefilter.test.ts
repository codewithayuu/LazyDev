import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateStringDefaultParamEquivalence } from '../src/crew/equivalentPrefilter.js';
import { triageShard } from '../src/crew/triage.js';
import { buildMorningReportData } from '../src/report/evidence.js';
import { renderMorningReportHtml, renderMorningReportMarkdown } from '../src/report/morningReport.js';
import type { ParsedMutant } from '../src/stryker/types.js';

function makeMutant(overrides: Partial<ParsedMutant> & Pick<ParsedMutant, 'location' | 'replacement'>): ParsedMutant {
  return {
    id: overrides.id ?? 'm1',
    filePath: overrides.filePath ?? 'src/sample.ts',
    mutatorName: overrides.mutatorName ?? 'StringLiteral',
    original: overrides.original ?? "'asc'",
    replacement: overrides.replacement,
    status: overrides.status ?? 'Survived',
    statusReason: undefined,
    location: overrides.location,
  };
}

function findLiteralLocation(source: string, literal: string): ParsedMutant['location'] {
  const idx = source.indexOf(literal);
  if (idx < 0) throw new Error(`Literal ${literal} not found in source`);
  const before = source.slice(0, idx);
  const lines = before.split('\n');
  const line = lines.length;
  const col = lines[lines.length - 1]!.length + 1;
  return {
    start: { line, column: col },
    end: { line, column: col + literal.length },
  };
}

describe('conservative TypeScript AST equivalent prefilter', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-equiv-'));
    await mkdir(join(tempRoot, 'src'), { recursive: true });
    await mkdir(join(tempRoot, 'tests'), { recursive: true });
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('marks string default parameter equivalent when used solely in ===/!== against fixed literals yielding identical booleans', () => {
    const src = `export const sortItems = (items: number[], direction = 'asc') => {
  const asc = (a: number, b: number) => a - b;
  const dsc = (a: number, b: number) => b - a;
  if (direction !== 'desc' && direction === 'custom') return [];
  return items.slice().sort(direction === 'desc' ? dsc : asc);
};
`;
    const mutant = makeMutant({
      location: findLiteralLocation(src, "'asc'"),
      replacement: '""',
    });
    const res = evaluateStringDefaultParamEquivalence(src, 'src/sample.ts', mutant);
    expect(res.equivalent).toBe(true);
    if (res.equivalent) {
      expect(res.reason).toContain("'direction'");
      expect(res.reason).toContain('"desc"');
      expect(res.reason).toContain('"custom"');
    }
  });

  it('rejects when comparison literal matches old or new value, or uses loose equality', () => {
    const matchesOld = `export function f(mode = 'asc') { return mode === 'asc' ? 1 : 0; }\n`;
    expect(
      evaluateStringDefaultParamEquivalence(
        matchesOld,
        'src/sample.ts',
        makeMutant({ location: findLiteralLocation(matchesOld, "'asc'"), replacement: '""' }),
      ).equivalent,
    ).toBe(false);

    const looseEq = `export function f(mode = 'asc') { return mode == 'desc' ? 1 : 0; }\n`;
    expect(
      evaluateStringDefaultParamEquivalence(
        looseEq,
        'src/sample.ts',
        makeMutant({ location: findLiteralLocation(looseEq, "'asc'"), replacement: '""' }),
      ).equivalent,
    ).toBe(false);
  });

  it('rejects uncertain cases: other reads, writes, aliases, shadowing, eval, closures, and location mismatch', () => {
    const cases: string[] = [
      // Other read (return)
      `export function f(mode = 'asc') { if (mode === 'desc') return 'd'; return mode; }\n`,
      // Alias
      `export function f(mode = 'asc') { const m = mode; return m === 'desc'; }\n`,
      // Write
      `export function f(mode = 'asc') { mode = 'desc'; return mode === 'desc'; }\n`,
      // Shadowing
      `export function f(mode = 'asc') { const mode = 'desc'; return mode === 'desc'; }\n`,
      // eval
      `export function f(mode = 'asc') { eval('1'); return mode === 'desc'; }\n`,
      // arguments
      `export function f(mode = 'asc') { void arguments; return mode === 'desc'; }\n`,
      // Closure reading param
      `export function f(mode = 'asc') { const fn = () => mode === 'desc'; return fn(); }\n`,
      // Later parameter initializer reading param
      `export function f(mode = 'asc', copy = mode) { return mode === 'desc' && copy === 'x'; }\n`,
      // Unused param (0 comparisons)
      `export function f(mode = 'asc') { return 1; }\n`,
      // Destructured param
      `export function f({ mode = 'asc' }: { mode?: string }) { return mode === 'desc'; }\n`,
      // Generator
      `export function* f(mode = 'asc') { yield mode === 'desc'; }\n`,
    ];

    for (const src of cases) {
      const res = evaluateStringDefaultParamEquivalence(
        src,
        'src/sample.ts',
        makeMutant({ location: findLiteralLocation(src, "'asc'"), replacement: '""' }),
      );
      expect(res.equivalent).toBe(false);
    }

    // Location mismatch
    const validSrc = `export function f(mode = 'asc') { return mode === 'desc'; }\n`;
    expect(
      evaluateStringDefaultParamEquivalence(
        validSrc,
        'src/sample.ts',
        makeMutant({ location: { start: { line: 1, column: 1 }, end: { line: 1, column: 5 } }, replacement: '""' }),
      ).equivalent,
    ).toBe(false);
  });

  it('retains equivalent evidence separately on mixed files and never counts excluded mutants as killed in reports', async () => {
    const src = `export function sortVals(items: number[], direction = 'asc') {
  return items.slice().sort(direction === 'desc' ? (a, b) => b - a : (a, b) => a - b);
}
`;
    await writeFile(join(tempRoot, 'src', 'sample.ts'), src, 'utf8');
    await writeFile(join(tempRoot, 'tests', 'sample.test.ts'), 'export {};\n', 'utf8');

    const equivMutant = makeMutant({
      id: 'm-equiv',
      location: findLiteralLocation(src, "'asc'"),
      replacement: '""',
    });
    const realMutant = makeMutant({
      id: 'm-real',
      mutatorName: 'ArithmeticOperator',
      original: 'a - b',
      replacement: 'a + b',
      location: findLiteralLocation(src, 'a - b'),
    });

    const decision = await triageShard({
      repoPath: tempRoot,
      shard: {
        id: 'src/sample.ts',
        clusters: [{
          filePath: 'src/sample.ts',
          startLine: 1,
          endLine: 3,
          mutants: [equivMutant, realMutant],
        }],
      },
    });

    expect(decision.decision).toBe('ACTIONABLE');
    if (decision.decision !== 'ACTIONABLE') return;
    expect(decision.actionableCount).toBe(1);
    expect(decision.clusters[0]?.cluster.mutants.map(m => m.id)).toEqual(['m-real']);
    expect(decision.equivalentMutants).toHaveLength(1);
    expect(decision.equivalentMutants[0]?.id).toBe('m-equiv');

    // Mixed file verified for m-real: report shows m-equiv separately, killed count stays 1 (not 2)
    const reportData = buildMorningReportData({
      checkpoint: {
        version: 1,
        repoPath: tempRoot,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:10:00.000Z',
        shards: {
          'src/sample.ts': {
            id: 'src/sample.ts',
            state: 'VERIFIED',
            clusters: [],
            attempts: 1,
            commitSha: 'sha_mixed_1',
            createdAt: '2026-12-17T00:00:00.000Z',
            updatedAt: '2026-12-17T00:10:00.000Z',
            triageHandoff: {
              testPath: 'tests/sample.test.ts',
              actionableCount: 1,
              equivalentMutants: decision.equivalentMutants,
            },
            surgeonState: {
              clusters: {
                k1: {
                  clusterKey: 'k1',
                  testPath: 'tests/sample.test.ts',
                  attempts: 1,
                  verified: true,
                  commitSha: 'sha_mixed_1',
                  verifiedEvidence: {
                    killedMutants: [{ id: 'm-real', mutatorName: 'ArithmeticOperator', line: 2, replacement: 'a + b' }],
                    vitestSummary: 'passed',
                    qualityGatePassed: true,
                    qualityGateSummary: 'PASSED',
                    diffHash: 'h1',
                  },
                },
              },
            },
          },
        },
      },
    });

    expect(reportData.kpis.mutantsKilledByNightshift).toBe(1);
    expect(reportData.equivalentMutants).toHaveLength(1);
    expect(reportData.equivalentMutants[0]?.id).toBe('m-equiv');

    const md = renderMorningReportMarkdown(reportData);
    const html = renderMorningReportHtml(reportData);
    expect(md).toContain('## Equivalent Mutants Excluded (Prefilter)');
    expect(md).toContain('<code>m-equiv</code>');
    expect(html).toContain('Equivalent Mutants Excluded (Prefilter)');
    expect(html).toContain('<code>m-equiv</code>');
  });
});
