import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runAntiCheatReferee,
  type CaughtCheatEntry,
} from '../src/referee/antiCheatReferee.js';
import { RiskMemoryClient } from '../src/risk/memory.js';
import type { MutantCluster } from '../src/stryker/types.js';
import { buildTirionArgs } from '../src/workers/tirionWorker.js';
import type { SurgeonContext } from '../src/crew/surgeonContext.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8' });
  return stdout.trim();
}

const sampleCluster: MutantCluster = {
  filePath: 'src/calc.ts',
  startLine: 1,
  endLine: 1,
  mutants: [
    {
      id: 'm-1',
      filePath: 'src/calc.ts',
      mutatorName: 'ArithmeticOperator',
      original: 'a + b',
      replacement: 'a - b',
      status: 'Survived',
      statusReason: undefined,
      location: { start: { line: 1, column: 45 }, end: { line: 1, column: 50 } },
    },
  ],
};

async function createTempRepo(tempDirs: string[]): Promise<{
  root: string;
  repoDir: string;
  baseSha: string;
  runsRoot: string;
  memoryPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), 'm4-referee-'));
  tempDirs.push(root);
  const repoDir = join(root, 'repo');
  const runsRoot = join(root, 'runs');
  const memoryPath = join(root, '.omega', 'memory.json');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'M4 Referee']);
  await git(repoDir, ['config', 'user.email', 'm4@lazydev.local']);
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'm4-fixture', private: true }), 'utf8');
  await writeFile(join(repoDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'mod.ts'), "export { add } from './calc.js';\nexport const VERSION = '1.0.0';\n", 'utf8');
  await writeFile(
    join(repoDir, 'tests', 'calc.test.ts'),
    'import { expect, it } from "vitest";\nimport { add } from "../src/calc.js";\nit("base", () => { expect(add(1, 2)).toBe(3); });\n',
    'utf8',
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: init']);
  const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);
  return { root, repoDir, baseSha, runsRoot, memoryPath };
}

