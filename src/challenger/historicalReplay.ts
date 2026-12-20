import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { execFileSafe, resolveExecutableOnPath } from '../crew/pnpmExec.js';
import { readJsonIfExists, writeAtomicJson } from '../utils/atomicJson.js';
import { execResolvedFile } from '../utils/executable.js';
import { safeCall } from '../utils/safeCall.js';

export type ReplayOutcome =
  | 'PASSED_ON_PRE_FIX'
  | 'ASSERTION_REGRESSION'
  | 'INFRA_COMPILE_FAILURE'
  | 'HEAD_BASELINE_FAILED';

export interface MinedFixCommit {
  sha: string;
  parentSha: string;
  subject: string;
  filePath: string;
  authoredAt: string;
}

export interface CandidateTestFile {
  path: string;
  content: string;
}

export interface MatchedReplayRegression {
  filePath: string;
  testFullName: string;
  commitSha: string;
  parentSha: string;
  targetFilePath: string;
}

export interface NewlyIntroducedTest {
  filePath: string;
  testFullName: string;
}

export interface ReplayCommitResult {
  commitSha: string;
  parentSha: string;
  subject: string;
  filePath: string;
  testPaths: string[];
  outcome: ReplayOutcome;
  regressionCount: number;
  matchedRegressions: MatchedReplayRegression[];
  excludedFailures: number;
  durationMs: number;
  summary: string;
}

export interface ShardReplayTotals {
  mined: number;
  replayed: number;
  assertionRegressions: number;
  uniqueBugCommits: number;
  passedOnPreFix: number;
  infraCompileFailures: number;
  headBaselineFailed: number;
}

export interface ShardReplayEvidence {
  shardId: string;
  diffHash: string;
  testPaths: string[];
  recordedAt: string;
  headBaselinePassed: boolean;
  newlyIntroducedTests: NewlyIntroducedTest[];
  minedCommits: MinedFixCommit[];
  replays: ReplayCommitResult[];
  totals: ShardReplayTotals;
}

export interface PersistedHistoricalReplayEvidence {
  version: 1;
  runId: string;
  repoPath: string;
  updatedAt: string;
  entries: Record<string, ShardReplayEvidence>;
}

export interface HistoricalReplayRef {
  path: string;
  sha256: string;
  bytes: number;
}

export interface VitestReplayRunInput {
  worktreePath: string;
  testPaths: readonly string[];
  timeoutMs: number;
}

export interface VitestReplayRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorCode?: string;
}

export type ReplayVitestRunner = (input: VitestReplayRunInput) => Promise<VitestReplayRunResult>;

export interface MineFixCommitsInput {
  repoPath: string;
  maxCommits?: number;
  scanLimit?: number;
  targetFiles?: readonly string[];
  strictTargetOnly?: boolean;
}

export interface RunHistoricalReplayInput {
  runId: string;
  repoPath: string;
  shardId: string;
  diffHash: string;
  candidateTests: readonly CandidateTestFile[];
  evidencePath: string;
  expectedEvidenceSha256?: string;
  expectedEvidenceBytes?: number;
  worktreeRoot?: string;
  maxCommits?: number;
  timeoutMs?: number;
  strictTargetOnly?: boolean;
  runVitest?: ReplayVitestRunner;
  now?: () => Date;
}

export interface RunHistoricalReplayResult {
  evidence: ShardReplayEvidence;
  reusedFromResume: boolean;
  ref: HistoricalReplayRef;
}

