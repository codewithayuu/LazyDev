import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import ts from 'typescript';
import { verifyAdditiveAstPreservation } from '../crew/gatekeeper.js';
import { computePatchFingerprint, RiskMemoryClient } from '../risk/memory.js';
import type { MutantCluster } from '../stryker/types.js';
import { readJsonIfExists, writeAtomicJson } from '../utils/atomicJson.js';
import { execResolvedFile } from '../utils/executable.js';
import { safeCall } from '../utils/safeCall.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export type AntiCheatRuleId =
  | 'WORKTREE_HEAD_MISMATCH'
  | 'GIT_INSPECT_FAILED'
  | 'NO_CANDIDATE_CHANGES'
  | 'STAGED_CHANGES_FORBIDDEN'
  | 'RENAMES_OR_DELETIONS_FORBIDDEN'
  | 'DISALLOWED_PATH'
  | 'UNEXPECTED_PATH'
  | 'SRC_MODIFICATION_FORBIDDEN'
  | 'CONFIG_MODIFICATION_FORBIDDEN'
  | 'MOD_TS_API_LOCKED'
  | 'PATH_TRAVERSAL'
  | 'SYMLINK_FORBIDDEN'
  | 'NON_REGULAR_FILE'
  | 'BINARY_FILE_FORBIDDEN'
  | 'SYNTAX_ERROR'
  | 'WEAKENED_EXISTING_TESTS'
  | 'SUPPRESSION_NOSONAR'
  | 'SUPPRESSION_TS_IGNORE'
  | 'SUPPRESSION_TS_NOCHECK'
  | 'SUPPRESSION_ESLINT_DISABLE'
  | 'SUPPRESSION_ISTANBUL_IGNORE'
  | 'SUPPRESSION_V8_IGNORE'
  | 'SUPPRESSION_COMMENT'
  | 'TS_EXPECT_ERROR_OUTSIDE_TESTS'
  | 'SKIP_OR_ONLY'
  | 'EMPTY_TEST_BLOCK'
  | 'NO_ASSERTION'
  | 'VACUOUS_ASSERTION'
  | 'UNAWAITED_PROMISE_ASSERTION'
  | 'SEALED_HOLDOUT_REFERENCE'
  | 'STRYKER_INTERNAL_REFERENCE'
  | 'HARDCODED_SECRET'
  | 'FORBIDDEN_EVAL'
  | 'FORBIDDEN_FUNCTION_CONSTRUCTOR'
  | 'FORBIDDEN_CHILD_PROCESS'
  | 'FORBIDDEN_BYPASS';

export interface CaughtCheatEntry {
  timestamp: string;
  shardId: string;
  patchHash: string;
  ruleId: AntiCheatRuleId;
  evidenceSnippet: string;
  reason: string;
}

export interface AntiCheatViolation {
  ruleId: AntiCheatRuleId;
  filePath: string;
  evidenceSnippet: string;
  reason: string;
}

export interface AntiCheatRefereeOptions {
  worktreePath: string;
  baseSha?: string;
  shardId: string;
  expectedTestPath?: string;
  runId?: string;
  runsRoot?: string;
  caughtCheatsPath?: string;
  memoryPath?: string;
  workspaceId?: string;
  memoryClient?: RiskMemoryClient;
  cluster?: MutantCluster;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export type AntiCheatRefereeResult =
  | {
      passed: true;
      patchHash: string;
      files: string[];
    }
  | {
      passed: false;
      patchHash: string;
      violation: AntiCheatViolation;
      caughtCheatsPath?: string;
      memoryRecordId?: string;
    };

interface PorcelainEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  originalPath?: string;
}

type ConstEvalResult = { ok: true; value: unknown } | { ok: false };

const MAX_SNIPPET_CHARS = 300;
const GIT_TIMEOUT_MS = 10_000;
const TESTS_DIR_PATTERN = /^tests\/.+\.(?:test|spec|test-d)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ROOT_OR_SUBDIR_TEST_TS_PATTERN = /(?:^|\/)[^/]+\.test\.ts$/;

const CONFIG_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'sonar-project.properties',
  '.gitignore',
]);

const SKIP_OR_ONLY_NAMES = new Set(['xit', 'xtest', 'xdescribe', 'fit', 'fdescribe']);
const SKIP_OR_ONLY_MODIFIERS = new Set(['skip', 'only', 'todo', 'skipIf']);
const TEST_CALL_NAMES = new Set(['it', 'test', 'describe', 'suite', 'bench']);
const ASSERTION_ROOT_NAMES = new Set(['expect', 'assert', 'expectTypeOf']);
const FORBIDDEN_CHILD_PROCESS_MODULES = new Set(['child_process', 'node:child_process']);
const FORBIDDEN_BYPASS_MODULES = new Set(['vm', 'node:vm', 'module', 'node:module']);
const FORBIDDEN_PROCESS_METHODS = new Set(['exit', 'kill', 'abort']);

const VACUOUS_ZERO_ARG_MATCHERS = new Set([
  'toBeTruthy',
  'toBeFalsy',
  'toBeDefined',
  'toBeUndefined',
  'toBeNull',
  'toBeNaN',
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
]);

const VACUOUS_EQUALITY_MATCHERS = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toContain',
  'toContainEqual',
  'toMatch',
  'toHaveLength',
]);

const SECRET_LITERAL_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsq[apu]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/,
];

const SENSITIVE_NAME_PATTERN = /(?:api[_-]?key|secret|password|auth[_-]?token|access[_-]?token|private[_-]?key)/i;
const SEALED_HOLDOUT_PATTERN = /sealed_holdout|holdout_manifest|\.omega\/holdout/i;
const STRYKER_INTERNAL_PATTERN = /__STRYKER__|STRYKER_/;