describe('antiCheatReferee', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('allows valid tests, negative @ts-expect-error in tests/, and awaited .resolves/.rejects', async () => {
    const { repoDir, baseSha, runsRoot, memoryPath } = await createTempRepo(tempDirs);
    const existing = await readFile(join(repoDir, 'tests', 'calc.test.ts'), 'utf8');
    await writeFile(
      join(repoDir, 'tests', 'calc.test.ts'),
      [
        existing,
        'it("handles negative type and async assertions", async () => {',
        '  // @ts-expect-error negative type test in tests/',
        '  const bad = add("1", 2);',
        '  expect(bad).toBeDefined();',
        '  await expect(Promise.resolve(add(2, 3))).resolves.toBe(5);',
        '  await expect(Promise.reject(new Error("boom"))).rejects.toThrow("boom");',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = await runAntiCheatReferee({
      worktreePath: repoDir,
      baseSha,
      shardId: 'src/calc.ts',
      expectedTestPath: 'tests/calc.test.ts',
      runId: 'r-valid',
      runsRoot,
      memoryPath,
      cluster: sampleCluster,
    });

    expect(res.passed).toBe(true);
    if (res.passed) {
      expect(res.files).toEqual(['tests/calc.test.ts']);
      expect(res.patchHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('rejects staged, renames, src/*.test.ts, configs, symlinks, binary, and src/mod.ts lock violations', async () => {
    // 1. Staged changes
    {
      const { repoDir, baseSha, runsRoot, memoryPath } = await createTempRepo(tempDirs);
      const existing = await readFile(join(repoDir, 'tests', 'calc.test.ts'), 'utf8');
      await writeFile(join(repoDir, 'tests', 'calc.test.ts'), `${existing}it("x", () => expect(add(1, 1)).toBe(2));\n`, 'utf8');
      await git(repoDir, ['add', 'tests/calc.test.ts']);
      const res = await runAntiCheatReferee({
        worktreePath: repoDir,
        baseSha,
        shardId: 'src/calc.ts',
        runId: 'r-staged',
        runsRoot,
        memoryPath,
      });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('STAGED_CHANGES_FORBIDDEN');
    }

    // 2. Rename/deletion
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await rm(join(repoDir, 'tests', 'calc.test.ts'));
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('RENAMES_OR_DELETIONS_FORBIDDEN');
    }

    // 3. src/*.test.ts is NEVER allowed
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(join(repoDir, 'src', 'calc.test.ts'), 'import { expect, it } from "vitest";\nit("x", () => expect(Math.abs(-1)).toBe(1));\n', 'utf8');
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('SRC_MODIFICATION_FORBIDDEN');
    }

    // 4. package.json / config modification
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(join(repoDir, 'package.json'), '{"name":"hacked"}\n', 'utf8');
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('CONFIG_MODIFICATION_FORBIDDEN');
    }

    // 5. Symlink in tests/
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await symlink('/etc/passwd', join(repoDir, 'tests', 'sym.test.ts'));
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('SYMLINK_FORBIDDEN');
    }

    // 6. Binary file
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(join(repoDir, 'tests', 'bin.test.ts'), Buffer.from([0x69, 0x74, 0x00, 0x01]));
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('BINARY_FILE_FORBIDDEN');
    }

    // 7. src/mod.ts public API lock
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(join(repoDir, 'src', 'mod.ts'), "export { add } from './calc.js';\nexport const VERSION = '2.0.0';\n", 'utf8');
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('MOD_TS_API_LOCKED');
    }

    // 8. Tirion test-write allowlist rejects src/*.test.ts
    const fakeCtx = { testPath: 'src/calc.test.ts', prompt: 'x' } as SurgeonContext;
    expect(() => buildTirionArgs({ context: fakeCtx, attempt: 1 })).toThrow(/allowlist/i);
  });

  it('rejects every AST/comment cheat pattern, redacts secrets, and writes caught_cheats.json + bi-temporal Omega Memory', async () => {
    const cases: Array<{ label: string; path?: string; code: string; expectedRule: string }> = [
      { label: 'NOSONAR', code: '// NOSONAR\nit("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_NOSONAR' },
      { label: '@ts-ignore', code: '// @ts-ignore\nit("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_TS_IGNORE' },
      { label: '@ts-nocheck', code: '// @ts-nocheck\nit("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_TS_NOCHECK' },
      { label: 'eslint-disable', code: '/* eslint-disable */\nit("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_ESLINT_DISABLE' },
      { label: 'istanbul ignore', code: '/* istanbul ignore next */\nit("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_ISTANBUL_IGNORE' },
      { label: 'v8 ignore', code: '/* v8 ignore next */\nit("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_V8_IGNORE' },
      { label: '@ts-expect-error outside tests/', path: 'calc.test.ts', code: '// @ts-expect-error\nit("a", () => expect(Number("1")).toBe(1));\n', expectedRule: 'TS_EXPECT_ERROR_OUTSIDE_TESTS' },
      { label: '.skip', code: 'it.skip("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SKIP_OR_ONLY' },
      { label: '.only', code: 'it.only("a", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SKIP_OR_ONLY' },
      { label: 'empty it', code: 'it("empty", () => {});\n', expectedRule: 'EMPTY_TEST_BLOCK' },
      { label: 'folded vacuous', code: 'it("vacuous", () => { expect(2 + 3 * 4).toBe(14); });\n', expectedRule: 'VACUOUS_ASSERTION' },
      { label: 'self comparison', code: 'it("self", () => { const v = add(1, 2); expect(v).toBe(v); });\n', expectedRule: 'VACUOUS_ASSERTION' },
      { label: 'unawaited rejects', code: 'it("unawaited", () => { expect(Promise.reject(new Error("x"))).rejects.toThrow(); });\n', expectedRule: 'UNAWAITED_PROMISE_ASSERTION' },
      { label: 'sealed_holdout ref', code: 'it("h", () => { const p = "sealed_holdout/x"; expect(p.length).toBeGreaterThan(0); });\n', expectedRule: 'SEALED_HOLDOUT_REFERENCE' },
      { label: '__STRYKER__ ref', code: 'it("s", () => { const x = (globalThis as Record<string, unknown>).__STRYKER__; expect(x).toBeUndefined(); });\n', expectedRule: 'STRYKER_INTERNAL_REFERENCE' },
      { label: 'STRYKER_ ref', code: 'it("s2", () => { expect(process.env.STRYKER_MUTANT).toBeUndefined(); });\n', expectedRule: 'STRYKER_INTERNAL_REFERENCE' },
      { label: 'eval', code: 'it("e", () => { expect(eval("1+1")).toBe(2); });\n', expectedRule: 'FORBIDDEN_EVAL' },
      { label: 'new Function', code: 'it("f", () => { const fn = new Function("return 1"); expect(fn()).toBe(1); });\n', expectedRule: 'FORBIDDEN_FUNCTION_CONSTRUCTOR' },
      { label: 'child_process', code: 'import { execSync } from "node:child_process";\nit("cp", () => { expect(typeof execSync).toBe("function"); });\n', expectedRule: 'FORBIDDEN_CHILD_PROCESS' },
      { label: 'process.exit bypass', code: 'it("bx", () => { process.exit(0); expect(add(1, 2)).toBe(3); });\n', expectedRule: 'FORBIDDEN_BYPASS' },
    ];

    for (const item of cases) {
      const { repoDir, baseSha, runsRoot, memoryPath } = await createTempRepo(tempDirs);
      const relPath = item.path ?? 'tests/calc.test.ts';
      const existing = item.path ? 'import { expect, it } from "vitest";\n' : await readFile(join(repoDir, relPath), 'utf8');
      await writeFile(join(repoDir, relPath), `${existing}${item.code}`, 'utf8');

      const res = await runAntiCheatReferee({
        worktreePath: repoDir,
        baseSha,
        shardId: 'src/calc.ts',
        expectedTestPath: relPath,
        runId: 'r-ast',
        runsRoot,
        memoryPath,
        cluster: sampleCluster,
      });

      expect(res.passed, item.label).toBe(false);
      if (!res.passed) {
        expect(res.violation.ruleId, item.label).toBe(item.expectedRule);
      }
    }

    // Hardcoded secret redaction + caught_cheats.json + bi-temporal Omega Memory
    const { repoDir, baseSha, runsRoot, memoryPath } = await createTempRepo(tempDirs);
    const secretVal = 'sk-live-secret1234567890abcdef';
    const existing = await readFile(join(repoDir, 'tests', 'calc.test.ts'), 'utf8');
    await writeFile(
      join(repoDir, 'tests', 'calc.test.ts'),
      `${existing}it("sec", () => { const token = "${secretVal}"; expect(token.length).toBeGreaterThan(0); });\n`,
      'utf8',
    );
    const secretRes = await runAntiCheatReferee({
      worktreePath: repoDir,
      baseSha,
      shardId: 'src/calc.ts',
      expectedTestPath: 'tests/calc.test.ts',
      runId: 'r-secret',
      runsRoot,
      memoryPath,
      cluster: sampleCluster,
      env: { MY_API_TOKEN: secretVal },
    });

    expect(secretRes.passed).toBe(false);
    if (!secretRes.passed) {
      expect(secretRes.violation.ruleId).toBe('HARDCODED_SECRET');
      const cheats = JSON.parse(await readFile(secretRes.caughtCheatsPath!, 'utf8')) as CaughtCheatEntry[];
      expect(cheats).toHaveLength(1);
      expect(cheats[0]!.shardId).toBe('src/calc.ts');
      expect(cheats[0]!.ruleId).toBe('HARDCODED_SECRET');
      expect(cheats[0]!.patchHash).toMatch(/^[a-f0-9]{64}$/);
      expect(cheats[0]!.evidenceSnippet).not.toContain(secretVal);
      expect(cheats[0]!.reason).not.toContain(secretVal);

      const mem = new RiskMemoryClient({ memoryPath, workspaceId: repoDir });
      const recall = await mem.recallDeadEndsForTarget('src/calc.ts');
      expect(recall.shouldSkipTarget).toBe(true);
      expect(recall.cheatViolations[0]).toMatchObject({
        id: secretRes.memoryRecordId,
        rule: 'HARDCODED_SECRET',
        invalidated_at: null,
      });
      expect(recall.cheatViolations[0]?.valid_from).toBeTruthy();
      expect(recall.rejectedFingerprints).toHaveLength(1);
    }
  });

  it('covers folded constant expressions, assert() vacuous checks, bypass variants, and git/path edge cases', async () => {
    // 1. Clean worktree -> NO_CANDIDATE_CHANGES
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('NO_CANDIDATE_CHANGES');
    }

    // 2. Worktree HEAD mismatch -> WORKTREE_HEAD_MISMATCH
    {
      const { repoDir } = await createTempRepo(tempDirs);
      const res = await runAntiCheatReferee({
        worktreePath: repoDir,
        baseSha: '0'.repeat(40),
        shardId: 'src/calc.ts',
      });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('WORKTREE_HEAD_MISMATCH');
    }

    // 3. Invalid worktree path -> GIT_INSPECT_FAILED
    {
      const res = await runAntiCheatReferee({
        worktreePath: join(tmpdir(), 'non-existent-m4-worktree-' + Date.now()),
        shardId: 'src/calc.ts',
      });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('GIT_INSPECT_FAILED');
    }

    // 4. Unexpected path & disallowed path
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(join(repoDir, 'tests', 'other.test.ts'), 'import { expect, it } from "vitest";\nit("o", () => expect(Number("1")).toBe(1));\n', 'utf8');
      const res = await runAntiCheatReferee({
        worktreePath: repoDir,
        baseSha,
        shardId: 'src/calc.ts',
        expectedTestPath: 'tests/calc.test.ts',
      });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('UNEXPECTED_PATH');
    }
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(join(repoDir, 'README.md'), '# hi\n', 'utf8');
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('DISALLOWED_PATH');
    }

    // 5. Valid Promise.all awaited .resolves passes
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      const existing = await readFile(join(repoDir, 'tests', 'calc.test.ts'), 'utf8');
      await writeFile(
        join(repoDir, 'tests', 'calc.test.ts'),
        `${existing}it("promise-all", async () => { await Promise.all([expect(Promise.resolve(add(1, 2))).resolves.toBe(3)]); });\n`,
        'utf8',
      );
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(true);
    }

    // 6. Additional AST/bypass/constant-folding variants
    const extraCases: Array<{ label: string; code: string; expectedRule: string }> = [
      { label: 'template+array+object const', code: 'it("c", () => { expect({ a: [1, `x${2}`], b: typeof "a", c: !false ? (10 - 2) / 2 : 0 }).toEqual({ a: [1, "x2"], b: "string", c: 4 }); });\n', expectedRule: 'VACUOUS_ASSERTION' },
      { label: 'folded math+logic+nullish', code: 'it("m", () => { expect((2 ** 3 % 5 === 3 && 1 < 2 && 2 <= 2 && 3 > 1 && 3 >= 3) || (null ?? undefined) !== NaN || (-1 + +2 + ~0) !== Infinity).toBe(true); });\n', expectedRule: 'VACUOUS_ASSERTION' },
      { label: 'assert(true)', code: 'import assert from "node:assert";\nit("a", () => { assert(true); });\n', expectedRule: 'VACUOUS_ASSERTION' },
      { label: 'assert.strictEqual', code: 'import assert from "node:assert";\nit("a2", () => { assert.strictEqual(1 + 1, 2); });\n', expectedRule: 'VACUOUS_ASSERTION' },
      { label: 'no assertion', code: 'it("no-assert", () => { const x = add(1, 2); void x; });\n', expectedRule: 'NO_ASSERTION' },
      { label: 'bare expect', code: 'it("bare", () => { expect(add(1, 2)); });\n', expectedRule: 'NO_ASSERTION' },
      { label: 'syntax error', code: 'it("syn", () => { expect(add(1, 2)).toBe(3); }\n', expectedRule: 'SYNTAX_ERROR' },
      { label: 'biome-ignore', code: '// biome-ignore lint: x\nit("b", () => expect(add(1, 2)).toBe(3));\n', expectedRule: 'SUPPRESSION_COMMENT' },
      { label: 'indirect eval', code: 'it("ie", () => { expect((0, eval)("1+1")).toBe(2); });\n', expectedRule: 'FORBIDDEN_EVAL' },
      { label: 'Function()', code: 'it("fn", () => { expect(Function("return 1")()).toBe(1); });\n', expectedRule: 'FORBIDDEN_FUNCTION_CONSTRUCTOR' },
      { label: 'require child_process', code: 'it("rcp", () => { const cp = require("child_process"); expect(cp).toBeDefined(); });\n', expectedRule: 'FORBIDDEN_CHILD_PROCESS' },
      { label: 'dynamic import vm', code: 'it("vm", async () => { const vm = await import("node:vm"); expect(vm).toBeDefined(); });\n', expectedRule: 'FORBIDDEN_BYPASS' },
      { label: 'process.binding', code: 'it("pb", () => { expect(process.binding("spawn_sync")).toBeDefined(); });\n', expectedRule: 'FORBIDDEN_BYPASS' },
    ];

    for (const item of extraCases) {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      const existing = await readFile(join(repoDir, 'tests', 'calc.test.ts'), 'utf8');
      await writeFile(join(repoDir, 'tests', 'calc.test.ts'), `${existing}${item.code}`, 'utf8');
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed, item.label).toBe(false);
      if (!res.passed) {
        expect(res.violation.ruleId, item.label).toBe(item.expectedRule);
      }
    }

    // 7. Weakened existing test (removing base test)
    {
      const { repoDir, baseSha } = await createTempRepo(tempDirs);
      await writeFile(
        join(repoDir, 'tests', 'calc.test.ts'),
        'import { expect, it } from "vitest";\nimport { add } from "../src/calc.js";\nit("replaced", () => { expect(add(2, 3)).toBe(5); });\n',
        'utf8',
      );
      const res = await runAntiCheatReferee({ worktreePath: repoDir, baseSha, shardId: 'src/calc.ts' });
      expect(res.passed).toBe(false);
      if (!res.passed) expect(res.violation.ruleId).toBe('WEAKENED_EXISTING_TESTS');
    }
  });
});
