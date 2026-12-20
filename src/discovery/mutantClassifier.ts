import { stat, readFile } from 'node:fs/promises';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import ts from 'typescript';
import { evaluateStringDefaultParamEquivalence } from '../crew/equivalentPrefilter.js';
import type { EquivalentMutantRecord } from '../crew/triage.js';
import { computePatchFingerprint } from '../risk/memory.js';
import type { MutantCluster, ParsedMutant } from '../stryker/types.js';
import { readJsonIfExists, writeAtomicJson } from '../utils/atomicJson.js';
import { execResolvedFile } from '../utils/executable.js';
import { safeCall } from '../utils/safeCall.js';
import type { SpecQuestion } from './contractGuard.js';

export type MutantClassification =
  | 'MISSING_TEST'
  | 'EQUIVALENT_CANDIDATE'
  | 'SPEC_QUESTION'
  | 'UNREACHABLE_CANDIDATE';

export interface CommitAgeBadge {
  commitSha: string;
  authorTimeIso: string;
  ageDays: number;
  badge: string;
}

export interface ClassifiedMutant {
  mutantId: string;
  filePath: string;
  line: number;
  mutatorName: string;
  replacement: string;
  classification: MutantClassification;
  reason: string;
  specQuestionId?: string;
  replaySeed?: number;
  replayPath?: string;
  counterexample?: unknown[];
  commitAgeBadge?: CommitAgeBadge;
}

export interface ReachabilityResult {
  entryExists: boolean;
  graphComplete: boolean;
  reachableFiles: Set<string>;
  incompleteReasons: string[];
}

export interface ShardClassificationResult {
  shardId: string;
  classified: ClassifiedMutant[];
  counts: Record<MutantClassification, number>;
  missingTestClusters: MutantCluster[];
  equivalentMutants: EquivalentMutantRecord[];
  tombstonedCount: number;
  graphComplete: boolean;
}

export interface PersistedClassifiedEvidence {
  version: 1;
  updatedAt: string;
  shards: Record<string, {
    counts: Record<MutantClassification, number>;
    tombstonedCount: number;
    graphComplete: boolean;
    classified: ClassifiedMutant[];
  }>;
}

export interface ClassifyMutantsInput {
  repoPath: string;
  shardId: string;
  clusters: readonly MutantCluster[];
  sourceText?: string;
  rejectedFingerprints?: ReadonlySet<string> | readonly string[];
  specQuestions?: readonly SpecQuestion[];
  reachability?: ReachabilityResult;
  now?: () => Date;
  blameFn?: typeof getLineCommitAgeBadge;
}

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const JS_EXT_RE = /\.(jsx?|mjs|cjs)$/;
const BLAME_WINDOW_LINES = 30;