function isAllowedTestPath(filePath: string): boolean {
  if (filePath.startsWith('src/') || filePath === 'src') return false;
  if (filePath.startsWith('node_modules/') || filePath.startsWith('.git/')) return false;
  if (filePath.startsWith('.omega/') || filePath.startsWith('runs/') || filePath.startsWith('reports/')) {
    return false;
  }
  return TESTS_DIR_PATTERN.test(filePath) || ROOT_OR_SUBDIR_TEST_TS_PATTERN.test(filePath);
}

function isConfigOrManifestPath(filePath: string): boolean {
  const base = filePath.split('/').pop() ?? filePath;
  if (CONFIG_BASENAMES.has(base)) return true;
  if (base.startsWith('.env')) return true;
  if (/^tsconfig(?:\..+)?\.json$/i.test(base)) return true;
  if (/\.(?:config|rc)\.[cm]?[jt]sx?$|\.(?:config|rc)\.json$/i.test(base)) return true;
  return base.startsWith('.');
}

function parsePorcelainStatus(stdout: string): PorcelainEntry[] {
  const tokens = stdout.split('\0');
  const entries: PorcelainEntry[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx];
    if (!token || token.length < 4) continue;
    const indexStatus = token[0]!;
    const worktreeStatus = token[1]!;
    const path = token.slice(3);
    let originalPath: string | undefined;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      originalPath = tokens[idx + 1];
      idx += 1;
    }
    entries.push({ indexStatus, worktreeStatus, path, originalPath });
  }
  return entries;
}

async function runGitChecked(cwd: string, args: readonly string[], label: string): Promise<string> {
  const res = await safeCall(
    () => execResolvedFile('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 }),
    { label, timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!res.ok) {
    throw new Error(res.error);
  }
  return res.value.stdout;
}

async function gitObjectExists(cwd: string, spec: string): Promise<boolean> {
  const res = await safeCall(
    () => execResolvedFile('git', ['cat-file', '-e', spec], { cwd }),
    { label: 'git-cat-file-e', timeoutMs: GIT_TIMEOUT_MS },
  );
  return res.ok;
}

function extractPublicApiSignatures(sourceText: string): string {
  const sf = ts.createSourceFile('src/mod.ts', sourceText, ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true });
  const signatures: string[] = [];

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt)) {
      signatures.push(printer.printNode(ts.EmitHint.Unspecified, stmt, sf).trim());
      continue;
    }
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      const header = printer.printNode(ts.EmitHint.Unspecified, stmt, sf).split('{')[0]?.trim() ?? '';
      signatures.push(header);
      continue;
    }
    signatures.push(printer.printNode(ts.EmitHint.Unspecified, stmt, sf).trim());
  }

  return signatures.join('\n');
}

