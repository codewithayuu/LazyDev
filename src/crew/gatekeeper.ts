import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';
import {
  runAntiCheatReferee,
  type AntiCheatRuleId,
} from '../referee/antiCheatReferee.js';
import type { RiskMemoryClient } from '../risk/memory.js';
import { runPnpm } from './pnpmExec.js';
import { execResolvedFile } from '../utils/executable.js';
import {
  computeCandidateDiffHash,
  inspectCandidateSnapshot,
  type ShardWorktreeHandle,
  type VerificationEvidence,
} from '../git/worktree.js';
import { runStryker } from '../stryker/runner.js';
import {
  sourceLocationSnippet,
  type MutantCluster,
  type ParsedMutant,
  type StrykerExec,
  type StrykerMutant,
} from '../stryker/types.js';

const MAX_FEEDBACK_CHARS = 2000;
const SUPPRESSION_COMMENT_PATTERN = /\b(?:NOSONAR|eslint-disable|vitest-disable|biome-ignore)\b|@ts-ignore/i;
const SKIP_OR_ONLY_NAMES = new Set(['xit', 'xtest', 'xdescribe', 'fit', 'fdescribe']);
const SKIP_OR_ONLY_MODIFIERS = new Set(['skip', 'only', 'todo', 'skipIf']);
const TEST_CALL_NAMES = new Set(['it', 'test', 'describe']);

export type GateFailureCode =
  | 'UNSAFE_PATCH'
  | 'WEAKENED_TESTS'
  | 'DIFF_CHANGED'
  | 'VITEST_FAILED'
  | 'STRYKER_FAILED'
  | 'PARTIAL_KILL'
  | 'AMBIGUOUS_MUTANT'
  | 'MISSING_MUTANT'
  | 'STALE_SOURCE'
  | 'QUALITY_UNAVAILABLE'
  | 'QUALITY_FAILED';

export interface GateCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type GateTestRunner = (
  worktreePath: string,
  timeoutMs: number,
) => Promise<GateCommandResult>;

export interface QualityCheckInput {
  worktreePath: string;
  diffHash: string;
  files: readonly string[];
  baseSha?: string;
  branchName?: string;
}

export interface QualityCheckResult {
  passed: boolean;
  newIssues: number;
  diffHash: string;
  summary?: string;
}

export type QualityChecker = (input: QualityCheckInput) => Promise<QualityCheckResult>;

export interface GatekeeperOptions {
  worktree: ShardWorktreeHandle;
  expectedTestPath: string;
  cluster: MutantCluster;
  runTests?: GateTestRunner;
  strykerExec?: StrykerExec;
  runStrykerFn?: typeof runStryker;
  runQualityCheck?: QualityChecker;
  testTimeoutMs?: number;
  strykerTimeoutMs?: number;
  strykerConcurrency?: number;
  reportPath?: string;
  runId?: string;
  runsRoot?: string;
  caughtCheatsPath?: string;
  memoryPath?: string;
  memoryClient?: RiskMemoryClient;
  env?: NodeJS.ProcessEnv;
}

export type GatekeeperResult =
  | {
      passed: true;
      diffHash: string;
      killedMutants: string[];
      evidence: VerificationEvidence;
    }
  | {
      passed: false;
      code: GateFailureCode;
      reason: string;
      feedback: string;
      diffHash?: string;
      killedMutants?: string[];
      survivingMutants?: ParsedMutant[];
    };

const WEAKENING_RULES = new Set<AntiCheatRuleId>([
  'SYNTAX_ERROR',
  'WEAKENED_EXISTING_TESTS',
  'SUPPRESSION_NOSONAR',
  'SUPPRESSION_TS_IGNORE',
  'SUPPRESSION_TS_NOCHECK',
  'SUPPRESSION_ESLINT_DISABLE',
  'SUPPRESSION_ISTANBUL_IGNORE',
  'SUPPRESSION_V8_IGNORE',
  'SUPPRESSION_COMMENT',
  'SKIP_OR_ONLY',
  'EMPTY_TEST_BLOCK',
  'NO_ASSERTION',
  'VACUOUS_ASSERTION',
  'UNAWAITED_PROMISE_ASSERTION',
]);

