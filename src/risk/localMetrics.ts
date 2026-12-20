import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import { safeCall } from '../utils/safeCall.js';

const execFileAsync = promisify(execFile);
const DEFAULT_GIT_TIMEOUT_MS = 10_000;

export interface LocalFileMetrics {
  file: string;
  churn: number;
  fixFrequency: number;
  coverageRatio: number | null;
  astLoc: number;
  astComplexity: number;
  locTimesComplexity: number;
}

export interface GitCommandResult {
  stdout: string;
}

export type GitRunner = (repoPath: string, args: readonly string[], signal: AbortSignal) => Promise<GitCommandResult>;

export interface CollectLocalMetricsOptions {
  repoPath: string;
  targets: readonly string[];
  coveragePath?: string;
  gitTimeoutMs?: number;
  maxCommits?: number;
  runGitFn?: GitRunner;
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

async function defaultRunGit(
  repoPath: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<GitCommandResult> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repoPath,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    signal,
  });
  return { stdout };
}

function normalizeNumstatFile(rawPath: string): string {
  const cleaned = rawPath.trim();
  const arrowIndex = cleaned.indexOf('=>');
  if (arrowIndex === -1) {
    return normalizePath(cleaned);
  }
  // Handle git rename syntax like "src/{old.ts => new.ts}" or "old.ts => new.ts"
  const braceOpen = cleaned.indexOf('{');
  const braceClose = cleaned.indexOf('}');
  if (braceOpen !== -1 && braceClose > braceOpen) {
    const prefix = cleaned.slice(0, braceOpen);
    const suffix = cleaned.slice(braceClose + 1);
    const inside = cleaned.slice(braceOpen + 1, braceClose);
    const after = inside.split('=>')[1]?.trim() ?? '';
    return normalizePath(`${prefix}${after}${suffix}`.replaceAll('//', '/'));
  }
  return normalizePath(cleaned.slice(arrowIndex + 2).trim());
}

export function parseGitNumstatChurn(stdout: string): Map<string, number> {
  const churnByFile = new Map<string, number>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    if (parts[0] === '-' && parts[1] === '-') continue;
    const added = Number(parts[0]);
    const deleted = Number(parts[1]);
    if (!Number.isFinite(added) || !Number.isFinite(deleted)) continue;
    const filePath = normalizeNumstatFile(parts.slice(2).join('\t'));
    if (!filePath) continue;
    churnByFile.set(filePath, (churnByFile.get(filePath) ?? 0) + added + deleted);
  }
  return churnByFile;
}

export function parseGitFixFrequency(stdout: string): Map<string, number> {
  const fixByFile = new Map<string, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const filePath = normalizePath(line.trim());
    if (!filePath) continue;
    fixByFile.set(filePath, (fixByFile.get(filePath) ?? 0) + 1);
  }
  return fixByFile;
}

function resolveCoverageFileKey(repoPath: string, rawSourceFile: string): string {
  const normalized = rawSourceFile.replaceAll('\\', '/');
  if (normalized.startsWith('/')) {
    const rel = relative(resolve(repoPath), resolve(normalized));
    if (!rel.startsWith('..')) {
      return normalizePath(rel);
    }
  }
  return normalizePath(normalized);
}

export function parseLcovCoverage(lcovText: string, repoPath: string): Map<string, number> {
  const coverageMap = new Map<string, number>();
  let currentFile = '';
  let linesFound = 0;
  let linesHit = 0;

  const flush = (): void => {
    if (currentFile && linesFound > 0) {
      coverageMap.set(currentFile, Math.min(1, Math.max(0, linesHit / linesFound)));
    }
    currentFile = '';
    linesFound = 0;
    linesHit = 0;
  };

  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      currentFile = resolveCoverageFileKey(repoPath, line.slice(3));
    } else if (line.startsWith('LF:')) {
      linesFound = Number(line.slice(3)) || 0;
    } else if (line.startsWith('LH:')) {
      linesHit = Number(line.slice(3)) || 0;
    } else if (line === 'end_of_record') {
      flush();
    }
  }
  flush();
  return coverageMap;
}