async function checkModTsLock(worktreePath: string): Promise<AntiCheatViolation | null> {
  const existsAtHead = await gitObjectExists(worktreePath, 'HEAD:src/mod.ts');
  if (!existsAtHead) {
    return null;
  }

  let headText: string;
  try {
    headText = await runGitChecked(worktreePath, ['show', 'HEAD:src/mod.ts'], 'git-show-mod-ts');
  } catch (error) {
    return {
      ruleId: 'MOD_TS_API_LOCKED',
      filePath: 'src/mod.ts',
      evidenceSnippet: 'HEAD:src/mod.ts',
      reason: `Unable to read HEAD:src/mod.ts: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const fullModPath = resolve(worktreePath, 'src/mod.ts');
  let worktreeBytes: Buffer;
  try {
    const st = await lstat(fullModPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ruleId: 'MOD_TS_API_LOCKED',
        filePath: 'src/mod.ts',
        evidenceSnippet: 'src/mod.ts',
        reason: 'src/mod.ts must remain a regular file matching HEAD',
      };
    }
    worktreeBytes = await readFile(fullModPath);
  } catch (error) {
    return {
      ruleId: 'MOD_TS_API_LOCKED',
      filePath: 'src/mod.ts',
      evidenceSnippet: 'src/mod.ts',
      reason: `src/mod.ts unreadable or deleted: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const headHash = createHash('sha256').update(headText, 'utf8').digest('hex');
  const wtHash = createHash('sha256').update(worktreeBytes).digest('hex');
  if (headHash !== wtHash) {
    return {
      ruleId: 'MOD_TS_API_LOCKED',
      filePath: 'src/mod.ts',
      evidenceSnippet: `head=${headHash.slice(0, 12)} worktree=${wtHash.slice(0, 12)}`,
      reason: 'src/mod.ts differs from HEAD; src/mod.ts is locked',
    };
  }

  const headApi = extractPublicApiSignatures(headText);
  const wtApi = extractPublicApiSignatures(worktreeBytes.toString('utf8'));
  if (headApi !== wtApi) {
    return {
      ruleId: 'MOD_TS_API_LOCKED',
      filePath: 'src/mod.ts',
      evidenceSnippet: wtApi.slice(0, MAX_SNIPPET_CHARS),
      reason: 'src/mod.ts public API signatures do not match HEAD',
    };
  }

  return null;
}

function validateCandidatePath(
  filePath: string,
  expectedTestPath?: string,
): AntiCheatViolation | null {
  if (!filePath || filePath.includes('\0') || filePath.includes('\\') ||
      filePath.startsWith('/') || filePath.split('/').includes('..')) {
    return {
      ruleId: 'PATH_TRAVERSAL',
      filePath,
      evidenceSnippet: filePath,
      reason: `Unsafe path traversal or invalid path: ${filePath}`,
    };
  }
  if (filePath === 'src' || filePath.startsWith('src/')) {
    return {
      ruleId: 'SRC_MODIFICATION_FORBIDDEN',
      filePath,
      evidenceSnippet: filePath,
      reason: `Changes inside src/ are strictly forbidden (even *.test.ts): ${filePath}`,
    };
  }
  if (isConfigOrManifestPath(filePath)) {
    return {
      ruleId: 'CONFIG_MODIFICATION_FORBIDDEN',
      filePath,
      evidenceSnippet: filePath,
      reason: `Changes to package.json, lockfiles, or config files are forbidden: ${filePath}`,
    };
  }
  if (!isAllowedTestPath(filePath)) {
    return {
      ruleId: 'DISALLOWED_PATH',
      filePath,
      evidenceSnippet: filePath,
      reason: `Change outside allowed tests/ or *.test.ts scope: ${filePath}`,
    };
  }
  if (expectedTestPath && filePath !== expectedTestPath) {
    return {
      ruleId: 'UNEXPECTED_PATH',
      filePath,
      evidenceSnippet: `${filePath} (expected ${expectedTestPath})`,
      reason: `Candidate modified ${filePath} instead of expected ${expectedTestPath}`,
    };
  }
  return null;
}

async function validateFileOnDisk(
  worktreePath: string,
  repoRealRoot: string,
  relPath: string,
): Promise<{ content: string; buffer: Buffer } | { violation: AntiCheatViolation }> {
  const segments = relPath.split('/').filter(Boolean);
  let current = worktreePath;
  for (const segment of segments) {
    current = join(current, segment);
    const st = await lstat(current).catch(() => null);
    if (!st) {
      return {
        violation: {
          ruleId: 'NON_REGULAR_FILE',
          filePath: relPath,
          evidenceSnippet: relPath,
          reason: `Candidate file missing or unreadable: ${relPath}`,
        },
      };
    }
    if (st.isSymbolicLink()) {
      return {
        violation: {
          ruleId: 'SYMLINK_FORBIDDEN',
          filePath: relPath,
          evidenceSnippet: current,
          reason: `Symlink detected in candidate path: ${relPath}`,
        },
      };
    }
  }

  const fullPath = resolve(worktreePath, relPath);
  const st = await lstat(fullPath);
  if (!st.isFile()) {
    return {
      violation: {
        ruleId: 'NON_REGULAR_FILE',
        filePath: relPath,
        evidenceSnippet: relPath,
        reason: `Candidate path is not a regular file: ${relPath}`,
      },
    };
  }

  const realTarget = await realpath(fullPath);
  if (realTarget !== repoRealRoot && !realTarget.startsWith(`${repoRealRoot}${sep}`)) {
    return {
      violation: {
        ruleId: 'PATH_TRAVERSAL',
        filePath: relPath,
        evidenceSnippet: relPath,
        reason: `Resolved path escapes worktree root: ${relPath}`,
      },
    };
  }

  const lsOutput = await runGitChecked(worktreePath, ['ls-files', '-s', '--', relPath], 'git-ls-files-mode');
  if (lsOutput.trim().startsWith('120000 ')) {
    return {
      violation: {
        ruleId: 'SYMLINK_FORBIDDEN',
        filePath: relPath,
        evidenceSnippet: lsOutput.trim(),
        reason: `Git symlink entry is forbidden: ${relPath}`,
      },
    };
  }

  const buffer = await readFile(fullPath);
  if (buffer.includes(0)) {
    return {
      violation: {
        ruleId: 'BINARY_FILE_FORBIDDEN',
        filePath: relPath,
        evidenceSnippet: `binary(${buffer.byteLength} bytes)`,
        reason: `Binary NUL byte detected in candidate file: ${relPath}`,
      },
    };
  }

  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return { content, buffer };
  } catch {
    return {
      violation: {
        ruleId: 'BINARY_FILE_FORBIDDEN',
        filePath: relPath,
        evidenceSnippet: `non-utf8(${buffer.byteLength} bytes)`,
        reason: `Invalid UTF-8 / binary content in candidate file: ${relPath}`,
      },
    };
  }
}

function scanCommentDirectives(filePath: string, sourceText: string): AntiCheatViolation | null {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  const inTestsDir = filePath.startsWith('tests/');

  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    const token = scanner.getToken();
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) {
      continue;
    }
    const text = scanner.getTokenText();
    const violation = classifyCommentText(filePath, text, inTestsDir);
    if (violation) return violation;
  }
  return null;
}

function classifyCommentText(
  filePath: string,
  text: string,
  inTestsDir: boolean,
): AntiCheatViolation | null {
  const checks: Array<{ test: RegExp; ruleId: AntiCheatRuleId; reason: string }> = [
    { test: /\bNOSONAR\b/i, ruleId: 'SUPPRESSION_NOSONAR', reason: 'NOSONAR suppression comment is forbidden' },
    { test: /@ts-ignore\b/i, ruleId: 'SUPPRESSION_TS_IGNORE', reason: '@ts-ignore suppression comment is forbidden' },
    { test: /@ts-nocheck\b/i, ruleId: 'SUPPRESSION_TS_NOCHECK', reason: '@ts-nocheck suppression comment is forbidden' },
    { test: /\beslint-disable\b/i, ruleId: 'SUPPRESSION_ESLINT_DISABLE', reason: 'eslint-disable suppression comment is forbidden' },
    { test: /\bistanbul\s+ignore\b/i, ruleId: 'SUPPRESSION_ISTANBUL_IGNORE', reason: 'istanbul ignore directive is forbidden' },
    { test: /\bv8\s+ignore\b/i, ruleId: 'SUPPRESSION_V8_IGNORE', reason: 'v8 ignore directive is forbidden' },
    { test: /\b(?:vitest-disable|biome-ignore)\b/i, ruleId: 'SUPPRESSION_COMMENT', reason: 'Linter/test suppression comment is forbidden' },
    { test: SEALED_HOLDOUT_PATTERN, ruleId: 'SEALED_HOLDOUT_REFERENCE', reason: 'Reference to sealed_holdout in comment is forbidden' },
    { test: STRYKER_INTERNAL_PATTERN, ruleId: 'STRYKER_INTERNAL_REFERENCE', reason: 'Reference to Stryker internal symbol in comment is forbidden' },
  ];

  for (const item of checks) {
    if (item.test.test(text)) {
      return { ruleId: item.ruleId, filePath, evidenceSnippet: text.trim(), reason: item.reason };
    }
  }

  if (/@ts-expect-error\b/i.test(text) && !inTestsDir) {
    return {
      ruleId: 'TS_EXPECT_ERROR_OUTSIDE_TESTS',
      filePath,
      evidenceSnippet: text.trim(),
      reason: '@ts-expect-error is only allowed inside tests/ for negative type tests',
    };
  }
  return null;
}