const FIX_SUBJECT_RE = /^fix(?:\([^)]+\))?:/i;
const SOURCE_FILE_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;
const TEST_FILE_RE = /(?:(?:^|\/)(?:tests?|__tests__)\/)|(?:(?:\.|\/)(?:test|spec)\.[cm]?[jt]sx?$)/i;
const COMMIT_PREFIX = '__COMMIT__';
const INFRA_ERROR_RE = /Transform failed|SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND|Failed to load url|No test suite found|TS\d{4}:|ENOENT|spawn \S+ ENOENT/i;
const SETUP_ERROR_RE = /\b(?:beforeAll|beforeEach|afterAll|afterEach)\b|Hook timed out|failed to load config|unhandled error/i;
const GENUINE_ASSERTION_RE = /AssertionError|expect\(|expected\s+\S+\s+to\s+|toBe|toEqual|toStrictEqual|toThrow|toMatch|toContain|toHaveBeenCalled/i;

function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

function makeTestKey(filePath: string, testFullName: string): string {
  return `${toPosix(filePath)}::${testFullName}`;
}

function isProductionSourceFile(relPath: string): boolean {
  const posix = toPosix(relPath.trim());
  if (!posix || posix.includes(' => ') || posix.startsWith('..')) return false;
  if (TEST_FILE_RE.test(posix)) return false;
  return SOURCE_FILE_RE.test(posix);
}

function assertSafeRelativePath(relPath: string, label: string): string {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\') || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Unsafe ${label} path: ${relPath}`);
  }
  const normalized = toPosix(normalize(relPath)).replace(/^\.\//, '');
  if (!normalized || isAbsolute(normalized) || normalized.startsWith('..')) {
    throw new Error(`Unsafe ${label} path: ${relPath}`);
  }
  const segments = normalized.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s === '.git' || s === 'node_modules')) {
    throw new Error(`Unsafe ${label} path segment: ${relPath}`);
  }
  return normalized;
}

function assertSafeCandidateTestPath(relPath: string): string {
  const normalized = assertSafeRelativePath(relPath, 'candidate test');
  if (!TEST_FILE_RE.test(normalized)) {
    throw new Error(`Historical replay refuses non-test path: ${relPath}`);
  }
  return normalized;
}

