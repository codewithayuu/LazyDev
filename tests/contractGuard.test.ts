import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CONTRACT_NUM_RUNS,
  DEFAULT_CONTRACT_SEED,
  inspectModuleExports,
  loadPersistedSkipped,
  loadPersistedSpecQuestions,
  runContractGuard,
  runFunctionContractCheck,
  runModuleContractsInProcess,
} from '../src/discovery/contractGuard.js';
import { runContractGuardWorkerCli } from '../src/discovery/contractGuardWorker.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'contract-guard-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('contractGuard AST inspection and fast-check shrinking', () => {
  it('inspects TS and JSDoc pure functions and skips unsupported or impure exports', () => {
    const source = `
      export function add(a: number, b: number): number {
        return a + b;
      }
      export const joinTags = (tags: readonly string[], opts?: { sep?: string }): string => {
        return tags.join(opts?.sep ?? ',');
      };
      export const countMap = (rec: Record<string, boolean>): number => Object.keys(rec).length;
      /**
       * @param {number} x
       * @param {string} label
       */
      export function jsdocPure(x, label) {
        return label + ':' + x;
      }
      function localHelper(flag: boolean): boolean { return !flag; }
      export { localHelper };

      export function genericId<T>(x: T): T { return x; }
      export function withCallback(cb: (n: number) => number): number { return cb(1); }
      export async function asyncFn(x: number): Promise<number> { return x; }
      export function impureRandom(x: number): number { return x + Math.random(); }
      export function untyped(x) { return x; }
    `;

    const res = inspectModuleExports('src/sample.ts', source);
    expect(res.moduleSkip).toBeUndefined();
    expect(res.functions.map(f => f.name)).toEqual(['add', 'joinTags', 'countMap', 'jsdocPure', 'localHelper']);

    const reasons = new Map(res.skipped.map(s => [s.exportName, s.reasonCode]));
    expect(reasons.get('genericId')).toBe('UNSUPPORTED_GENERIC');
    expect(reasons.get('withCallback')).toBe('UNSUPPORTED_CALLBACK');
    expect(reasons.get('asyncFn')).toBe('UNSUPPORTED_ASYNC');
    expect(reasons.get('impureRandom')).toBe('IMPURE_FUNCTION');
    expect(reasons.get('untyped')).toBe('MISSING_TYPE_ANNOTATION');
  });

  it('skips unsafe modules importing node:fs or having top-level side-effect calls', () => {
    const fsRes = inspectModuleExports('src/io.ts', `import { readFileSync } from 'node:fs';\nexport const f = (p: string) => readFileSync(p, 'utf8');\n`);
    expect(fsRes.moduleSkip?.reasonCode).toBe('UNSAFE_MODULE');
    expect(fsRes.functions).toHaveLength(0);

    const sideEffectRes = inspectModuleExports('src/boot.ts', `console.log('boot');\nexport const f = (x: number) => x;\n`);
    expect(sideEffectRes.moduleSkip?.reasonCode).toBe('IMPURE_MODULE');
    expect(sideEffectRes.functions).toHaveLength(0);
  });

  it('runs real seeded fast-check with shrinking and produces deterministic Spec Questions', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(
      join(dir, 'src', 'calc.ts'),
      `
      export function safeAdd(a: number, b: number): number {
        return a + b;
      }
      export function divideStrict(a: number, b: number): number {
        if (b === 0) throw new RangeError('division by zero');
        return a / b;
      }
      export function requireNonEmpty(items: number[]): number {
        if (items.length === 0) throw new Error('empty array');
        return items[0]!;
      }
      `,
      'utf8',
    );

    const inProc = await runModuleContractsInProcess({
      repoPath: dir,
      file: 'src/calc.ts',
      seed: DEFAULT_CONTRACT_SEED,
      numRuns: DEFAULT_CONTRACT_NUM_RUNS,
    });
    expect(inProc.checkedFunctions).toBe(3);
    expect(inProc.specQuestions.length).toBeGreaterThanOrEqual(1);

    const emptyQ = inProc.specQuestions.find(q => q.exportName === 'requireNonEmpty');
    expect(emptyQ).toBeDefined();
    expect(emptyQ!.seed).toBe(42);
    expect(emptyQ!.replayPath.length).toBeGreaterThan(0);
    // fast-check shrinks failing array to []
    expect(emptyQ!.counterexample).toEqual([[]]);
    expect(emptyQ!.id).toMatch(/^sq_[0-9a-f]{12}$/);

    // Deterministic ID across repeated runs with same seed
    const checkAgain = await runFunctionContractCheck(
      (items: unknown) => {
        if ((items as number[]).length === 0) throw new Error('empty array');
      },
      { name: 'requireNonEmpty', isDefault: false, line: 1, endLine: 5, params: [{ name: 'items', optional: false, type: { kind: 'array', element: { kind: 'number' } } }] },
      'src/calc.ts',
      { seed: 42, numRuns: 100 },
    );
    expect(checkAgain.passed).toBe(false);
    expect(checkAgain.specQuestion?.id).toBe(emptyQ!.id);
    expect(checkAgain.specQuestion?.replayPath).toBe(emptyQ!.replayPath);
  });

  it('executes bounded isolated subprocess checks and persists spec_questions.json and skipped.json atomically', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(
      join(dir, 'src', 'buggy.ts'),
      `
      export function firstChar(s: string): string {
        if (s.length === 0) throw new Error('empty string not allowed');
        return s[0]!;
      }
      export function genericSkip<T>(v: T): T { return v; }
      `,
      'utf8',
    );
    await writeFile(
      join(dir, 'src', 'unsafe.ts'),
      `import { execFile } from 'node:child_process';\nexport const run = (s: string) => execFile(s);\n`,
      'utf8',
    );
    await writeFile(
      join(dir, 'src', 'hang.ts'),
      `export function spin(n: number): number { while (n === n) {} return n; }\n`,
      'utf8',
    );

    const specQuestionsPath = join(dir, 'runs', 'r1', 'spec_questions.json');
    const skippedPath = join(dir, 'runs', 'r1', 'skipped.json');

    const result = await runContractGuard({
      repoPath: dir,
      targets: ['src/buggy.ts', 'src/unsafe.ts', 'src/hang.ts'],
      seed: 42,
      numRuns: 100,
      timeoutMs: 1_500,
      specQuestionsPath,
      skippedPath,
    });

    expect(result.specQuestions.some(q => q.exportName === 'firstChar' && q.counterexample[0] === '')).toBe(true);
    expect(result.skipped.some(s => s.file === 'src/buggy.ts' && s.reasonCode === 'UNSUPPORTED_GENERIC')).toBe(true);
    expect(result.skipped.some(s => s.file === 'src/unsafe.ts' && s.reasonCode === 'UNSAFE_MODULE')).toBe(true);
    expect(result.skipped.some(s => s.file === 'src/hang.ts' && s.reasonCode === 'EXECUTION_TIMEOUT')).toBe(true);

    const persistedQ = await loadPersistedSpecQuestions(specQuestionsPath);
    const persistedSkip = await loadPersistedSkipped(skippedPath);
    expect(persistedQ).toEqual(result.specQuestions);
    expect(persistedSkip).toEqual(result.skipped);

    const rawQ = JSON.parse(await readFile(specQuestionsPath, 'utf8')) as { seed: number; numRuns: number };
    expect(rawQ.seed).toBe(42);
    expect(rawQ.numRuns).toBe(100);

    // Re-running merges with existing spec_questions.json and skipped.json
    const merged = await runContractGuard({
      repoPath: dir,
      targets: ['src/buggy.ts'],
      specQuestionsPath,
      skippedPath,
    });
    expect(merged.skipped.some(s => s.file === 'src/unsafe.ts')).toBe(true);

    // Worker CLI helper unit test
    let workerOut = '';
    await runContractGuardWorkerCli([dir, 'src/buggy.ts', '42', '10'], (t) => { workerOut += t; });
    expect(JSON.parse(workerOut).checkedFunctions).toBe(1);
    await expect(runContractGuardWorkerCli([])).rejects.toThrow('Usage:');
  }, 15_000);

  it('covers unions, Array<T>, default exports, zero-arg checks, deep nesting, and impure Date/rest/destructured skips', async () => {
    const dir = await makeTempDir('cg-edges-');
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(
      join(dir, 'src', 'edges.ts'),
      `
      export default function defFn(x: number | undefined, arr: Array<boolean>): number {
        return (x ?? 0) + arr.length;
      }
      export function zeroThrow(): number { throw new Error('boom'); }
      export function zeroOk(): number { return 1; }
      export function restFn(...xs: number[]): number { return xs.length; }
      export function destructFn({ a }: { a: number }): number { return a; }
      export function* genFn(n: number) { yield n; }
      export function dateNowFn(n: number): number { return n + Date.now(); }
      export function newDateFn(n: number): number { return n + new Date().getTime(); }
      export function deepFn(x: { a: { b: { c: { d: number } } } }): number { return x.a.b.c.d; }
      export function unionBad(x: number | string): number { return typeof x === 'number' ? x : x.length; }
      export function mapBad(m: Map<string, number>): number { return m.size; }
      `,
      'utf8',
    );
    const res = await runModuleContractsInProcess({ repoPath: dir, file: 'src/edges.ts', seed: 42, numRuns: 20 });
    expect(res.checkedFunctions).toBe(3);
    expect(res.specQuestions.some(q => q.exportName === 'zeroThrow')).toBe(true);
    const reasons = new Map(res.skipped.map(s => [s.exportName, s.reasonCode]));
    expect(reasons.get('restFn')).toBe('UNSUPPORTED_TYPE');
    expect(reasons.get('destructFn')).toBe('UNSUPPORTED_TYPE');
    expect(reasons.get('genFn')).toBe('UNSUPPORTED_TYPE');
    expect(reasons.get('dateNowFn')).toBe('IMPURE_FUNCTION');
    expect(reasons.get('newDateFn')).toBe('IMPURE_FUNCTION');
    expect(reasons.get('deepFn')).toBe('UNSUPPORTED_TYPE');
    expect(reasons.get('unionBad')).toBe('UNSUPPORTED_TYPE');
    expect(reasons.get('mapBad')).toBe('UNSUPPORTED_GENERIC');
  });
});