async function readCoverageMap(repoPath: string, coveragePath?: string): Promise<Map<string, number>> {
  const lcovCandidate = coveragePath
    ? resolve(repoPath, coveragePath)
    : join(repoPath, 'coverage', 'lcov.info');

  const lcovRes = await safeCall(() => readFile(lcovCandidate, 'utf8'), { label: 'read-lcov' });
  if (lcovRes.ok) {
    return parseLcovCoverage(lcovRes.value, repoPath);
  }

  const summaryPath = join(repoPath, 'coverage', 'coverage-summary.json');
  const summaryRes = await safeCall(() => readFile(summaryPath, 'utf8'), { label: 'read-coverage-summary' });
  if (!summaryRes.ok) {
    return new Map<string, number>();
  }

  const map = new Map<string, number>();
  try {
    const parsed = JSON.parse(summaryRes.value) as Record<string, { lines?: { pct?: number } }>;
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'total') continue;
      const pct = value?.lines?.pct;
      if (typeof pct === 'number' && Number.isFinite(pct)) {
        map.set(resolveCoverageFileKey(repoPath, key), Math.min(1, Math.max(0, pct / 100)));
      }
    }
  } catch {
    return new Map<string, number>();
  }
  return map;
}

function isComplexityBranchNode(node: ts.Node): boolean {
  if (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node)
  ) {
    return true;
  }
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    return (
      kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      kind === ts.SyntaxKind.BarBarToken ||
      kind === ts.SyntaxKind.QuestionQuestionToken
    );
  }
  return false;
}

export function computeAstLocAndComplexity(
  fileName: string,
  sourceText: string,
): { astLoc: number; astComplexity: number; locTimesComplexity: number } {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, sourceText);
  const codeLines = new Set<number>();

  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    const pos = scanner.getTokenStart();
    const { line } = sourceFile.getLineAndCharacterOfPosition(pos);
    codeLines.add(line);
  }

  let astComplexity = 1;
  const visit = (node: ts.Node): void => {
    if (isComplexityBranchNode(node)) {
      astComplexity += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const astLoc = codeLines.size;
  return {
    astLoc,
    astComplexity,
    locTimesComplexity: astLoc * astComplexity,
  };
}

export async function collectLocalFileMetrics(
  options: CollectLocalMetricsOptions,
): Promise<Record<string, LocalFileMetrics>> {
  const repoPath = resolve(options.repoPath);
  const runGitFn = options.runGitFn ?? defaultRunGit;
  const timeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxCountArg = options.maxCommits ? [`--max-count=${options.maxCommits}`] : [];
  const normalizedTargets = options.targets.map(normalizePath);
  const targetArgs = normalizedTargets.length > 0 ? ['--', ...normalizedTargets] : [];

  const [numstatRes, fixRes, coverageMap] = await Promise.all([
    safeCall(
      signal => runGitFn(repoPath, ['log', '--numstat', '--format=', ...maxCountArg, ...targetArgs], signal),
      { timeoutMs, label: 'git-numstat' },
    ),
    safeCall(
      signal => runGitFn(repoPath, ['log', '--grep=fix', '-i', '--name-only', '--format=', ...maxCountArg, ...targetArgs], signal),
      { timeoutMs, label: 'git-fix-frequency' },
    ),
    readCoverageMap(repoPath, options.coveragePath),
  ]);

  const churnMap = numstatRes.ok ? parseGitNumstatChurn(numstatRes.value.stdout) : new Map<string, number>();
  const fixMap = fixRes.ok ? parseGitFixFrequency(fixRes.value.stdout) : new Map<string, number>();

  const result: Record<string, LocalFileMetrics> = {};
  for (const file of normalizedTargets) {
    const sourceRes = await safeCall(
      () => readFile(join(repoPath, file), 'utf8'),
      { label: `read-source:${file}` },
    );
    const ast = sourceRes.ok
      ? computeAstLocAndComplexity(file, sourceRes.value)
      : { astLoc: 0, astComplexity: 1, locTimesComplexity: 0 };

    result[file] = {
      file,
      churn: churnMap.get(file) ?? 0,
      fixFrequency: fixMap.get(file) ?? 0,
      coverageRatio: coverageMap.get(file) ?? null,
      astLoc: ast.astLoc,
      astComplexity: ast.astComplexity,
      locTimesComplexity: ast.locTimesComplexity,
    };
  }

  return result;
}