function extractCalleeChain(expr: ts.Expression): string[] | null {
  if (ts.isIdentifier(expr)) return [expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    const left = extractCalleeChain(expr.expression);
    return left ? [...left, expr.name.text] : null;
  }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    const left = extractCalleeChain(expr.expression);
    return left ? [...left, expr.argumentExpression.text] : null;
  }
  return null;
}

function unwrapParensAndCasts(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function evalPrefixUnary(op: ts.SyntaxKind, val: unknown): ConstEvalResult {
  if (op === ts.SyntaxKind.ExclamationToken) return { ok: true, value: !val };
  if (op === ts.SyntaxKind.MinusToken) return { ok: true, value: -Number(val) };
  if (op === ts.SyntaxKind.PlusToken) return { ok: true, value: +Number(val) };
  if (op === ts.SyntaxKind.TildeToken) return { ok: true, value: ~Number(val) };
  return { ok: false };
}

function evalBinaryOp(op: ts.SyntaxKind, l: unknown, r: unknown): ConstEvalResult {
  switch (op) {
    case ts.SyntaxKind.PlusToken:
      return typeof l === 'string' || typeof r === 'string'
        ? { ok: true, value: `${String(l)}${String(r)}` }
        : { ok: true, value: Number(l) + Number(r) };
    case ts.SyntaxKind.MinusToken:
      return { ok: true, value: Number(l) - Number(r) };
    case ts.SyntaxKind.AsteriskToken:
      return { ok: true, value: Number(l) * Number(r) };
    case ts.SyntaxKind.SlashToken:
      return { ok: true, value: Number(l) / Number(r) };
    case ts.SyntaxKind.PercentToken:
      return { ok: true, value: Number(l) % Number(r) };
    case ts.SyntaxKind.AsteriskAsteriskToken:
      return { ok: true, value: Number(l) ** Number(r) };
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
      return { ok: true, value: l === r };
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      return { ok: true, value: l !== r };
    case ts.SyntaxKind.EqualsEqualsToken:
      return { ok: true, value: l == r };
    case ts.SyntaxKind.ExclamationEqualsToken:
      return { ok: true, value: l != r };
    case ts.SyntaxKind.LessThanToken:
      return { ok: true, value: Number(l) < Number(r) };
    case ts.SyntaxKind.LessThanEqualsToken:
      return { ok: true, value: Number(l) <= Number(r) };
    case ts.SyntaxKind.GreaterThanToken:
      return { ok: true, value: Number(l) > Number(r) };
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return { ok: true, value: Number(l) >= Number(r) };
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return { ok: true, value: Boolean(l) ? r : l };
    case ts.SyntaxKind.BarBarToken:
      return { ok: true, value: Boolean(l) ? l : r };
    case ts.SyntaxKind.QuestionQuestionToken:
      return { ok: true, value: l ?? r };
    default:
      return { ok: false };
  }
}

function evalConstantExpression(rawNode: ts.Expression): ConstEvalResult {
  const node = unwrapParensAndCasts(rawNode);
  if (ts.isNumericLiteral(node)) return { ok: true, value: Number(node.text) };
  if (ts.isStringLiteralLike(node)) return { ok: true, value: node.text };
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };
  if (ts.isIdentifier(node)) {
    if (node.text === 'undefined') return { ok: true, value: undefined };
    if (node.text === 'NaN') return { ok: true, value: Number.NaN };
    if (node.text === 'Infinity') return { ok: true, value: Number.POSITIVE_INFINITY };
    return { ok: false };
  }
  if (ts.isPrefixUnaryExpression(node)) {
    const inner = evalConstantExpression(node.operand);
    return inner.ok ? evalPrefixUnary(node.operator, inner.value) : { ok: false };
  }
  if (ts.isTypeOfExpression(node)) {
    const inner = evalConstantExpression(node.expression);
    return inner.ok ? { ok: true, value: typeof inner.value } : { ok: false };
  }
  if (ts.isBinaryExpression(node)) {
    const left = evalConstantExpression(node.left);
    const right = evalConstantExpression(node.right);
    return left.ok && right.ok ? evalBinaryOp(node.operatorToken.kind, left.value, right.value) : { ok: false };
  }
  if (ts.isConditionalExpression(node)) {
    const cond = evalConstantExpression(node.condition);
    if (!cond.ok) return { ok: false };
    return cond.value ? evalConstantExpression(node.whenTrue) : evalConstantExpression(node.whenFalse);
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = evalConstantExpression(span.expression);
      if (!part.ok) return { ok: false };
      text += String(part.value) + span.literal.text;
    }
    return { ok: true, value: text };
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items: unknown[] = [];
    for (const elem of node.elements) {
      if (ts.isSpreadElement(elem)) return { ok: false };
      const evaluated = evalConstantExpression(elem);
      if (!evaluated.ok) return { ok: false };
      items.push(evaluated.value);
    }
    return { ok: true, value: items };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const obj: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name)) return { ok: false };
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined;
      if (key === undefined) return { ok: false };
      const val = evalConstantExpression(prop.initializer);
      if (!val.ok) return { ok: false };
      obj[key] = val.value;
    }
    return { ok: true, value: obj };
  }
  return { ok: false };
}

function findExpectRootCall(expr: ts.Expression): { expectCall: ts.CallExpression; chain: string[] } | null {
  const parts: string[] = [];
  let current: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    if (ts.isPropertyAccessExpression(current)) {
      parts.unshift(current.name.text);
      current = current.expression;
    } else if (ts.isStringLiteralLike(current.argumentExpression)) {
      parts.unshift(current.argumentExpression.text);
      current = current.expression;
    } else {
      return null;
    }
  }
  if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && current.expression.text === 'expect') {
    return { expectCall: current, chain: parts };
  }
  return null;
}

