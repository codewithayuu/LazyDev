import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectLocalFileMetrics,
  computeAstLocAndComplexity,
  parseGitFixFrequency,
  parseGitNumstatChurn,
  parseLcovCoverage,
} from '../src/risk/localMetrics.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'local-metrics-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('localMetrics', () => {
  it('parses git numstat churn including renames and binary files', () => {
    const stdout = [
      '10\t4\tsrc/a.ts',
      '3\t2\tsrc/{old.ts => new.ts}',
      '-\t-\tassets/logo.png',
      '5\t1\tsrc/a.ts',
    ].join('\n');

    const map = parseGitNumstatChurn(stdout);
    expect(map.get('src/a.ts')).toBe(20);
    expect(map.get('src/new.ts')).toBe(5);
    expect(map.has('assets/logo.png')).toBe(false);
  });

  it('parses git fix frequency per file', () => {
    const stdout = ['src/a.ts', 'src/b.ts', 'src/a.ts', ''].join('\n');
    const map = parseGitFixFrequency(stdout);
    expect(map.get('src/a.ts')).toBe(2);
    expect(map.get('src/b.ts')).toBe(1);
  });

  it('parses lcov coverage and computes TS AST LOC * complexity', () => {
    const lcov = [
      'SF:/repo/src/a.ts',
      'LF:10',
      'LH:8',
      'end_of_record',
      'SF:src/b.ts',
      'LF:4',
      'LH:1',
      'end_of_record',
    ].join('\n');

    const cov = parseLcovCoverage(lcov, '/repo');
    expect(cov.get('src/a.ts')).toBeCloseTo(0.8, 5);
    expect(cov.get('src/b.ts')).toBeCloseTo(0.25, 5);

    const code = [
      '// comment line should not count as AST LOC',
      '',
      'export function classify(x: number, y: boolean): string {',
      '  if (x > 0 && y) {',
      '    return "pos";',
      '  }',
      '  return x < 0 ? "neg" : "zero";',
      '}',
    ].join('\n');
    const ast = computeAstLocAndComplexity('src/a.ts', code);
    expect(ast.astLoc).toBe(6);
    expect(ast.astComplexity).toBe(4); // base 1 + if + && + ternary
    expect(ast.locTimesComplexity).toBe(24);
  });

  it('collects local metrics with git runner, lcov/summary fallback, and AST analysis', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, 'coverage'), { recursive: true });
    await writeFile(join(dir, 'src/a.ts'), 'export const a = (x: number) => (x > 0 ? x : 0);\n', 'utf8');
    await writeFile(
      join(dir, 'coverage/coverage-summary.json'),
      JSON.stringify({ total: { lines: { pct: 50 } }, 'src/a.ts': { lines: { pct: 75 } } }),
      'utf8',
    );

    const metrics = await collectLocalFileMetrics({
      repoPath: dir,
      targets: ['src/a.ts', 'src/missing.ts'],
      runGitFn: async (_repo, args) => {
        if (args.includes('--numstat')) {
          return { stdout: '12\t3\tsrc/a.ts\n' };
        }
        return { stdout: 'src/a.ts\nsrc/a.ts\n' };
      },
    });

    expect(metrics['src/a.ts']).toMatchObject({
      file: 'src/a.ts',
      churn: 15,
      fixFrequency: 2,
      coverageRatio: 0.75,
      astLoc: 1,
      astComplexity: 2,
      locTimesComplexity: 2,
    });
    expect(metrics['src/missing.ts']).toMatchObject({
      file: 'src/missing.ts',
      churn: 0,
      fixFrequency: 0,
      coverageRatio: null,
      astLoc: 0,
    });
  });
});