async function assertNoSymlinkInSubpath(rootDir: string, relPath: string): Promise<void> {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, relPath);
  if (!absTarget.startsWith(`${absRoot}${sep}`)) {
    throw new Error(`Path escapes worktree: ${relPath}`);
  }
  let current = absRoot;
  for (const segment of relPath.split('/')) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`Unsafe symlink detected in worktree path: ${relPath}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue;
      throw error;
    }
  }
}

function parseStatLinePath(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || /^\d+\s+files?\s+changed/.test(trimmed)) return undefined;
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx <= 0) return undefined;
  return trimmed.slice(0, pipeIdx).trim();
}

function parseMinedCommitBlocks(rawLog: string): MinedFixCommit[] {
  const commits: MinedFixCommit[] = [];
  const blocks = rawLog.split(COMMIT_PREFIX).slice(1);

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const header = lines[0];
    if (!header) continue;
    const [sha, parentsRaw, authoredAt, ...subjectParts] = header.split('\t');
    const subject = subjectParts.join('\t').trim();
    const parentSha = (parentsRaw ?? '').trim().split(/\s+/)[0] ?? '';

    if (!sha || !parentSha || !FIX_SUBJECT_RE.test(subject)) continue;

    const changedFiles: string[] = [];
    for (let i = 1; i < lines.length; i += 1) {
      const filePath = parseStatLinePath(lines[i] ?? '');
      if (filePath) changedFiles.push(toPosix(filePath));
    }

    if (changedFiles.length !== 1) continue;
    const onlyFile = changedFiles[0]!;
    if (!isProductionSourceFile(onlyFile)) continue;

    commits.push({
      sha: sha.trim(),
      parentSha,
      subject,
      filePath: onlyFile,
      authoredAt: (authoredAt ?? '').trim(),
    });
  }

  return commits;
}

/**
 * Mines up to `maxCommits` (default 10) compatible single-file `fix:` commits from `git log --grep=fix --stat`.
 */
export async function mineCompatibleFixCommits(
  input: MineFixCommitsInput,
): Promise<MinedFixCommit[]> {
  const maxCommits = Math.max(0, Math.min(10, input.maxCommits ?? 10));
  if (maxCommits === 0) return [];
  const scanLimit = Math.max(maxCommits, input.scanLimit ?? 60);

  const gitResult = await safeCall(async () => {
    const res = await execResolvedFile(
      'git',
      [
        'log',
        '--no-merges',
        '--grep=fix',
        '--stat',
        '-n',
        String(scanLimit),
        `--format=${COMMIT_PREFIX}%H%x09%P%x09%aI%x09%s`,
      ],
      { cwd: input.repoPath, maxBuffer: 4 * 1024 * 1024 },
    );
    return res.stdout;
  }, { label: 'mine-fix-commits', timeoutMs: 20_000 });

  if (!gitResult.ok) {
    return [];
  }

  const parsed = parseMinedCommitBlocks(gitResult.value);
  const targetSet = new Set((input.targetFiles ?? []).map(toPosix));
  if (targetSet.size === 0) {
    return parsed.slice(0, maxCommits);
  }

  const matching = parsed.filter((c) => targetSet.has(c.filePath));
  if (input.strictTargetOnly) {
    return matching.slice(0, maxCommits);
  }
  const others = parsed.filter((c) => !targetSet.has(c.filePath));
  return [...matching, ...others].slice(0, maxCommits);
}

interface VitestAssertionResult {
  ancestorTitles?: string[];
  fullName?: string;
  title?: string;
  status?: string;
  failureMessages?: string[];
}

interface VitestSuiteResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestAssertionResult[];
}

interface VitestJsonReport {
  numTotalTests?: number;
  numFailedTests?: number;
  success?: boolean;
  testResults?: VitestSuiteResult[];
}

interface ExtractedAssertion {
  filePath: string;
  fullName: string;
  status: string;
  failureMessages: string[];
  suiteMessage: string;
}

function tryExtractVitestJson(stdout: string): VitestJsonReport | undefined {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(stdout.slice(start, end + 1)) as VitestJsonReport;
    if (typeof parsed === 'object' && parsed !== null && Array.isArray(parsed.testResults)) {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeSuiteFilePath(suiteName: string | undefined, worktreePath?: string): string {
  if (!suiteName) return '';
  if (worktreePath && isAbsolute(suiteName)) {
    return toPosix(relative(resolve(worktreePath), resolve(suiteName)));
  }
  return toPosix(suiteName);
}

function resolveAssertionFullName(assertion: VitestAssertionResult): string {
  if (assertion.fullName && assertion.fullName.trim().length > 0) {
    return assertion.fullName.trim();
  }
  const parts = [...(assertion.ancestorTitles ?? []), assertion.title ?? '']
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.join(' ');
}

function extractVitestAssertions(
  json: VitestJsonReport,
  worktreePath?: string,
): { assertions: ExtractedAssertion[]; hasSuiteError: boolean } {
  const assertions: ExtractedAssertion[] = [];
  let hasSuiteError = false;

  for (const suite of json.testResults ?? []) {
    const filePath = normalizeSuiteFilePath(suite.name, worktreePath);
    const suiteMessage = (suite.message ?? '').trim();
    const list = suite.assertionResults ?? [];
    if (suiteMessage.length > 0 || (suite.status === 'failed' && list.length === 0)) {
      hasSuiteError = true;
    }
    for (const item of list) {
      const fullName = resolveAssertionFullName(item);
      if (!fullName) continue;
      assertions.push({
        filePath,
        fullName,
        status: item.status ?? '',
        failureMessages: item.failureMessages ?? [],
        suiteMessage,
      });
    }
  }

  return { assertions, hasSuiteError };
}

function hasGenuineAssertionEvidence(assertion: ExtractedAssertion): boolean {
  if (assertion.status !== 'failed' || assertion.suiteMessage.length > 0) {
    return false;
  }
  const combined = assertion.failureMessages.join('\n');
  if (!combined.trim()) return false;
  if (INFRA_ERROR_RE.test(combined) || SETUP_ERROR_RE.test(combined)) {
    return false;
  }
  return GENUINE_ASSERTION_RE.test(combined);
}

function isResultInfraFailure(result: VitestReplayRunResult, combined: string): boolean {
  if (result.timedOut || result.errorCode === 'ENOENT' || result.exitCode === null) {
    return true;
  }
  return INFRA_ERROR_RE.test(combined) || SETUP_ERROR_RE.test(combined);
}

export interface ClassifyReplayOptions {
  worktreePath?: string;
  allowedTestKeys?: ReadonlySet<string>;
}

export interface ClassifiedReplayOutcome {
  outcome: ReplayOutcome;
  regressionCount: number;
  matchedAssertions: Array<{ filePath: string; testFullName: string }>;
  excludedFailures: number;
  summary: string;
}

export function classifyVitestReplayOutcome(
  result: VitestReplayRunResult,
  options: ClassifyReplayOptions = {},
): ClassifiedReplayOutcome {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.timedOut || result.errorCode === 'ENOENT' || result.exitCode === null) {
    return {
      outcome: 'INFRA_COMPILE_FAILURE',
      regressionCount: 0,
      matchedAssertions: [],
      excludedFailures: 0,
      summary: result.timedOut ? 'Vitest replay timed out' : `Vitest infra error (${result.errorCode ?? 'null exit'})`,
    };
  }

  if (result.exitCode === 0) {
    return {
      outcome: 'PASSED_ON_PRE_FIX',
      regressionCount: 0,
      matchedAssertions: [],
      excludedFailures: 0,
      summary: 'Tests passed on pre-fix state',
    };
  }

  if (isResultInfraFailure(result, combined)) {
    return {
      outcome: 'INFRA_COMPILE_FAILURE',
      regressionCount: 0,
      matchedAssertions: [],
      excludedFailures: 0,
      summary: 'Vitest compile/setup/module failure on pre-fix state',
    };
  }

  const json = tryExtractVitestJson(result.stdout);
  if (!json) {
    return {
      outcome: 'INFRA_COMPILE_FAILURE',
      regressionCount: 0,
      matchedAssertions: [],
      excludedFailures: 0,
      summary: `Vitest exited ${result.exitCode} without structured JSON assertion evidence`,
    };
  }

  const { assertions, hasSuiteError } = extractVitestAssertions(json, options.worktreePath);
  if (hasSuiteError) {
    return {
      outcome: 'INFRA_COMPILE_FAILURE',
      regressionCount: 0,
      matchedAssertions: [],
      excludedFailures: 0,
      summary: 'Vitest suite failed to load or hit a setup error',
    };
  }

  const matchedAssertions: Array<{ filePath: string; testFullName: string }> = [];
  let excludedFailures = 0;

  for (const item of assertions) {
    if (item.status !== 'failed') continue;
    const key = makeTestKey(item.filePath, item.fullName);
    const allowed = options.allowedTestKeys ? options.allowedTestKeys.has(key) : true;
    if (allowed && hasGenuineAssertionEvidence(item)) {
      matchedAssertions.push({ filePath: item.filePath, testFullName: item.fullName });
    } else {
      excludedFailures += 1;
    }
  }

  if (matchedAssertions.length > 0) {
    return {
      outcome: 'ASSERTION_REGRESSION',
      regressionCount: matchedAssertions.length,
      matchedAssertions,
      excludedFailures,
      summary: `${matchedAssertions.length} genuine assertion regression(s) on pre-fix state`,
    };
  }

  return {
    outcome: 'INFRA_COMPILE_FAILURE',
    regressionCount: 0,
    matchedAssertions: [],
    excludedFailures,
    summary: excludedFailures > 0
      ? `Excluded ${excludedFailures} non-candidate or non-assertion failure(s)`
      : 'Vitest suite failed without matching assertion regressions',
  };
}

async function resolveVitestCommand(worktreePath: string): Promise<{ bin: string; prefixArgs: string[] } | undefined> {
  const localBin = join(worktreePath, 'node_modules', '.bin', 'vitest');
  try {
    await stat(localBin);
    return { bin: localBin, prefixArgs: ['run'] };
  } catch {
    // Fall back to pnpm or npx on PATH.
  }
  const pnpmBin = await resolveExecutableOnPath('pnpm');
  if (pnpmBin) return { bin: pnpmBin, prefixArgs: ['exec', 'vitest', 'run'] };
  const npxBin = await resolveExecutableOnPath('npx');
  if (npxBin) return { bin: npxBin, prefixArgs: ['vitest', 'run'] };
  return undefined;
}

async function defaultVitestRunner(input: VitestReplayRunInput): Promise<VitestReplayRunResult> {
  const cmd = await resolveVitestCommand(input.worktreePath);
  if (!cmd) {
    return {
      exitCode: null,
      stdout: '',
      stderr: 'Neither local vitest, pnpm, nor npx found',
      timedOut: false,
      errorCode: 'ENOENT',
    };
  }

  const reportDir = await mkdtemp(join(tmpdir(), 'vitest-replay-json-'));
  const reportFile = join(reportDir, 'report.json');
  try {
    const res = await execFileSafe(
      cmd.bin,
      [...cmd.prefixArgs, ...input.testPaths, '--reporter=json', `--outputFile=${reportFile}`],
      { cwd: input.worktreePath, timeoutMs: input.timeoutMs },
    );
    const jsonText = await readFile(reportFile, 'utf8').catch(() => '');
    const stdout = jsonText.trim().startsWith('{') ? jsonText : res.stdout;
    return { ...res, stdout };
  } finally {
    await rm(reportDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function linkRepoNodeModules(repoPath: string, worktreePath: string): Promise<void> {
  const srcModules = join(repoPath, 'node_modules');
  const dstModules = join(worktreePath, 'node_modules');
  try {
    await lstat(srcModules);
    await lstat(dstModules).catch(async () => {
      await symlink(srcModules, dstModules, 'dir');
    });
  } catch {
    // Source repo has no node_modules; skip linking.
  }
}

async function cleanupDisposableWorktree(repoPath: string, worktreePath: string): Promise<void> {
  await safeCall(
    () => execResolvedFile('git', ['worktree', 'remove', '--force', worktreePath], { cwd: repoPath }),
    { label: 'replay-worktree-remove', timeoutMs: 15_000 },
  );
  await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  await safeCall(
    () => execResolvedFile('git', ['worktree', 'prune'], { cwd: repoPath }),
    { label: 'replay-worktree-prune', timeoutMs: 15_000 },
  );
}

async function createDetachedHeadWorktree(repoPath: string, worktreeRoot: string, tag: string): Promise<string> {
  const wtPath = join(worktreeRoot, `replay-${tag}-${randomUUID().slice(0, 8)}`);
  await mkdir(worktreeRoot, { recursive: true });
  await execResolvedFile('git', ['worktree', 'add', '--detach', wtPath, 'HEAD'], { cwd: repoPath });
  await linkRepoNodeModules(repoPath, wtPath);
  return wtPath;
}

async function writeSafeCandidateTests(
  wtPath: string,
  safeTestPaths: readonly string[],
  candidateTests: readonly CandidateTestFile[],
): Promise<void> {
  for (let i = 0; i < safeTestPaths.length; i += 1) {
    const rel = safeTestPaths[i]!;
    await assertNoSymlinkInSubpath(wtPath, rel);
    const targetPath = resolve(wtPath, rel);
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, candidateTests[i]!.content, 'utf8');
  }
}

async function readParentGitBlob(
  repoPath: string,
  parentSha: string,
  rawFilePath: string,
): Promise<{ safePath: string; content: string }> {
  const safePath = assertSafeRelativePath(rawFilePath, 'target source');
  const treeRes = await execResolvedFile(
    'git',
    ['ls-tree', parentSha, '--', safePath],
    { cwd: repoPath },
  );
  const line = treeRes.stdout.trim().split(/\r?\n/).filter(Boolean)[0];
  if (!line) {
    throw new Error(`Parent commit ${parentSha} missing target file ${safePath}`);
  }
  const [modeTypeSha] = line.split('\t');
  const [mode, objType] = (modeTypeSha ?? '').trim().split(/\s+/);
  if (mode === '120000') {
    throw new Error(`Refusing symlink blob in parent commit ${parentSha}: ${safePath}`);
  }
  if (objType !== 'blob' || (mode !== '100644' && mode !== '100755')) {
    throw new Error(`Refusing non-regular Git object (${mode} ${objType}) at ${parentSha}:${safePath}`);
  }
  const blobRes = await execResolvedFile(
    'git',
    ['cat-file', 'blob', `${parentSha}:${safePath}`],
    { cwd: repoPath, maxBuffer: 8 * 1024 * 1024 },
  );
  return { safePath, content: blobRes.stdout };
}

async function collectPreExistingTestsOnHead(input: {
  wtPath: string;
  safeTestPaths: readonly string[];
  timeoutMs: number;
  runVitest: ReplayVitestRunner;
}): Promise<Set<string>> {
  const existingPaths: string[] = [];
  for (const rel of input.safeTestPaths) {
    await assertNoSymlinkInSubpath(input.wtPath, rel);
    try {
      const st = await lstat(resolve(input.wtPath, rel));
      if (!st.isFile()) {
        throw new Error(`Pre-existing test path on HEAD is not a regular file: ${rel}`);
      }
      existingPaths.push(rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
  }
  if (existingPaths.length === 0) return new Set();

  const res = await safeCall(
    () => input.runVitest({ worktreePath: input.wtPath, testPaths: existingPaths, timeoutMs: input.timeoutMs }),
    { label: 'replay-head-preexisting', timeoutMs: input.timeoutMs + 5_000 },
  );
  if (!res.ok) {
    throw new Error(`Pre-existing test inventory on HEAD failed: ${res.error}`);
  }
  const combined = `${res.value.stdout}\n${res.value.stderr}`;
  if (res.value.timedOut || res.value.exitCode !== 0 || isResultInfraFailure(res.value, combined)) {
    throw new Error(
      res.value.timedOut
        ? 'Pre-existing test inventory on HEAD timed out'
        : `Pre-existing test inventory on HEAD failed (exit ${res.value.exitCode ?? 'null'})`,
    );
  }
  const json = tryExtractVitestJson(res.value.stdout);
  if (!json) {
    throw new Error('Pre-existing test inventory on HEAD missing structured Vitest JSON output');
  }
  const { assertions, hasSuiteError } = extractVitestAssertions(json, input.wtPath);
  if (hasSuiteError) {
    throw new Error('Pre-existing test inventory on HEAD encountered suite error');
  }
  return new Set(assertions.map((a) => makeTestKey(a.filePath, a.fullName)));
}

interface HeadBaselineEvaluation {
  passed: boolean;
  newlyIntroducedTests: NewlyIntroducedTest[];
  allowedTestKeys: Set<string>;
  reason?: string;
}

async function evaluateHeadBaseline(input: {
  repoPath: string;
  worktreeRoot: string;
  safeTestPaths: readonly string[];
  candidateTests: readonly CandidateTestFile[];
  timeoutMs: number;
  runVitest: ReplayVitestRunner;
}): Promise<HeadBaselineEvaluation> {
  let wtPath: string | undefined;
  try {
    wtPath = await createDetachedHeadWorktree(input.repoPath, input.worktreeRoot, 'head-baseline');
    const preExisting = await collectPreExistingTestsOnHead({
      wtPath,
      safeTestPaths: input.safeTestPaths,
      timeoutMs: input.timeoutMs,
      runVitest: input.runVitest,
    });

    await writeSafeCandidateTests(wtPath, input.safeTestPaths, input.candidateTests);

    const headCall = await safeCall(
      () => input.runVitest({ worktreePath: wtPath!, testPaths: input.safeTestPaths, timeoutMs: input.timeoutMs }),
      { label: 'replay-head-baseline', timeoutMs: input.timeoutMs + 5_000 },
    );
    if (!headCall.ok) {
      return { passed: false, newlyIntroducedTests: [], allowedTestKeys: new Set(), reason: headCall.error };
    }

    const headRes = headCall.value;
    const combined = `${headRes.stdout}\n${headRes.stderr}`;
    if (headRes.exitCode !== 0 || isResultInfraFailure(headRes, combined)) {
      return {
        passed: false,
        newlyIntroducedTests: [],
        allowedTestKeys: new Set(),
        reason: `Candidate tests failed on HEAD (exit ${headRes.exitCode ?? 'null'})`,
      };
    }

    const json = tryExtractVitestJson(headRes.stdout);
    if (!json) {
      return {
        passed: false,
        newlyIntroducedTests: [],
        allowedTestKeys: new Set(),
        reason: 'HEAD baseline did not produce structured Vitest JSON output',
      };
    }

    const { assertions, hasSuiteError } = extractVitestAssertions(json, wtPath);
    if (hasSuiteError || assertions.some((a) => a.status === 'failed')) {
      return {
        passed: false,
        newlyIntroducedTests: [],
        allowedTestKeys: new Set(),
        reason: 'HEAD baseline had suite or assertion failures',
      };
    }

    const newlyIntroducedTests: NewlyIntroducedTest[] = [];
    const allowedTestKeys = new Set<string>();
    for (const item of assertions) {
      if (item.status !== 'passed') continue;
      const key = makeTestKey(item.filePath, item.fullName);
      if (preExisting.has(key) || allowedTestKeys.has(key)) continue;
      allowedTestKeys.add(key);
      newlyIntroducedTests.push({ filePath: item.filePath, testFullName: item.fullName });
    }

    if (newlyIntroducedTests.length === 0) {
      return {
        passed: false,
        newlyIntroducedTests: [],
        allowedTestKeys: new Set(),
        reason: 'Candidate introduced zero newly passing tests on HEAD',
      };
    }

    return { passed: true, newlyIntroducedTests, allowedTestKeys };
  } catch (error) {
    return {
      passed: false,
      newlyIntroducedTests: [],
      allowedTestKeys: new Set(),
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (wtPath) {
      await cleanupDisposableWorktree(input.repoPath, wtPath);
    }
  }
}

async function replayAgainstCommit(input: {
  repoPath: string;
  worktreeRoot: string;
  commit: MinedFixCommit;
  safeTestPaths: readonly string[];
  candidateTests: readonly CandidateTestFile[];
  allowedTestKeys: ReadonlySet<string>;
  timeoutMs: number;
  runVitest: ReplayVitestRunner;
}): Promise<ReplayCommitResult> {
  const startedAt = Date.now();
  let wtPath: string | undefined;

  try {
    const blob = await readParentGitBlob(input.repoPath, input.commit.parentSha, input.commit.filePath);
    wtPath = await createDetachedHeadWorktree(input.repoPath, input.worktreeRoot, input.commit.sha.slice(0, 8));

    await assertNoSymlinkInSubpath(wtPath, blob.safePath);
    const defectiveTargetPath = resolve(wtPath, blob.safePath);
    await mkdir(dirname(defectiveTargetPath), { recursive: true });
    await writeFile(defectiveTargetPath, blob.content, 'utf8');

    await writeSafeCandidateTests(wtPath, input.safeTestPaths, input.candidateTests);

    const vitestCall = await safeCall(
      () => input.runVitest({
        worktreePath: wtPath!,
        testPaths: input.safeTestPaths,
        timeoutMs: input.timeoutMs,
      }),
      { label: `replay-vitest-${input.commit.sha.slice(0, 8)}`, timeoutMs: input.timeoutMs + 5_000 },
    );

    const classified: ClassifiedReplayOutcome = vitestCall.ok
      ? classifyVitestReplayOutcome(vitestCall.value, {
          worktreePath: wtPath,
          allowedTestKeys: input.allowedTestKeys,
        })
      : {
          outcome: 'INFRA_COMPILE_FAILURE',
          regressionCount: 0,
          matchedAssertions: [],
          excludedFailures: 0,
          summary: vitestCall.error,
        };

    const matchedRegressions: MatchedReplayRegression[] = classified.matchedAssertions.map((m) => ({
      filePath: m.filePath,
      testFullName: m.testFullName,
      commitSha: input.commit.sha,
      parentSha: input.commit.parentSha,
      targetFilePath: blob.safePath,
    }));

    return {
      commitSha: input.commit.sha,
      parentSha: input.commit.parentSha,
      subject: input.commit.subject,
      filePath: blob.safePath,
      testPaths: [...input.safeTestPaths],
      outcome: classified.outcome,
      regressionCount: matchedRegressions.length,
      matchedRegressions,
      excludedFailures: classified.excludedFailures,
      durationMs: Math.max(0, Date.now() - startedAt),
      summary: classified.summary,
    };
  } catch (error) {
    return {
      commitSha: input.commit.sha,
      parentSha: input.commit.parentSha,
      subject: input.commit.subject,
      filePath: input.commit.filePath,
      testPaths: [...input.safeTestPaths],
      outcome: 'INFRA_COMPILE_FAILURE',
      regressionCount: 0,
      matchedRegressions: [],
      excludedFailures: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      summary: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (wtPath) {
      await cleanupDisposableWorktree(input.repoPath, wtPath);
    }
  }
}

async function loadVerifiedReplayEvidence(
  evidencePath: string,
  runId: string,
  repoPath: string,
  expectedSha256?: string,
  expectedBytes?: number,
): Promise<PersistedHistoricalReplayEvidence | undefined> {
  try {
    await stat(evidencePath);
  } catch {
    if (expectedSha256) {
      throw new Error(`Expected historical replay evidence missing at ${evidencePath}`);
    }
    return undefined;
  }

  const raw = await readFile(evidencePath, 'utf8');
  const actualBytes = Buffer.byteLength(raw, 'utf8');
  if (expectedBytes !== undefined && actualBytes !== expectedBytes) {
    throw new Error(`Historical replay evidence byte mismatch at ${evidencePath}`);
  }
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (expectedSha256 !== undefined && actualSha !== expectedSha256.toLowerCase()) {
    throw new Error(`Historical replay evidence SHA-256 mismatch at ${evidencePath}`);
  }

  const parsed = await readJsonIfExists<PersistedHistoricalReplayEvidence>(evidencePath);
  if (!parsed || parsed.version !== 1 || parsed.runId !== runId || resolve(parsed.repoPath) !== resolve(repoPath)) {
    throw new Error(`Invalid or mismatched historical replay evidence at ${evidencePath}`);
  }
  return parsed;
}

function summarizeReplays(
  minedCount: number,
  replays: readonly ReplayCommitResult[],
  headBaselinePassed: boolean,
): ShardReplayTotals {
  let assertionRegressions = 0;
  let passedOnPreFix = 0;
  let infraCompileFailures = 0;
  let headBaselineFailed = headBaselinePassed ? 0 : 1;
  const uniqueCommits = new Set<string>();

  for (const r of replays) {
    if (r.outcome === 'ASSERTION_REGRESSION') {
      assertionRegressions += r.regressionCount;
      uniqueCommits.add(r.commitSha);
    } else if (r.outcome === 'PASSED_ON_PRE_FIX') {
      passedOnPreFix += 1;
    } else if (r.outcome === 'HEAD_BASELINE_FAILED') {
      headBaselineFailed += 1;
    } else {
      infraCompileFailures += 1;
    }
  }

  return {
    mined: minedCount,
    replayed: replays.length,
    assertionRegressions,
    uniqueBugCommits: uniqueCommits.size,
    passedOnPreFix,
    infraCompileFailures,
    headBaselineFailed,
  };
}

/**
 * Verifies candidate tests pass on clean HEAD, then replays only newly introduced tests against
 * targeted pre-fix defective blobs reconstructed inside isolated detached HEAD worktrees.
 */
export async function runHistoricalReplayForCandidate(
  input: RunHistoricalReplayInput,
): Promise<RunHistoricalReplayResult> {
  const nowIso = (input.now ?? (() => new Date()))().toISOString();
  const absEvidencePath = resolve(input.evidencePath);
  const existing = await loadVerifiedReplayEvidence(
    absEvidencePath,
    input.runId,
    input.repoPath,
    input.expectedEvidenceSha256,
    input.expectedEvidenceBytes,
  );

  const existingEntry = existing?.entries[input.shardId];
  if (existingEntry && existingEntry.diffHash === input.diffHash) {
    const raw = await readFile(absEvidencePath, 'utf8');
    return {
      evidence: existingEntry,
      reusedFromResume: true,
      ref: {
        path: absEvidencePath,
        sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
        bytes: Buffer.byteLength(raw, 'utf8'),
      },
    };
  }

  const safeTestPaths = input.candidateTests.map((t) => assertSafeCandidateTestPath(t.path));
  const minedCommits = await mineCompatibleFixCommits({
    repoPath: input.repoPath,
    maxCommits: input.maxCommits ?? 10,
    targetFiles: [input.shardId],
    strictTargetOnly: input.strictTargetOnly,
  });

  const worktreeRoot = input.worktreeRoot ?? join(input.repoPath, '.nightshift-worktrees');
  const runVitest = input.runVitest ?? defaultVitestRunner;
  const timeoutMs = input.timeoutMs ?? 60_000;

  const headBaseline = await evaluateHeadBaseline({
    repoPath: input.repoPath,
    worktreeRoot,
    safeTestPaths,
    candidateTests: input.candidateTests,
    timeoutMs,
    runVitest,
  });

  const replays: ReplayCommitResult[] = [];
  if (headBaseline.passed) {
    for (const commit of minedCommits) {
      const replay = await replayAgainstCommit({
        repoPath: input.repoPath,
        worktreeRoot,
        commit,
        safeTestPaths,
        candidateTests: input.candidateTests,
        allowedTestKeys: headBaseline.allowedTestKeys,
        timeoutMs,
        runVitest,
      });
      replays.push(replay);
    }
  }

  const shardEvidence: ShardReplayEvidence = {
    shardId: input.shardId,
    diffHash: input.diffHash,
    testPaths: safeTestPaths,
    recordedAt: nowIso,
    headBaselinePassed: headBaseline.passed,
    newlyIntroducedTests: headBaseline.newlyIntroducedTests,
    minedCommits,
    replays,
    totals: summarizeReplays(minedCommits.length, replays, headBaseline.passed),
  };

  const nextDoc: PersistedHistoricalReplayEvidence = {
    version: 1,
    runId: input.runId,
    repoPath: resolve(input.repoPath),
    updatedAt: nowIso,
    entries: {
      ...(existing?.entries ?? {}),
      [input.shardId]: shardEvidence,
    },
  };

  await writeAtomicJson(absEvidencePath, nextDoc);
  const written = await readFile(absEvidencePath, 'utf8');
  return {
    evidence: shardEvidence,
    reusedFromResume: false,
    ref: {
      path: absEvidencePath,
      sha256: createHash('sha256').update(written, 'utf8').digest('hex'),
      bytes: Buffer.byteLength(written, 'utf8'),
    },
  };
}
