import { lstat, readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { computePatchFingerprint } from '../risk/memory.js';
import type { ShardCheckpoint } from '../state/checkpoint.js';
import {
  isActionableStatus,
  isRecord,
  isStrykerMutantStatus,
  normalizeStatusReason,
  toStrykerLocation,
  validateLocation,
  type MutantCluster,
  type ParsedMutant,
} from '../stryker/types.js';
import { evaluateStringDefaultParamEquivalence } from './equivalentPrefilter.js';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const TEST_SUFFIXES = ['.test', '.spec'] as const;

export type TriageErrorCode =
  | 'INVALID_CLUSTERS'
  | 'INVALID_SOURCE_PATH'
  | 'MISSING_TEST_FILE'
  | 'AMBIGUOUS_TEST_FILE'
  | 'STALE_SOURCE';

export class TriageError extends Error {
  readonly code: TriageErrorCode;

  constructor(code: TriageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TriageError';
    this.code = code;
  }
}

export interface RankedCluster {
  cluster: MutantCluster;
  priority: number;
  survivedCount: number;
  noCoverageCount: number;
  heuristicHints: string[];
}

export interface EquivalentMutantRecord {
  id: string;
  filePath: string;
  mutatorName: string;
  line: number;
  original?: string;
  replacement: string;
  reason: string;
}

export type TriageDecision =
  | {
      decision: 'ACTIONABLE';
      shardId: string;
      testPath: string;
      clusters: RankedCluster[];
      actionableCount: number;
      heuristicHints: string[];
      equivalentMutants: EquivalentMutantRecord[];
    }
  | {
      decision: 'NO_ACTIONABLE';
      shardId: string;
      reason: string;
      clusters: [];
      actionableCount: 0;
    }
  | {
      decision: 'EQUIVALENT_SKIP';
      shardId: string;
      reason: string;
      equivalentMutants: EquivalentMutantRecord[];
      clusters: [];
      actionableCount: 0;
    }
  | {
      decision: 'DEFERRED_TO_HUMAN';
      shardId: string;
      reason: string;
      errorCode: TriageErrorCode;
      clusters: RankedCluster[];
      actionableCount: number;
      equivalentMutants?: EquivalentMutantRecord[];
    };

export interface TriageShardOptions {
  repoPath: string;
  shard: Pick<ShardCheckpoint, 'id' | 'clusters'>;
  rejectedFingerprints?: ReadonlySet<string> | readonly string[];
}

export function parsePersistedClusters(
  rawClusters: readonly unknown[],
  expectedFilePath?: string,
): MutantCluster[] {
  if (!Array.isArray(rawClusters)) {
    throw new TriageError('INVALID_CLUSTERS', 'Persisted clusters must be an array');
  }

  const parsed: MutantCluster[] = [];
  for (const rawCluster of rawClusters) {
    if (!isRecord(rawCluster) || typeof rawCluster.filePath !== 'string' ||
        rawCluster.filePath.length === 0 || !Number.isSafeInteger(rawCluster.startLine) ||
        !Number.isSafeInteger(rawCluster.endLine) || !Array.isArray(rawCluster.mutants)) {
      throw new TriageError('INVALID_CLUSTERS', 'Malformed persisted MutantCluster');
    }
    if (expectedFilePath !== undefined && rawCluster.filePath !== expectedFilePath) {
      throw new TriageError(
        'INVALID_CLUSTERS',
        `Cluster filePath ${rawCluster.filePath} does not match shard ${expectedFilePath}`,
      );
    }

    const mutants: ParsedMutant[] = [];
    for (const rawMutant of rawCluster.mutants) {
      const mutant = parsePersistedMutant(rawMutant, rawCluster.filePath);
      if (isActionableStatus(mutant.status)) {
        mutants.push(mutant);
      }
    }

    if (mutants.length > 0) {
      parsed.push({
        filePath: rawCluster.filePath,
        startLine: rawCluster.startLine as number,
        endLine: rawCluster.endLine as number,
        mutants,
      });
    }
  }
  return parsed;
}

export function classifyAndRankClusters(clusters: readonly MutantCluster[]): RankedCluster[] {
  const ranked = clusters.map((cluster): RankedCluster => {
    let survivedCount = 0;
    let noCoverageCount = 0;
    const heuristicHints: string[] = [];

    for (const mutant of cluster.mutants) {
      if (mutant.status === 'NoCoverage') noCoverageCount += 1;
      else if (mutant.status === 'Survived') survivedCount += 1;

      if (mutant.mutatorName === 'StringLiteral') {
        heuristicHints.push(
          `Mutant ${mutant.id} (line ${mutant.location.start.line}) is a StringLiteral mutation; verify runtime observability before treating as equivalent.`,
        );
      }
    }

    const priority = noCoverageCount * 10 + survivedCount * 5 + cluster.mutants.length;
    return {
      cluster,
      priority,
      survivedCount,
      noCoverageCount,
      heuristicHints,
    };
  });

  return ranked.sort((left, right) =>
    right.priority - left.priority ||
    left.cluster.startLine - right.cluster.startLine ||
    left.cluster.endLine - right.cluster.endLine);
}

export async function resolveVitestTestFile(
  repoPath: string,
  sourcePath: string,
): Promise<string> {
  assertRepoRelativePath(sourcePath, 'INVALID_SOURCE_PATH');
  if (!sourcePath.startsWith('src/')) {
    throw new TriageError('INVALID_SOURCE_PATH', `Source path must live under src/: ${sourcePath}`);
  }

  const repoRoot = await realpath(resolve(repoPath));
  const resolvedSource = await realpath(resolve(repoRoot, sourcePath));
  if (!isWithin(repoRoot, resolvedSource)) {
    throw new TriageError('INVALID_SOURCE_PATH', `Source path escapes repository: ${sourcePath}`);
  }

  const ext = extname(sourcePath);
  if (!SOURCE_EXTENSIONS.includes(ext as (typeof SOURCE_EXTENSIONS)[number])) {
    throw new TriageError('INVALID_SOURCE_PATH', `Unsupported source extension: ${sourcePath}`);
  }

  const subPathWithoutExt = sourcePath.slice('src/'.length, sourcePath.length - ext.length);
  const candidateExts = [ext, ...SOURCE_EXTENSIONS.filter(candidate => candidate !== ext)];
  const candidates: string[] = [];

  for (const suffix of TEST_SUFFIXES) {
    for (const candidateExt of candidateExts) {
      candidates.push(`tests/${subPathWithoutExt}${suffix}${candidateExt}`);
      candidates.push(`src/${subPathWithoutExt}${suffix}${candidateExt}`);
    }
  }

  const matches: string[] = [];
  for (const relCandidate of candidates) {
    const absCandidate = resolve(repoRoot, relCandidate);
    if (!isWithin(repoRoot, absCandidate)) continue;
    try {
      const linkInfo = await lstat(absCandidate);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) continue;
      const canonical = await realpath(absCandidate);
      if (!isWithin(repoRoot, canonical)) continue;
      matches.push(relCandidate);
    } catch {
      // Candidate does not exist.
    }
  }

  if (matches.length === 0) {
    throw new TriageError('MISSING_TEST_FILE', `No matching Vitest test file found for ${sourcePath}`);
  }
  if (matches.length > 1) {
    throw new TriageError(
      'AMBIGUOUS_TEST_FILE',
      `Multiple matching test files found for ${sourcePath}: ${matches.join(', ')}`,
    );
  }
  return matches[0];
}