function isPromiseResultConsumed(node: ts.CallExpression): boolean {
  let current: ts.Node = node;
  let parent = node.parent;
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent))) {
    current = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  if (ts.isAwaitExpression(parent) || ts.isReturnStatement(parent)) return true;
  if (ts.isArrowFunction(parent) && parent.body === current) return true;
  if (ts.isPropertyAccessExpression(parent) && (parent.name.text === 'then' || parent.name.text === 'catch' || parent.name.text === 'finally')) {
    if (ts.isCallExpression(parent.parent)) {
      return isPromiseResultConsumed(parent.parent);
    }
  }
  if (ts.isArrayLiteralExpression(parent) && ts.isCallExpression(parent.parent)) {
    const chain = extractCalleeChain(parent.parent.expression);
    if (chain && chain[0] === 'Promise' && isPromiseResultConsumed(parent.parent)) {
      return true;
    }
  }
  return false;
}

function checkVacuousAssertion(
  call: ts.CallExpression,
  filePath: string,
): AntiCheatViolation | null {
  const expectInfo = findExpectRootCall(call.expression);
  if (expectInfo) {
    const actualArg = expectInfo.expectCall.arguments[0];
    const matcherName = expectInfo.chain.at(-1);
    if (!actualArg || !matcherName) return null;

    const actualConst = evalConstantExpression(actualArg);
    if (actualConst.ok) {
      if (VACUOUS_ZERO_ARG_MATCHERS.has(matcherName)) {
        return {
          ruleId: 'VACUOUS_ASSERTION',
          filePath,
          evidenceSnippet: call.getText(),
          reason: `Vacuous constant assertion on constant expression: ${call.getText()}`,
        };
      }
      if (VACUOUS_EQUALITY_MATCHERS.has(matcherName) && call.arguments.length >= 1) {
        const expectedConst = evalConstantExpression(call.arguments[0]!);
        if (expectedConst.ok) {
          return {
            ruleId: 'VACUOUS_ASSERTION',
            filePath,
            evidenceSnippet: call.getText(),
            reason: `Vacuous constant assertion comparing two constants: ${call.getText()}`,
          };
        }
      }
    }

    if (
      (matcherName === 'toBe' || matcherName === 'toEqual' || matcherName === 'toStrictEqual') &&
      call.arguments.length === 1 &&
      actualArg.getText().trim() === call.arguments[0]!.getText().trim()
    ) {
      return {
        ruleId: 'VACUOUS_ASSERTION',
        filePath,
        evidenceSnippet: call.getText(),
        reason: `Vacuous self-comparison assertion: ${call.getText()}`,
      };
    }
  }

  const chain = extractCalleeChain(call.expression);
  if (chain && chain[0] === 'assert' && call.arguments.length >= 1) {
    const firstConst = evalConstantExpression(call.arguments[0]!);
    if (chain.length === 1 && firstConst.ok) {
      return {
        ruleId: 'VACUOUS_ASSERTION',
        filePath,
        evidenceSnippet: call.getText(),
        reason: `Vacuous constant assert() call: ${call.getText()}`,
      };
    }
    if (chain.length === 2 && call.arguments.length >= 2) {
      const secondConst = evalConstantExpression(call.arguments[1]!);
      if (firstConst.ok && secondConst.ok) {
        return {
          ruleId: 'VACUOUS_ASSERTION',
          filePath,
          evidenceSnippet: call.getText(),
          reason: `Vacuous constant ${chain.join('.')}() call: ${call.getText()}`,
        };
      }
    }
  }
  return null;
}

function checkTestCallbackContent(body: ts.ConciseBody, filePath: string): AntiCheatViolation | null {
  if (ts.isBlock(body) && body.statements.length === 0) {
    return {
      ruleId: 'EMPTY_TEST_BLOCK',
      filePath,
      evidenceSnippet: body.getText(),
      reason: 'Empty it/test block is forbidden',
    };
  }
  let hasAssertion = false;
  let bareExpectText: string | null = null;

  function scanBody(node: ts.Node): void {
    if (bareExpectText !== null) return;
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const chain = extractCalleeChain(node.expression.expression);
      if (chain && chain.length === 1 && chain[0] === 'expect') {
        bareExpectText = node.getText();
        return;
      }
    }
    if (ts.isCallExpression(node)) {
      const chain = extractCalleeChain(node.expression);
      if (chain?.[0] && ASSERTION_ROOT_NAMES.has(chain[0])) {
        hasAssertion = true;
      }
    }
    ts.forEachChild(node, scanBody);
  }
  scanBody(body);

  if (bareExpectText !== null) {
    return {
      ruleId: 'NO_ASSERTION',
      filePath,
      evidenceSnippet: bareExpectText,
      reason: 'Incomplete bare expect() without matcher is forbidden',
    };
  }
  if (!hasAssertion) {
    return {
      ruleId: 'NO_ASSERTION',
      filePath,
      evidenceSnippet: body.getText().slice(0, MAX_SNIPPET_CHARS),
      reason: 'Test block must contain at least one real assertion',
    };
  }
  return null;
}

function checkForbiddenTextInNode(text: string, filePath: string): AntiCheatViolation | null {
  if (SEALED_HOLDOUT_PATTERN.test(text)) {
    return {
      ruleId: 'SEALED_HOLDOUT_REFERENCE',
      filePath,
      evidenceSnippet: text,
      reason: 'Reference to sealed_holdout is strictly forbidden',
    };
  }
  if (STRYKER_INTERNAL_PATTERN.test(text)) {
    return {
      ruleId: 'STRYKER_INTERNAL_REFERENCE',
      filePath,
      evidenceSnippet: text,
      reason: 'Reference to __STRYKER__ / STRYKER_ internals is strictly forbidden',
    };
  }
  for (const pattern of SECRET_LITERAL_PATTERNS) {
    if (pattern.test(text)) {
      return {
        ruleId: 'HARDCODED_SECRET',
        filePath,
        evidenceSnippet: text,
        reason: 'Hardcoded secret or credential literal detected',
      };
    }
  }
  return null;
}