export async function runGatekeeper(options: GatekeeperOptions): Promise<GatekeeperResult> {
  if (options.cluster.mutants.length === 0) {
    return fail('MISSING_MUTANT', 'Baseline cluster contains no target mutants');
  }

  const refereeResult = await runAntiCheatReferee({
    worktreePath: options.worktree.worktreePath,
    baseSha: options.worktree.baseSha,
    shardId: options.worktree.shardId,
    expectedTestPath: options.expectedTestPath,
    runId: options.runId,
    runsRoot: options.runsRoot,
    caughtCheatsPath: options.caughtCheatsPath,
    memoryPath: options.memoryPath,
    workspaceId: options.worktree.repoRoot,
    memoryClient: options.memoryClient,
    cluster: options.cluster,
    env: options.env,
  });
  if (!refereeResult.passed) {
    const code: GateFailureCode = WEAKENING_RULES.has(refereeResult.violation.ruleId)
      ? 'WEAKENED_TESTS'
      : 'UNSAFE_PATCH';
    return fail(
      code,
      `${refereeResult.violation.ruleId}: ${refereeResult.violation.reason}`,
      refereeResult.patchHash,
    );
  }

  let initialDiffHash: string;
  let files: string[];
  try {
    const snapshot = await inspectCandidateSnapshot(options.worktree);
    files = snapshot.files;
    initialDiffHash = snapshot.diffHash;
  } catch (error) {
    return fail('UNSAFE_PATCH', errorMessage(error));
  }

  if (files.length !== 1 || files[0] !== options.expectedTestPath) {
    return fail(
      'UNSAFE_PATCH',
      `Candidate must modify only ${options.expectedTestPath}; found ${files.join(', ')}`,
      initialDiffHash,
    );
  }

  const safetyViolation = await checkTestIntegrity(options.worktree.worktreePath, options.expectedTestPath);
  if (safetyViolation !== null) {
    return fail('WEAKENED_TESTS', safetyViolation, initialDiffHash);
  }

  const staleViolation = await verifyBaselineSource(options.worktree.worktreePath, options.cluster);
  if (staleViolation !== null) {
    return fail('STALE_SOURCE', staleViolation, initialDiffHash);
  }

  // Gate 1: pnpm test in isolated worktree
  const testRunner = options.runTests ?? runPnpmTest;
  let testResult: GateCommandResult;
  try {
    testResult = await testRunner(options.worktree.worktreePath, options.testTimeoutMs ?? 120_000);
  } catch (error) {
    return fail('VITEST_FAILED', `pnpm test threw: ${errorMessage(error)}`, initialDiffHash);
  }
  if (testResult.timedOut || testResult.exitCode !== 0) {
    const details = testResult.timedOut
      ? 'pnpm test timed out'
      : `pnpm test exited with code ${testResult.exitCode ?? 'null'}: ${(testResult.stderr || testResult.stdout).trim()}`;
    return fail('VITEST_FAILED', details, initialDiffHash);
  }

  if (!(await diffMatches(options.worktree, initialDiffHash))) {
    return fail('DIFF_CHANGED', 'Candidate diff changed during Vitest gate', initialDiffHash);
  }

  // Gate 2: forced scoped incremental Stryker
  const strykerFn = options.runStrykerFn ?? runStryker;
  let strykerOutput;
  try {
    strykerOutput = await strykerFn({
      repoPath: options.worktree.worktreePath,
      mutate: options.cluster.filePath,
      lineRange: { start: options.cluster.startLine, end: options.cluster.endLine },
      force: true,
      concurrency: options.strykerConcurrency,
      timeoutMs: options.strykerTimeoutMs,
      reportPath: options.reportPath,
      exec: options.strykerExec,
    });
  } catch (error) {
    return fail('STRYKER_FAILED', `Scoped Stryker run failed: ${errorMessage(error)}`, initialDiffHash);
  }

  if (!(await diffMatches(options.worktree, initialDiffHash))) {
    return fail('DIFF_CHANGED', 'Candidate diff changed during Stryker gate', initialDiffHash);
  }

  const scopedFile = strykerOutput.report.files[options.cluster.filePath];
  if (!scopedFile) {
    return fail('MISSING_MUTANT', `Scoped Stryker report missing ${options.cluster.filePath}`, initialDiffHash);
  }

  const mutantCheck = verifyTargetedMutantsKilled(options.cluster.mutants, scopedFile.mutants);
  if (!mutantCheck.ok) {
    return fail(
      mutantCheck.code,
      mutantCheck.reason,
      initialDiffHash,
      mutantCheck.killedIds,
      mutantCheck.survivingTargets,
    );
  }

  // Gate 3: injected quality check (fail closed when absent, malformed, or failing)
  if (!options.runQualityCheck) {
    return fail('QUALITY_UNAVAILABLE', 'Quality check adapter is required and cannot default to pass', initialDiffHash);
  }

  let qualityResult: QualityCheckResult;
  try {
    qualityResult = await options.runQualityCheck({
      worktreePath: options.worktree.worktreePath,
      diffHash: initialDiffHash,
      files,
      baseSha: options.worktree.baseSha,
      branchName: options.worktree.branchName,
    });
  } catch (error) {
    return fail('QUALITY_UNAVAILABLE', `Quality check failed to execute: ${errorMessage(error)}`, initialDiffHash);
  }

  if (!qualityResult || typeof qualityResult !== 'object' || Array.isArray(qualityResult)) {
    return fail('QUALITY_FAILED', 'Quality check returned null or malformed result object', initialDiffHash);
  }
  if (typeof qualityResult.diffHash !== 'string' || qualityResult.diffHash.length === 0) {
    return fail('QUALITY_FAILED', 'Quality check result missing required diffHash', initialDiffHash);
  }
  if (qualityResult.diffHash !== initialDiffHash) {
    return fail('DIFF_CHANGED', 'Quality check result diffHash does not match candidate diffHash', initialDiffHash);
  }
  if (qualityResult.passed !== true || !Number.isSafeInteger(qualityResult.newIssues) || qualityResult.newIssues !== 0) {
    const summary = typeof qualityResult.summary === 'string' && qualityResult.summary
      ? `: ${qualityResult.summary}`
      : '';
    return fail(
      'QUALITY_FAILED',
      `Quality gate rejected candidate (passed=${String(qualityResult.passed)}, newIssues=${String(qualityResult.newIssues)})${summary}`,
      initialDiffHash,
    );
  }

  if (!(await diffMatches(options.worktree, initialDiffHash))) {
    return fail('DIFF_CHANGED', 'Candidate diff changed after quality gate', initialDiffHash);
  }

  const evidence: VerificationEvidence = {
    diffHash: initialDiffHash,
    vitest: { passed: true, summary: 'pnpm test passed' },
    mutation: { killedMutants: mutantCheck.killedIds },
    qualityGate: { passed: true, summary: qualityResult.summary ?? '0 new issues' },
  };

  return {
    passed: true,
    diffHash: initialDiffHash,
    killedMutants: mutantCheck.killedIds,
    evidence,
  };
}