async function readValidatedSourceText(repoPath: string, sourcePath: string): Promise<string | undefined> {
  assertRepoRelativePath(sourcePath, 'INVALID_SOURCE_PATH');
  const repoRoot = await realpath(resolve(repoPath));
  const absSource = resolve(repoRoot, sourcePath);
  if (!isWithin(repoRoot, absSource)) return undefined;
  try {
    const linkInfo = await lstat(absSource);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) return undefined;
    const canonical = await realpath(absSource);
    if (!isWithin(repoRoot, canonical)) return undefined;
    return await readFile(canonical, 'utf8');
  } catch {
    return undefined;
  }
}

function filterClusterMutants(
  cluster: MutantCluster,
  shardId: string,
  sourceText: string | undefined,
  rejectedSet: ReadonlySet<string>,
  equivalentMutants: EquivalentMutantRecord[],
): { remaining: ParsedMutant[]; rejectedCount: number } {
  const remaining: ParsedMutant[] = [];
  let rejectedCount = 0;

  for (const mutant of cluster.mutants) {
    const fp = computePatchFingerprint({
      mutatorName: mutant.mutatorName,
      file: shardId,
      line: mutant.location.start.line,
      col: mutant.location.start.column,
      replacement: mutant.replacement,
    });
    if (rejectedSet.has(fp)) {
      rejectedCount += 1;
      continue;
    }
    if (sourceText !== undefined) {
      const eq = evaluateStringDefaultParamEquivalence(sourceText, shardId, mutant);
      if (eq.equivalent) {
        equivalentMutants.push({
          id: mutant.id,
          filePath: mutant.filePath,
          mutatorName: mutant.mutatorName,
          line: mutant.location.start.line,
          ...(mutant.original !== undefined ? { original: mutant.original } : {}),
          replacement: mutant.replacement,
          reason: eq.reason,
        });
        continue;
      }
    }
    remaining.push(mutant);
  }

  return { remaining, rejectedCount };
}