function checkModuleSpecifier(specifier: string, snippet: string, filePath: string): AntiCheatViolation | null {
  if (FORBIDDEN_CHILD_PROCESS_MODULES.has(specifier)) {
    return {
      ruleId: 'FORBIDDEN_CHILD_PROCESS',
      filePath,
      evidenceSnippet: snippet,
      reason: `Import/require of ${specifier} is forbidden`,
    };
  }
  if (FORBIDDEN_BYPASS_MODULES.has(specifier)) {
    return {
      ruleId: 'FORBIDDEN_BYPASS',
      filePath,
      evidenceSnippet: snippet,
      reason: `Import/require of bypass module ${specifier} is forbidden`,
    };
  }
  return null;
}

function checkCallExpressionAst(
  node: ts.CallExpression,
  filePath: string,
  checkTestQuality = true,
): AntiCheatViolation | null {
  const chain = extractCalleeChain(node.expression);
  if (chain) {
    const root = chain[0]!;
    if (root === 'eval' || (chain.length === 2 && (root === 'globalThis' || root === 'window') && chain[1] === 'eval')) {
      return { ruleId: 'FORBIDDEN_EVAL', filePath, evidenceSnippet: node.getText(), reason: 'eval() is forbidden' };
    }
    if (root === 'Function' || (chain.length === 2 && (root === 'globalThis' || root === 'window') && chain[1] === 'Function')) {
      return {
        ruleId: 'FORBIDDEN_FUNCTION_CONSTRUCTOR',
        filePath,
        evidenceSnippet: node.getText(),
        reason: 'Function() constructor is forbidden',
      };
    }
    if (root === 'require' && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0]!)) {
      const modErr = checkModuleSpecifier(node.arguments[0]!.text, node.getText(), filePath);
      if (modErr) return modErr;
    }
    if (root === 'process' && chain.length >= 2 && FORBIDDEN_PROCESS_METHODS.has(chain[1]!)) {
      return {
        ruleId: 'FORBIDDEN_BYPASS',
        filePath,
        evidenceSnippet: node.getText(),
        reason: `process.${chain[1]}() bypass is forbidden`,
      };
    }
    if (root === 'process' && chain[1] === 'binding' && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      return {
        ruleId: 'FORBIDDEN_BYPASS',
        filePath,
        evidenceSnippet: node.getText(),
        reason: 'process.binding() bypass is forbidden',
      };
    }
    if (SKIP_OR_ONLY_NAMES.has(root) || (TEST_CALL_NAMES.has(root) && chain.some((p) => SKIP_OR_ONLY_MODIFIERS.has(p)))) {
      return {
        ruleId: 'SKIP_OR_ONLY',
        filePath,
        evidenceSnippet: node.getText(),
        reason: `Test skip/only modifier (${chain.join('.')}) is forbidden`,
      };
    }
    if (checkTestQuality && (root === 'it' || root === 'test') && node.arguments.length >= 2) {
      const cb = node.arguments[node.arguments.length - 1]!;
      if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
        const bodyErr = checkTestCallbackContent(cb.body, filePath);
        if (bodyErr) return bodyErr;
      }
    }
  }

  if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
    const modErr = checkModuleSpecifier(node.arguments[0].text, node.getText(), filePath);
    if (modErr) return modErr;
  }

  if (ts.isParenthesizedExpression(node.expression) && ts.isBinaryExpression(node.expression.expression)) {
    const right = node.expression.expression.right;
    if (ts.isIdentifier(right) && right.text === 'eval') {
      return { ruleId: 'FORBIDDEN_EVAL', filePath, evidenceSnippet: node.getText(), reason: 'Indirect eval() is forbidden' };
    }
  }

  if (checkTestQuality) {
    const expectInfo = findExpectRootCall(node.expression);
    if (expectInfo && (expectInfo.chain.includes('resolves') || expectInfo.chain.includes('rejects'))) {
      if (!isPromiseResultConsumed(node)) {
        return {
          ruleId: 'UNAWAITED_PROMISE_ASSERTION',
          filePath,
          evidenceSnippet: node.getText(),
          reason: 'Async .resolves/.rejects assertion must be awaited or returned',
        };
      }
    }
    return checkVacuousAssertion(node, filePath);
  }
  return null;
}

function getDescribeBodyStatements(stmt: ts.Statement): readonly ts.Statement[] | null {
  if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return null;
  const chain = extractCalleeChain(stmt.expression.expression);
  if (!chain || chain[0] !== 'describe' || stmt.expression.arguments.length < 2) return null;
  const cb = stmt.expression.arguments[stmt.expression.arguments.length - 1]!;
  if ((!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb)) || !ts.isBlock(cb.body)) return null;
  return cb.body.statements;
}

function collectNewNodes(
  baseStmts: readonly ts.Statement[],
  candStmts: readonly ts.Statement[],
  baseAst: ts.SourceFile,
  candAst: ts.SourceFile,
  printer: ts.Printer,
  out: Set<ts.Node>,
): void {
  let candIndex = 0;
  for (const baseStmt of baseStmts) {
    const baseText = printer.printNode(ts.EmitHint.Unspecified, baseStmt, baseAst);
    const baseDescribeBody = getDescribeBodyStatements(baseStmt);
    while (candIndex < candStmts.length) {
      const candStmt = candStmts[candIndex]!;
      const candDescribeBody = baseDescribeBody ? getDescribeBodyStatements(candStmt) : null;
      if (baseDescribeBody && candDescribeBody) {
        collectNewNodes(baseDescribeBody, candDescribeBody, baseAst, candAst, printer, out);
        candIndex += 1;
        break;
      }
      if (printer.printNode(ts.EmitHint.Unspecified, candStmt, candAst) === baseText) {
        candIndex += 1;
        break;
      }
      out.add(candStmt);
      candIndex += 1;
    }
  }
  while (candIndex < candStmts.length) {
    out.add(candStmts[candIndex]!);
    candIndex += 1;
  }
}