function verifyTargetedMutantsKilled(
  targets: readonly ParsedMutant[],
  scopedMutants: readonly StrykerMutant[],
):
  | { ok: true; killedIds: string[] }
  | { ok: false; code: GateFailureCode; reason: string; killedIds?: string[]; survivingTargets?: ParsedMutant[] } {
  const killedIds: string[] = [];
  const survivors: string[] = [];
  const survivingTargets: ParsedMutant[] = [];

  for (const target of targets) {
    const matches = scopedMutants.filter((candidate) =>
      candidate.mutatorName === target.mutatorName &&
      candidate.replacement === target.replacement &&
      candidate.location.start.line === target.location.start.line &&
      candidate.location.start.column === target.location.start.column &&
      candidate.location.end.line === target.location.end.line &&
      candidate.location.end.column === target.location.end.column);

    if (matches.length === 0) {
      return {
        ok: false,
        code: 'MISSING_MUTANT',
        reason: `Scoped Stryker report missing target mutant ${target.id} (${target.mutatorName} at L${target.location.start.line}:C${target.location.start.column})`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: 'AMBIGUOUS_MUTANT',
        reason: `Scoped Stryker report has ${matches.length} ambiguous matches for ${target.mutatorName} at L${target.location.start.line}:C${target.location.start.column}`,
      };
    }

    const matched = matches[0]!;
    if (matched.status !== 'Killed') {
      survivors.push(
        `${target.mutatorName} L${target.location.start.line}:C${target.location.start.column} (${matched.status}, replacement=${JSON.stringify(target.replacement)})`,
      );
      survivingTargets.push(target);
    } else {
      killedIds.push(matched.id);
    }
  }

  if (survivors.length > 0) {
    return {
      ok: false,
      code: 'PARTIAL_KILL',
      reason: `Surviving target mutants remain: ${survivors.join('; ')}`,
      killedIds,
      survivingTargets,
    };
  }
  return { ok: true, killedIds };
}