export async function triageShard(options: TriageShardOptions): Promise<TriageDecision> {
  const clusters = parsePersistedClusters(options.shard.clusters, options.shard.id);
  const rawActionable = clusters.reduce((sum, c) => sum + c.mutants.length, 0);

  if (rawActionable === 0) {
    return {
      decision: 'NO_ACTIONABLE',
      shardId: options.shard.id,
      reason: 'Zero actionable Survived or NoCoverage mutants in persisted clusters; equivalence is not assumed',
      clusters: [],
      actionableCount: 0,
    };
  }

  const sourceText = await readValidatedSourceText(options.repoPath, options.shard.id);
  const rejectedSet = options.rejectedFingerprints instanceof Set
    ? options.rejectedFingerprints
    : new Set(options.rejectedFingerprints ?? []);
  const equivalentMutants: EquivalentMutantRecord[] = [];
  const filteredClusters: MutantCluster[] = [];
  let rejectedCount = 0;

  for (const cluster of clusters) {
    const filtered = filterClusterMutants(cluster, options.shard.id, sourceText, rejectedSet, equivalentMutants);
    rejectedCount += filtered.rejectedCount;
    if (filtered.remaining.length > 0) {
      filteredClusters.push({ ...cluster, mutants: filtered.remaining });
    }
  }

  const ranked = classifyAndRankClusters(filteredClusters);
  const actionableCount = ranked.reduce((sum, item) => sum + item.cluster.mutants.length, 0);

  if (actionableCount === 0 && equivalentMutants.length > 0) {
    return {
      decision: 'EQUIVALENT_SKIP',
      shardId: options.shard.id,
      reason: equivalentMutants.map(e => `${e.id} (line ${e.line}): ${e.reason}`).join('; '),
      equivalentMutants,
      clusters: [],
      actionableCount: 0,
    };
  }
  if (actionableCount === 0 && rejectedCount > 0) {
    return {
      decision: 'NO_ACTIONABLE',
      shardId: options.shard.id,
      reason: `All ${rejectedCount} actionable mutant(s) matched prior rejected patch fingerprints`,
      clusters: [],
      actionableCount: 0,
    };
  }

  try {
    const testPath = await resolveVitestTestFile(options.repoPath, options.shard.id);
    const heuristicHints = ranked.flatMap(item => item.heuristicHints);
    return {
      decision: 'ACTIONABLE',
      shardId: options.shard.id,
      testPath,
      clusters: ranked,
      actionableCount,
      heuristicHints,
      equivalentMutants,
    };
  } catch (error) {
    if (error instanceof TriageError &&
        (error.code === 'MISSING_TEST_FILE' || error.code === 'AMBIGUOUS_TEST_FILE')) {
      return {
        decision: 'DEFERRED_TO_HUMAN',
        shardId: options.shard.id,
        reason: error.message,
        errorCode: error.code,
        clusters: ranked,
        actionableCount,
        ...(equivalentMutants.length > 0 ? { equivalentMutants } : {}),
      };
    }
    throw error;
  }
}

function parsePersistedMutant(raw: unknown, filePath: string): ParsedMutant {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0 ||
      typeof raw.mutatorName !== 'string' || typeof raw.replacement !== 'string' ||
      !isStrykerMutantStatus(raw.status)) {
    throw new TriageError('INVALID_CLUSTERS', `Malformed persisted mutant in ${filePath}`);
  }
  const location = toStrykerLocation(raw.location);
  if (!location || !validateLocation(location)) {
    throw new TriageError('INVALID_CLUSTERS', `Invalid mutant location for ${raw.id} in ${filePath}`);
  }
  if (raw.original !== undefined && typeof raw.original !== 'string') {
    throw new TriageError('INVALID_CLUSTERS', `Invalid original snippet for ${raw.id} in ${filePath}`);
  }
  return {
    id: raw.id,
    filePath,
    mutatorName: raw.mutatorName,
    replacement: raw.replacement,
    original: raw.original,
    status: raw.status,
    statusReason: normalizeStatusReason(raw.statusReason),
    location,
  };
}

export function assertRepoRelativePath(filePath: string, code: TriageErrorCode): void {
  if (!filePath || filePath.includes('\0') || filePath.includes('\\') ||
      filePath.startsWith('/') || filePath.split('/').includes('..') ||
      filePath.split('/').includes('.') || /^[A-Za-z]:/.test(filePath)) {
    throw new TriageError(code, `Invalid repo-relative path: ${JSON.stringify(filePath)}`);
  }
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