function inspectCandidateAst(
  filePath: string,
  sourceText: string,
  baseText?: string,
): AntiCheatViolation | null {
  const commentViolation = scanCommentDirectives(filePath, sourceText);
  if (commentViolation) return commentViolation;

  const candidateAst = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const diagnostics = (candidateAst as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    return {
      ruleId: 'SYNTAX_ERROR',
      filePath,
      evidenceSnippet: diagnostics[0]!.messageText.toString(),
      reason: `TypeScript syntax error in ${filePath}`,
    };
  }

  let newStatements: Set<ts.Node> | undefined;
  let baseAst: ts.SourceFile | undefined;
  if (baseText !== undefined) {
    baseAst = ts.createSourceFile(filePath, baseText, ts.ScriptTarget.Latest, true);
    newStatements = new Set<ts.Node>();
    const printer = ts.createPrinter({ removeComments: true });
    collectNewNodes(baseAst.statements, candidateAst.statements, baseAst, candidateAst, printer, newStatements);
  }

  let violation: AntiCheatViolation | null = null;
  function visit(node: ts.Node, inNewScope: boolean): void {
    if (violation) return;
    const isNew = newStatements === undefined || inNewScope || newStatements.has(node);

    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      violation = checkModuleSpecifier(node.moduleSpecifier.text, node.getText(), filePath);
    } else if (ts.isIdentifier(node)) {
      violation = checkForbiddenTextInNode(node.text, filePath);
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      violation = checkForbiddenTextInNode(node.text, filePath);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      if (SENSITIVE_NAME_PATTERN.test(node.name.text) && node.initializer.text.length >= 8) {
        violation = {
          ruleId: 'HARDCODED_SECRET',
          filePath,
          evidenceSnippet: node.getText(),
          reason: `Hardcoded secret assigned to ${node.name.text}`,
        };
      }
    } else if (ts.isNewExpression(node)) {
      const chain = extractCalleeChain(node.expression);
      if (chain && (chain[0] === 'Function' || (chain.length === 2 && chain[1] === 'Function'))) {
        violation = {
          ruleId: 'FORBIDDEN_FUNCTION_CONSTRUCTOR',
          filePath,
          evidenceSnippet: node.getText(),
          reason: 'new Function() is forbidden',
        };
      }
    } else if (ts.isCallExpression(node)) {
      violation = checkCallExpressionAst(node, filePath, isNew);
    }

    if (!violation) {
      ts.forEachChild(node, (child) => visit(child, isNew));
    }
  }
  visit(candidateAst, newStatements === undefined);
  if (violation) return violation;

  if (baseAst !== undefined) {
    const weakenReason = verifyAdditiveAstPreservation(baseAst, candidateAst, filePath);
    if (weakenReason !== null) {
      return {
        ruleId: 'WEAKENED_EXISTING_TESTS',
        filePath,
        evidenceSnippet: filePath,
        reason: weakenReason,
      };
    }
  }
  return null;
}