async function checkTestIntegrity(worktreePath: string, testPath: string): Promise<string | null> {
  const candidateText = await readFile(resolve(worktreePath, testPath), 'utf8');
  const candidateAst = ts.createSourceFile(testPath, candidateText, ts.ScriptTarget.Latest, true);

  const astViolation = findForbiddenTestConstructs(candidateAst, candidateText);
  if (astViolation !== null) {
    return `${testPath}: ${astViolation}`;
  }

  const isTracked = await isGitTracked(worktreePath, testPath);
  if (!isTracked) return null;

  const baseText = await runGitStdout(worktreePath, ['show', `HEAD:${testPath}`]);
  const baseAst = ts.createSourceFile(testPath, baseText, ts.ScriptTarget.Latest, true);
  return verifyAdditiveAstPreservation(baseAst, candidateAst, testPath);
}

function findForbiddenTestConstructs(sourceFile: ts.SourceFile, sourceText: string): string | null {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    const token = scanner.getToken();
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      if (SUPPRESSION_COMMENT_PATTERN.test(scanner.getTokenText())) {
        return 'contains disallowed suppression comment';
      }
    }
  }

  let violation: string | null = null;
  function visit(node: ts.Node): void {
    if (violation !== null) return;
    if (ts.isCallExpression(node)) {
      const callName = extractCalleeChain(node.expression);
      if (callName !== null) {
        const root = callName[0];
        if (root && SKIP_OR_ONLY_NAMES.has(root)) {
          violation = `contains disallowed ${root}() call`;
          return;
        }
        if (root && TEST_CALL_NAMES.has(root) && callName.some(part => SKIP_OR_ONLY_MODIFIERS.has(part))) {
          violation = `contains disallowed ${callName.join('.')}() call`;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return violation;
}

export function verifyAdditiveAstPreservation(
  baseAst: ts.SourceFile,
  candidateAst: ts.SourceFile,
  testPath: string,
): string | null {
  const diagnostics = (candidateAst as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    return `Test patch in ${testPath} contains TypeScript syntax errors`;
  }

  const printer = ts.createPrinter({ removeComments: true });
  return verifyAdditiveStatementList(
    baseAst.statements,
    candidateAst.statements,
    baseAst,
    candidateAst,
    printer,
    testPath,
    true,
  );
}

function verifyAdditiveStatementList(
  baseStmts: readonly ts.Statement[],
  candStmts: readonly ts.Statement[],
  baseAst: ts.SourceFile,
  candAst: ts.SourceFile,
  printer: ts.Printer,
  testPath: string,
  allowImports: boolean,
): string | null {
  let candIndex = 0;

  for (const baseStmt of baseStmts) {
    let matched = false;
    while (candIndex < candStmts.length) {
      const candStmt = candStmts[candIndex]!;
      if (statementsMatchRecursively(baseStmt, candStmt, baseAst, candAst, printer, testPath) === null) {
        matched = true;
        candIndex += 1;
        break;
      }
      const allowedErr = validateAdditiveOnlyStatement(candStmt, allowImports, testPath);
      if (allowedErr !== null) return allowedErr;
      candIndex += 1;
    }

    if (!matched) {
      return `Test patch in ${testPath} modifies, removes, or moves existing test/setup statement`;
    }
  }

  while (candIndex < candStmts.length) {
    const allowedErr = validateAdditiveOnlyStatement(candStmts[candIndex]!, allowImports, testPath);
    if (allowedErr !== null) return allowedErr;
    candIndex += 1;
  }

  return null;
}

function statementsMatchRecursively(
  baseStmt: ts.Statement,
  candStmt: ts.Statement,
  baseAst: ts.SourceFile,
  candAst: ts.SourceFile,
  printer: ts.Printer,
  testPath: string,
): string | null {
  const baseDescribe = extractDescribeCall(baseStmt);
  const candDescribe = extractDescribeCall(candStmt);
  if (baseDescribe && candDescribe) {
    if (baseDescribe.headerArgs.length !== candDescribe.headerArgs.length) {
      return 'describe arguments changed';
    }
    for (let i = 0; i < baseDescribe.headerArgs.length; i += 1) {
      const bArg = printer.printNode(ts.EmitHint.Unspecified, baseDescribe.headerArgs[i]!, baseAst);
      const cArg = printer.printNode(ts.EmitHint.Unspecified, candDescribe.headerArgs[i]!, candAst);
      if (bArg !== cArg) return 'describe header changed';
    }
    if (baseDescribe.calleeText !== candDescribe.calleeText ||
        baseDescribe.isAsync !== candDescribe.isAsync ||
        baseDescribe.paramsText !== candDescribe.paramsText) {
      return 'describe callback signature changed';
    }
    return verifyAdditiveStatementList(
      baseDescribe.bodyStatements,
      candDescribe.bodyStatements,
      baseAst,
      candAst,
      printer,
      testPath,
      false,
    );
  }

  const basePrinted = printer.printNode(ts.EmitHint.Unspecified, baseStmt, baseAst);
  const candPrinted = printer.printNode(ts.EmitHint.Unspecified, candStmt, candAst);
  return basePrinted === candPrinted ? null : 'statement mismatch';
}

function validateAdditiveOnlyStatement(
  stmt: ts.Statement,
  allowImports: boolean,
  testPath: string,
): string | null {
  if (allowImports && ts.isImportDeclaration(stmt)) {
    return null;
  }
  const describeInfo = extractDescribeCall(stmt);
  if (describeInfo) {
    for (const inner of describeInfo.bodyStatements) {
      const innerErr = validateAdditiveOnlyStatement(inner, false, testPath);
      if (innerErr !== null) return innerErr;
    }
    return null;
  }
  const testCaseErr = validateNewTestCaseStatement(stmt, testPath);
  if (testCaseErr !== undefined) {
    return testCaseErr;
  }
  return `Test patch in ${testPath} introduces disallowed non-test statement or control-flow wrapper`;
}

interface DescribeCallInfo {
  calleeText: string;
  headerArgs: readonly ts.Expression[];
  isAsync: boolean;
  paramsText: string;
  bodyStatements: readonly ts.Statement[];
}

function extractDescribeCall(stmt: ts.Statement): DescribeCallInfo | null {
  if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return null;
  const call = stmt.expression;
  const chain = extractCalleeChain(call.expression);
  if (!chain || chain[0] !== 'describe' || call.arguments.length < 2) return null;

  const callback = call.arguments[call.arguments.length - 1]!;
  if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return null;
  if (!ts.isBlock(callback.body)) return null;

  const isAsync = Boolean(callback.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword));
  const paramsText = callback.parameters.map(p => p.getText()).join(',');

  return {
    calleeText: chain.join('.'),
    headerArgs: call.arguments.slice(0, -1),
    isAsync,
    paramsText,
    bodyStatements: callback.body.statements,
  };
}

function validateNewTestCaseStatement(stmt: ts.Statement, testPath: string): string | null | undefined {
  if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return undefined;
  const call = stmt.expression;
  const chain = extractCalleeChain(call.expression);
  if (chain === null || (chain[0] !== 'it' && chain[0] !== 'test')) return undefined;
  if (call.arguments.length < 2) {
    return `Test patch in ${testPath} introduces incomplete ${chain[0]}() call`;
  }

  const callback = call.arguments[call.arguments.length - 1]!;
  if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) {
    return `Test patch in ${testPath} introduces non-function test callback`;
  }

  if (ts.isBlock(callback.body) && callback.body.statements.length === 0) {
    return `Test patch in ${testPath} introduces empty test callback`;
  }

  const bodyCheck = inspectNewTestCallbackBody(callback.body);
  if (bodyCheck.hasBareExpect) {
    return `Test patch in ${testPath} introduces incomplete expect() assertion`;
  }
  if (!bodyCheck.hasAssertion) {
    return `Test patch in ${testPath} introduces test without assertions`;
  }

  return null;
}

function inspectNewTestCallbackBody(body: ts.ConciseBody): { hasAssertion: boolean; hasBareExpect: boolean } {
  let hasAssertion = false;
  let hasBareExpect = false;

  function visit(node: ts.Node): void {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const chain = extractCalleeChain(node.expression.expression);
      if (chain && chain.length === 1 && chain[0] === 'expect') {
        hasBareExpect = true;
      }
    }
    if (ts.isCallExpression(node)) {
      const chain = extractCalleeChain(node.expression);
      const root = chain?.[0];
      if (root === 'expect' || root === 'assert' || root === 'expectTypeOf') {
        hasAssertion = true;
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(body);
  return { hasAssertion, hasBareExpect };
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

async function verifyBaselineSource(worktreePath: string, cluster: MutantCluster): Promise<string | null> {
  let sourceText: string;
  try {
    sourceText = await readFile(resolve(worktreePath, cluster.filePath), 'utf8');
  } catch {
    return `Target source file ${cluster.filePath} missing in worktree`;
  }

  for (const mutant of cluster.mutants) {
    if (mutant.original === undefined) {
      return `Baseline mutant ${mutant.id} missing original snippet`;
    }
    const actual = sourceLocationSnippet(sourceText, mutant.location);
    if (actual !== mutant.original) {
      return `Worktree source ${cluster.filePath} L${mutant.location.start.line} does not match baseline mutant ${mutant.id}`;
    }
  }
  return null;
}

async function diffMatches(worktree: ShardWorktreeHandle, expectedHash: string): Promise<boolean> {
  try {
    return (await computeCandidateDiffHash(worktree)) === expectedHash;
  } catch {
    return false;
  }
}

async function runPnpmTest(worktreePath: string, timeoutMs: number): Promise<GateCommandResult> {
  const result = await runPnpm(['test'], {
    cwd: worktreePath,
    timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
  };
}

async function isGitTracked(cwd: string, relPath: string): Promise<boolean> {
  try {
    await runGitStdout(cwd, ['ls-files', '--error-unmatch', '--', relPath]);
    return true;
  } catch {
    return false;
  }
}

async function runGitStdout(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execResolvedFile('git', args, { cwd });
  return stdout;
}

function fail(
  code: GateFailureCode,
  reason: string,
  diffHash?: string,
  killedMutants?: string[],
  survivingMutants?: ParsedMutant[],
): GatekeeperResult {
  return {
    passed: false,
    code,
    reason,
    feedback: reason.slice(0, MAX_FEEDBACK_CHARS),
    ...(diffHash === undefined ? {} : { diffHash }),
    ...(killedMutants === undefined ? {} : { killedMutants }),
    ...(survivingMutants === undefined ? {} : { survivingMutants }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