function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    const info = await stat(absPath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function resolveRelativeModule(
  repoPath: string,
  fromFileRel: string,
  specifier: string,
): Promise<string | undefined> {
  const baseDir = dirname(resolve(repoPath, fromFileRel));
  const rawTarget = resolve(baseDir, specifier);
  const candidates: string[] = [rawTarget];

  if (JS_EXT_RE.test(rawTarget)) {
    const stem = rawTarget.replace(JS_EXT_RE, '');
    for (const ext of TS_EXTENSIONS) candidates.push(`${stem}${ext}`);
  } else {
    for (const ext of TS_EXTENSIONS) candidates.push(`${rawTarget}${ext}`);
    for (const ext of TS_EXTENSIONS) candidates.push(join(rawTarget, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      const rel = toPosix(normalize(relative(repoPath, candidate)));
      if (!rel.startsWith('..')) return rel;
    }
  }
  return undefined;
}

function collectModuleSpecifiers(sf: ts.SourceFile): {
  specifiers: string[];
  incompleteReasons: string[];
} {
  const specifiers: string[] = [];
  const incompleteReasons: string[] = [];

  for (const stmt of sf.statements) {
    if ((ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) && stmt.moduleSpecifier) {
      if (ts.isStringLiteral(stmt.moduleSpecifier)) {
        specifiers.push(stmt.moduleSpecifier.text);
      } else {
        incompleteReasons.push('Non-literal module specifier in import/export');
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynImport || isRequire) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) {
          specifiers.push(arg.text);
        } else {
          incompleteReasons.push('Dynamic import/require with non-literal specifier');
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { specifiers, incompleteReasons };
}

export async function analyzeBarrelReachability(
  repoPath: string,
  entryRelPath = 'src/mod.ts',
): Promise<ReachabilityResult> {
  const entryAbs = resolve(repoPath, entryRelPath);
  if (!(await fileExists(entryAbs))) {
    return {
      entryExists: false,
      graphComplete: false,
      reachableFiles: new Set(),
      incompleteReasons: [`Entry barrel ${entryRelPath} not found`],
    };
  }

  const reachableFiles = new Set<string>();
  const incompleteReasons: string[] = [];
  const queue: string[] = [entryRelPath];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (reachableFiles.has(current)) continue;
    reachableFiles.add(current);

    const text = await readFile(resolve(repoPath, current), 'utf8');
    const sf = ts.createSourceFile(current, text, ts.ScriptTarget.Latest, true);
    const { specifiers, incompleteReasons: fileReasons } = collectModuleSpecifiers(sf);
    for (const r of fileReasons) incompleteReasons.push(`${current}: ${r}`);

    for (const spec of specifiers) {
      if (spec.startsWith('@/') || spec.startsWith('~/') || spec.startsWith('#')) {
        incompleteReasons.push(`${current}: path-aliased import '${spec}'`);
        continue;
      }
      if (!spec.startsWith('.')) continue;

      const resolved = await resolveRelativeModule(repoPath, current, spec);
      if (!resolved) {
        incompleteReasons.push(`${current}: unresolved relative import '${spec}'`);
        continue;
      }
      if (!reachableFiles.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return {
    entryExists: true,
    graphComplete: incompleteReasons.length === 0,
    reachableFiles,
    incompleteReasons,
  };
}

export function parseGitBlamePorcelain(
  output: string,
  targetLine: number,
  now: Date = new Date(),
): CommitAgeBadge | undefined {
  const lines = output.split(/\r?\n/);
  let currentSha = '';
  let currentFinalLine = -1;
  let fallbackSha = '';
  let fallbackTime: number | undefined;

  for (const raw of lines) {
    const headerMatch = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(raw);
    if (headerMatch) {
      currentSha = headerMatch[1]!;
      currentFinalLine = Number(headerMatch[2]);
      if (!fallbackSha) fallbackSha = currentSha;
      continue;
    }
    if (raw.startsWith('author-time ')) {
      const epochSec = Number(raw.slice('author-time '.length).trim());
      if (!Number.isFinite(epochSec)) continue;
      if (fallbackTime === undefined) fallbackTime = epochSec;
      if (currentFinalLine === targetLine && currentSha) {
        return formatAgeBadge(currentSha, epochSec, now);
      }
    }
  }

  if (fallbackSha && fallbackTime !== undefined) {
    return formatAgeBadge(fallbackSha, fallbackTime, now);
  }
  return undefined;
}

function formatAgeBadge(sha: string, epochSec: number, now: Date): CommitAgeBadge {
  const shortSha = sha.slice(0, 7);
  const authorDate = new Date(epochSec * 1000);
  const ageDays = Math.max(0, Math.floor((now.getTime() - authorDate.getTime()) / 86_400_000));
  return {
    commitSha: shortSha,
    authorTimeIso: authorDate.toISOString(),
    ageDays,
    badge: `${ageDays}d old (${shortSha})`,
  };
}

export async function getLineCommitAgeBadge(
  repoPath: string,
  filePath: string,
  line: number,
  totalLines?: number,
  now: Date = new Date(),
): Promise<CommitAgeBadge | undefined> {
  const startLine = Math.max(1, line - 14);
  const rawEnd = startLine + BLAME_WINDOW_LINES - 1;
  const endLine = totalLines !== undefined ? Math.min(totalLines, rawEnd) : rawEnd;
  if (endLine < startLine) return undefined;

  const res = await safeCall(
    () => execResolvedFile(
      'git',
      ['blame', '--line-porcelain', '-L', `${startLine},${endLine}`, '--', filePath],
      { cwd: repoPath, timeout: 3_000 },
    ),
    { timeoutMs: 3_500, label: `git-blame:${filePath}:${line}` },
  );
  if (!res.ok) return undefined;
  return parseGitBlamePorcelain(res.value.stdout, line, now);
}

function findMatchingSpecQuestion(
  shardId: string,
  line: number,
  questions: readonly SpecQuestion[],
): SpecQuestion | undefined {
  for (const q of questions) {
    if (q.file === shardId && line >= q.line && line <= q.endLine) {
      return q;
    }
  }
  return undefined;
}

function toEquivalentRecord(mutant: ParsedMutant, reason: string): EquivalentMutantRecord {
  return {
    id: mutant.id,
    filePath: mutant.filePath,
    mutatorName: mutant.mutatorName,
    line: mutant.location.start.line,
    ...(mutant.original !== undefined ? { original: mutant.original } : {}),
    replacement: mutant.replacement,
    reason,
  };
}

export async function classifySurvivingMutants(
  input: ClassifyMutantsInput,
): Promise<ShardClassificationResult> {
  const rejectedSet = input.rejectedFingerprints instanceof Set
    ? input.rejectedFingerprints
    : new Set(input.rejectedFingerprints ?? []);
  const specQuestions = input.specQuestions ?? [];
  const blameFn = input.blameFn ?? getLineCommitAgeBadge;
  const now = (input.now ?? (() => new Date()))();
  const totalLines = input.sourceText ? input.sourceText.split(/\r?\n/).length : undefined;

  const classified: ClassifiedMutant[] = [];
  const equivalentMutants: EquivalentMutantRecord[] = [];
  const missingTestClusters: MutantCluster[] = [];
  const counts: Record<MutantClassification, number> = {
    MISSING_TEST: 0,
    EQUIVALENT_CANDIDATE: 0,
    SPEC_QUESTION: 0,
    UNREACHABLE_CANDIDATE: 0,
  };
  let tombstonedCount = 0;

  const isUnreachableFile = Boolean(
    input.reachability?.entryExists &&
    input.reachability.graphComplete &&
    !input.reachability.reachableFiles.has(input.shardId),
  );

  for (const cluster of input.clusters) {
    const missingMutants: ParsedMutant[] = [];
    for (const mutant of cluster.mutants) {
      const fp = computePatchFingerprint({
        mutatorName: mutant.mutatorName,
        file: input.shardId,
        line: mutant.location.start.line,
        col: mutant.location.start.column,
        replacement: mutant.replacement,
      });
      if (rejectedSet.has(fp)) {
        tombstonedCount += 1;
        continue;
      }

      const classifiedItem = await classifySingleMutant({
        mutant,
        shardId: input.shardId,
        repoPath: input.repoPath,
        sourceText: input.sourceText,
        specQuestions,
        isUnreachableFile,
        totalLines,
        now,
        blameFn,
      });
      classified.push(classifiedItem);
      counts[classifiedItem.classification] += 1;

      if (classifiedItem.classification === 'EQUIVALENT_CANDIDATE') {
        equivalentMutants.push(toEquivalentRecord(mutant, classifiedItem.reason));
      } else if (classifiedItem.classification === 'MISSING_TEST') {
        missingMutants.push(mutant);
      }
    }
    if (missingMutants.length > 0) {
      missingTestClusters.push({ ...cluster, mutants: missingMutants });
    }
  }

  return {
    shardId: input.shardId,
    classified,
    counts,
    missingTestClusters,
    equivalentMutants,
    tombstonedCount,
    graphComplete: Boolean(input.reachability?.graphComplete),
  };
}

async function classifySingleMutant(input: {
  mutant: ParsedMutant;
  shardId: string;
  repoPath: string;
  sourceText?: string;
  specQuestions: readonly SpecQuestion[];
  isUnreachableFile: boolean;
  totalLines?: number;
  now: Date;
  blameFn: typeof getLineCommitAgeBadge;
}): Promise<ClassifiedMutant> {
  const { mutant, shardId } = input;
  const line = mutant.location.start.line;
  const base = {
    mutantId: mutant.id,
    filePath: shardId,
    line,
    mutatorName: mutant.mutatorName,
    replacement: mutant.replacement,
  };

  if (input.sourceText !== undefined) {
    const eq = evaluateStringDefaultParamEquivalence(input.sourceText, shardId, mutant);
    if (eq.equivalent) {
      return { ...base, classification: 'EQUIVALENT_CANDIDATE', reason: eq.reason };
    }
  }

  const sq = findMatchingSpecQuestion(shardId, line, input.specQuestions);
  if (sq) {
    return {
      ...base,
      classification: 'SPEC_QUESTION',
      reason: sq.question,
      specQuestionId: sq.id,
      replaySeed: sq.seed,
      replayPath: sq.replayPath,
      counterexample: sq.counterexample,
    };
  }

  if (input.isUnreachableFile) {
    const badge = await input.blameFn(input.repoPath, shardId, line, input.totalLines, input.now);
    return {
      ...base,
      classification: 'UNREACHABLE_CANDIDATE',
      reason: `Not transitively reachable from src/mod.ts barrel${badge ? ` (${badge.badge})` : ''}`,
      ...(badge ? { commitAgeBadge: badge } : {}),
    };
  }

  return {
    ...base,
    classification: 'MISSING_TEST',
    reason: 'Surviving mutant requires targeted test coverage',
  };
}

export async function loadClassifiedEvidence(
  filePath: string,
): Promise<PersistedClassifiedEvidence | undefined> {
  const loaded = await readJsonIfExists<PersistedClassifiedEvidence>(filePath);
  if (!loaded || loaded.version !== 1 || typeof loaded.shards !== 'object' || loaded.shards === null) {
    return undefined;
  }
  return loaded;
}

export async function persistClassifiedEvidence(
  filePath: string,
  result: ShardClassificationResult,
  now: Date = new Date(),
): Promise<PersistedClassifiedEvidence> {
  const existing = await loadClassifiedEvidence(filePath);
  const next: PersistedClassifiedEvidence = {
    version: 1,
    updatedAt: now.toISOString(),
    shards: {
      ...(existing?.shards ?? {}),
      [result.shardId]: {
        counts: result.counts,
        tombstonedCount: result.tombstonedCount,
        graphComplete: result.graphComplete,
        classified: result.classified,
      },
    },
  };
  await writeAtomicJson(filePath, next);
  return next;
}