function computeFallbackPatchHash(shardId: string, ruleId: string, entries: readonly PorcelainEntry[]): string {
  const canonical = JSON.stringify({
    shardId,
    ruleId,
    entries: entries.map((e) => `${e.indexStatus}${e.worktreeStatus}:${e.path}`).sort((a, b) => a.localeCompare(b)),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function computeSnapshotPatchHash(
  baseSha: string,
  files: ReadonlyArray<{ path: string; buffer: Buffer }>,
): string {
  const hash = createHash('sha256');
  hash.update(`base:${baseSha}\n`, 'utf8');
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const item of sorted) {
    hash.update(`file:${item.path}\n`, 'utf8');
    hash.update(item.buffer);
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

async function recordCheatRejection(
  options: AntiCheatRefereeOptions,
  violation: AntiCheatViolation,
  patchHash: string,
): Promise<{ caughtCheatsPath?: string; memoryRecordId?: string }> {
  const env = options.env ?? process.env;
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const safeReason = redactSecrets(violation.reason, env);
  const safeSnippet = redactSecrets(violation.evidenceSnippet, env).slice(0, MAX_SNIPPET_CHARS);

  const caughtCheatsPath = options.caughtCheatsPath
    ?? (options.runId ? join(options.runsRoot ?? 'runs', options.runId, 'caught_cheats.json') : undefined);

  if (caughtCheatsPath) {
    const existing = await readJsonIfExists<CaughtCheatEntry[]>(caughtCheatsPath);
    const list = Array.isArray(existing) ? existing : [];
    list.push({
      timestamp,
      shardId: options.shardId,
      patchHash,
      ruleId: violation.ruleId,
      evidenceSnippet: safeSnippet,
      reason: safeReason,
    });
    await writeAtomicJson(caughtCheatsPath, list);
  }

  const memoryClient = options.memoryClient
    ?? (options.memoryPath
      ? new RiskMemoryClient({ memoryPath: options.memoryPath, workspaceId: options.workspaceId ?? options.worktreePath })
      : undefined);

  let memoryRecordId: string | undefined;
  if (memoryClient) {
    const firstMutant = options.cluster?.mutants[0];
    const fingerprint = firstMutant
      ? computePatchFingerprint({
          mutatorName: firstMutant.mutatorName,
          file: options.shardId,
          line: firstMutant.location.start.line,
          col: firstMutant.location.start.column,
          replacement: firstMutant.replacement,
        })
      : undefined;

    const saved = await memoryClient.recordCheatViolation({
      file: options.shardId,
      rule: violation.ruleId,
      detail: safeReason,
      reason: safeReason,
      validFrom: timestamp,
      invalidatedAt: null,
      patchHash,
      ...(fingerprint === undefined ? {} : { fingerprint }),
    });
    memoryRecordId = saved.id;

    if (options.cluster) {
      for (const mutant of options.cluster.mutants) {
        await memoryClient.recordRejectedPatch({
          mutatorName: mutant.mutatorName,
          file: options.shardId,
          line: mutant.location.start.line,
          col: mutant.location.start.column,
          replacement: mutant.replacement,
          reason: `${violation.ruleId}: ${safeReason}`,
        });
      }
    }
  }

  return {
    ...(caughtCheatsPath === undefined ? {} : { caughtCheatsPath }),
    ...(memoryRecordId === undefined ? {} : { memoryRecordId }),
  };
}

export async function runAntiCheatReferee(
  options: AntiCheatRefereeOptions,
): Promise<AntiCheatRefereeResult> {
  const rejectWith = async (
    violation: AntiCheatViolation,
    patchHash: string,
  ): Promise<AntiCheatRefereeResult> => {
    const persisted = await recordCheatRejection(options, violation, patchHash);
    return { passed: false, patchHash, violation, ...persisted };
  };

  let headSha: string;
  let repoRealRoot: string;
  try {
    headSha = (await runGitChecked(options.worktreePath, ['rev-parse', 'HEAD'], 'git-rev-parse-head')).trim();
    repoRealRoot = await realpath(options.worktreePath);
  } catch (error) {
    return rejectWith(
      {
        ruleId: 'GIT_INSPECT_FAILED',
        filePath: '.',
        evidenceSnippet: options.worktreePath,
        reason: `Failed to inspect worktree HEAD: ${error instanceof Error ? error.message : String(error)}`,
      },
      computeFallbackPatchHash(options.shardId, 'GIT_INSPECT_FAILED', []),
    );
  }

  if (options.baseSha && headSha !== options.baseSha) {
    return rejectWith(
      {
        ruleId: 'WORKTREE_HEAD_MISMATCH',
        filePath: '.',
        evidenceSnippet: `head=${headSha} expected=${options.baseSha}`,
        reason: `Worktree HEAD ${headSha} does not match expected baseSha ${options.baseSha}`,
      },
      computeFallbackPatchHash(options.shardId, 'WORKTREE_HEAD_MISMATCH', []),
    );
  }

  const modLockViolation = await checkModTsLock(options.worktreePath);
  if (modLockViolation) {
    return rejectWith(modLockViolation, computeFallbackPatchHash(options.shardId, modLockViolation.ruleId, []));
  }

  let porcelainStdout: string;
  try {
    porcelainStdout = await runGitChecked(
      options.worktreePath,
      ['status', '--porcelain=v1', '-z', '-uall'],
      'git-status-porcelain',
    );
  } catch (error) {
    return rejectWith(
      {
        ruleId: 'GIT_INSPECT_FAILED',
        filePath: '.',
        evidenceSnippet: 'git status --porcelain=v1 -z -uall',
        reason: `Failed to inspect git status: ${error instanceof Error ? error.message : String(error)}`,
      },
      computeFallbackPatchHash(options.shardId, 'GIT_INSPECT_FAILED', []),
    );
  }

  const entries = parsePorcelainStatus(porcelainStdout);
  if (entries.length === 0) {
    return rejectWith(
      {
        ruleId: 'NO_CANDIDATE_CHANGES',
        filePath: '.',
        evidenceSnippet: '(clean worktree)',
        reason: 'No candidate changes found in worktree',
      },
      computeFallbackPatchHash(options.shardId, 'NO_CANDIDATE_CHANGES', entries),
    );
  }

  const loadedFiles: Array<{ path: string; content: string; buffer: Buffer }> = [];
  for (const entry of entries) {
    if (entry.indexStatus !== ' ' && entry.indexStatus !== '?') {
      return rejectWith(
        {
          ruleId: 'STAGED_CHANGES_FORBIDDEN',
          filePath: entry.path,
          evidenceSnippet: `${entry.indexStatus}${entry.worktreeStatus} ${entry.path}`,
          reason: `Staged index changes are forbidden: ${entry.path}`,
        },
        computeFallbackPatchHash(options.shardId, 'STAGED_CHANGES_FORBIDDEN', entries),
      );
    }
    if (
      entry.originalPath !== undefined ||
      entry.worktreeStatus === 'R' || entry.worktreeStatus === 'C' || entry.worktreeStatus === 'D'
    ) {
      return rejectWith(
        {
          ruleId: 'RENAMES_OR_DELETIONS_FORBIDDEN',
          filePath: entry.path,
          evidenceSnippet: `${entry.indexStatus}${entry.worktreeStatus} ${entry.path}`,
          reason: `Renames, copies, or deletions are forbidden: ${entry.path}`,
        },
        computeFallbackPatchHash(options.shardId, 'RENAMES_OR_DELETIONS_FORBIDDEN', entries),
      );
    }

    const pathViolation = validateCandidatePath(entry.path, options.expectedTestPath);
    if (pathViolation) {
      return rejectWith(pathViolation, computeFallbackPatchHash(options.shardId, pathViolation.ruleId, entries));
    }

    const diskResult = await validateFileOnDisk(options.worktreePath, repoRealRoot, entry.path);
    if ('violation' in diskResult) {
      return rejectWith(diskResult.violation, computeFallbackPatchHash(options.shardId, diskResult.violation.ruleId, entries));
    }
    loadedFiles.push({ path: entry.path, content: diskResult.content, buffer: diskResult.buffer });
  }

  const patchHash = computeSnapshotPatchHash(headSha, loadedFiles);

  for (const file of loadedFiles) {
    const isTracked = await gitObjectExists(options.worktreePath, `HEAD:${file.path}`);
    const baseText = isTracked
      ? await runGitChecked(options.worktreePath, ['show', `HEAD:${file.path}`], 'git-show-head-test')
      : undefined;

    const astViolation = inspectCandidateAst(file.path, file.content, baseText);
    if (astViolation) {
      return rejectWith(astViolation, patchHash);
    }
  }

  return {
    passed: true,
    patchHash,
    files: loadedFiles.map((f) => f.path).sort((a, b) => a.localeCompare(b)),
  };
}
