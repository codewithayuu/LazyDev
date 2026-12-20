import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { LocalFileMetrics } from './localMetrics.js';
import type { TargetDeadEndRecall } from './memory.js';
import type { SonarTargetMetrics } from './sonarMetrics.js';
import { safeCall } from '../utils/safeCall.js';

const DEFAULT_MIN_TIME_BUDGET_MS = 60_000;
const DEFAULT_MAX_TIME_BUDGET_MS = 600_000;
const DEFAULT_MIN_TOKEN_BUDGET = 4_000;
const DEFAULT_MAX_TOKEN_BUDGET = 64_000;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface RiskScoringInput {
  file: string;
  sonar: SonarTargetMetrics;
  local: LocalFileMetrics;
  memory: TargetDeadEndRecall;
}

export interface RiskQueueEntry {
  file: string;
  riskScore: number;
  estimatedCost: number;
  bucketIndex: number;
  shardOrder: number;
  timeBudgetMs: number;
  tokenBudget: number;
  skipDeadEnd: boolean;
  skipReason?: string;
  rejectedFingerprints: string[];
  cheatViolations: string[];
  unresolvedSpecQuestions: string[];
  metrics: {
    sonar: SonarTargetMetrics;
    local: LocalFileMetrics;
  };
}

export interface RiskQueueBucketSummary {
  bucketIndex: number;
  totalCost: number;
  totalTimeBudgetMs: number;
  totalTokenBudget: number;
  files: string[];
}

export interface RiskQueueDocument {
  version: 1;
  runId: string;
  repoPath: string;
  createdAt: string;
  sonarSource: 'sonar' | 'cache' | 'empty';
  workerCount: number;
  orderedTargets: string[];
  skippedTargets: Array<{ file: string; reason: string }>;
  buckets: RiskQueueBucketSummary[];
  entries: RiskQueueEntry[];
}

export interface RiskQueueArtifactRef {
  path: string;
  sha256: string;
  bytes: number;
}

export interface BuildRiskQueueOptions {
  runId: string;
  repoPath: string;
  targets: readonly string[];
  sonarByFile: Record<string, SonarTargetMetrics>;
  localByFile: Record<string, LocalFileMetrics>;
  memoryByFile: Record<string, TargetDeadEndRecall>;
  sonarSource?: 'sonar' | 'cache' | 'empty';
  workerCount?: number;
  runsRoot?: string;
  queuePath?: string;
  minTimeBudgetMs?: number;
  maxTimeBudgetMs?: number;
  minTokenBudget?: number;
  maxTokenBudget?: number;
  now?: () => Date;
}

export interface PersistedRiskQueue {
  queue: RiskQueueDocument;
  ref: RiskQueueArtifactRef;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function defaultSonar(file: string): SonarTargetMetrics {
  return { file, cognitiveComplexity: 0, openIssues: 0, hotspots: 0 };
}

function defaultLocal(file: string): LocalFileMetrics {
  return {
    file,
    churn: 0,
    fixFrequency: 0,
    coverageRatio: null,
    astLoc: 0,
    astComplexity: 1,
    locTimesComplexity: 0,
  };
}

function defaultMemory(file: string): TargetDeadEndRecall {
  return {
    file,
    rejectedFingerprints: [],
    rejectedPatches: [],
    cheatViolations: [],
    unresolvedSpecQuestions: [],
    shouldSkipTarget: false,
  };
}

export function computeTargetRiskScore(input: RiskScoringInput): {
  riskScore: number;
  estimatedCost: number;
} {
  const coverageGap = 1 - (input.local.coverageRatio ?? 0.5);
  const sonarComplexity = Math.min(input.sonar.cognitiveComplexity, 100) * 0.4;
  const sonarIssues = input.sonar.openIssues * 8 + input.sonar.hotspots * 10;
  const churnScore = Math.log1p(Math.max(0, input.local.churn)) * 3;
  const fixScore = Math.max(0, input.local.fixFrequency) * 6;
  const astScore = Math.log1p(Math.max(0, input.local.locTimesComplexity)) * 2.5;
  const rawScore = coverageGap * 25 + sonarComplexity + sonarIssues + churnScore + fixScore + astScore;

  const baseCost =
    1 +
    Math.log1p(Math.max(0, input.local.locTimesComplexity)) * 2 +
    Math.min(input.sonar.cognitiveComplexity, 100) * 0.25 +
    Math.log1p(Math.max(0, input.local.churn)) * 0.5 +
    input.memory.rejectedFingerprints.length * 0.5;

  return {
    riskScore: round3(rawScore),
    estimatedCost: round3(Math.max(1, baseCost)),
  };
}

function computeShardBudgets(
  estimatedCost: number,
  maxCost: number,
  options: {
    minTimeBudgetMs: number;
    maxTimeBudgetMs: number;
    minTokenBudget: number;
    maxTokenBudget: number;
  },
): { timeBudgetMs: number; tokenBudget: number } {
  const ratio = maxCost > 1 ? clamp((estimatedCost - 1) / (maxCost - 1), 0, 1) : 0;
  const timeBudgetMs = Math.round(
    options.minTimeBudgetMs + ratio * (options.maxTimeBudgetMs - options.minTimeBudgetMs),
  );
  const tokenBudget = Math.round(
    options.minTokenBudget + ratio * (options.maxTokenBudget - options.minTokenBudget),
  );
  return { timeBudgetMs, tokenBudget };
}

function compareLptPriority(
  a: { estimatedCost: number; riskScore: number; file: string },
  b: { estimatedCost: number; riskScore: number; file: string },
): number {
  if (b.estimatedCost !== a.estimatedCost) return b.estimatedCost - a.estimatedCost;
  if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
  return a.file.localeCompare(b.file);
}

function compareRiskOrder(
  a: { riskScore: number; estimatedCost: number; file: string },
  b: { riskScore: number; estimatedCost: number; file: string },
): number {
  if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
  if (b.estimatedCost !== a.estimatedCost) return b.estimatedCost - a.estimatedCost;
  return a.file.localeCompare(b.file);
}

function pickLightestBucket(buckets: readonly RiskQueueBucketSummary[]): number {
  let bestIdx = 0;
  for (let i = 1; i < buckets.length; i += 1) {
    if (buckets[i]!.totalCost < buckets[bestIdx]!.totalCost) {
      bestIdx = i;
    }
  }
  return bestIdx;
}

function interleaveLptBuckets(buckets: readonly RiskQueueBucketSummary[]): string[] {
  const ordered: string[] = [];
  const maxLen = buckets.reduce((acc, b) => Math.max(acc, b.files.length), 0);
  for (let row = 0; row < maxLen; row += 1) {
    for (const bucket of buckets) {
      const file = bucket.files[row];
      if (file !== undefined) ordered.push(file);
    }
  }
  return ordered;
}

function buildActiveEntries(
  scoredByFile: ReadonlyMap<string, {
    file: string;
    sonar: SonarTargetMetrics;
    local: LocalFileMetrics;
    memory: TargetDeadEndRecall;
    riskScore: number;
    estimatedCost: number;
  }>,
  orderedFiles: readonly string[],
  bucketByFile: ReadonlyMap<string, number>,
  maxCost: number,
  budgetOpts: {
    minTimeBudgetMs: number;
    maxTimeBudgetMs: number;
    minTokenBudget: number;
    maxTokenBudget: number;
  },
): RiskQueueEntry[] {
  return orderedFiles.map((file, idx) => {
    const item = scoredByFile.get(file)!;
    const budgets = computeShardBudgets(item.estimatedCost, maxCost, budgetOpts);
    return {
      file: item.file,
      riskScore: item.riskScore,
      estimatedCost: item.estimatedCost,
      bucketIndex: bucketByFile.get(item.file) ?? 0,
      shardOrder: idx + 1,
      timeBudgetMs: budgets.timeBudgetMs,
      tokenBudget: budgets.tokenBudget,
      skipDeadEnd: false,
      rejectedFingerprints: item.memory.rejectedFingerprints,
      cheatViolations: item.memory.cheatViolations.map(v => `${v.rule}: ${v.detail}`),
      unresolvedSpecQuestions: item.memory.unresolvedSpecQuestions.map(q => q.question),
      metrics: { sonar: item.sonar, local: item.local },
    };
  });
}

export function buildRiskQueueDocument(options: BuildRiskQueueOptions): RiskQueueDocument {
  if (!SAFE_RUN_ID_RE.test(options.runId) || options.runId === '.' || options.runId === '..') {
    throw new Error(`Invalid runId for risk queue: '${options.runId}'`);
  }
  const workerCount = Math.max(1, Math.floor(options.workerCount ?? 1));
  const budgetOpts = {
    minTimeBudgetMs: options.minTimeBudgetMs ?? DEFAULT_MIN_TIME_BUDGET_MS,
    maxTimeBudgetMs: options.maxTimeBudgetMs ?? DEFAULT_MAX_TIME_BUDGET_MS,
    minTokenBudget: options.minTokenBudget ?? DEFAULT_MIN_TOKEN_BUDGET,
    maxTokenBudget: options.maxTokenBudget ?? DEFAULT_MAX_TOKEN_BUDGET,
  };
  const now = options.now ?? (() => new Date());

  const scored = options.targets.map((file) => {
    const sonar = options.sonarByFile[file] ?? defaultSonar(file);
    const local = options.localByFile[file] ?? defaultLocal(file);
    const memory = options.memoryByFile[file] ?? defaultMemory(file);
    const { riskScore, estimatedCost } = computeTargetRiskScore({ file, sonar, local, memory });
    return { file, sonar, local, memory, riskScore, estimatedCost };
  });

  const active = scored.filter(item => !item.memory.shouldSkipTarget);
  const skipped = scored.filter(item => item.memory.shouldSkipTarget).sort(compareRiskOrder);
  const maxCost = active.reduce((acc, item) => Math.max(acc, item.estimatedCost), 1);
  const lptSorted = [...active].sort(compareLptPriority);

  const buckets: RiskQueueBucketSummary[] = Array.from({ length: workerCount }, (_, bucketIndex) => ({
    bucketIndex,
    totalCost: 0,
    totalTimeBudgetMs: 0,
    totalTokenBudget: 0,
    files: [],
  }));

  const bucketByFile = new Map<string, number>();
  for (const item of lptSorted) {
    const bucketIndex = pickLightestBucket(buckets);
    const bucket = buckets[bucketIndex]!;
    const budgets = computeShardBudgets(item.estimatedCost, maxCost, budgetOpts);
    bucket.totalCost = round3(bucket.totalCost + item.estimatedCost);
    bucket.totalTimeBudgetMs += budgets.timeBudgetMs;
    bucket.totalTokenBudget += budgets.tokenBudget;
    bucket.files.push(item.file);
    bucketByFile.set(item.file, bucketIndex);
  }

  const orderedTargets = interleaveLptBuckets(buckets);
  const scoredByFile = new Map(active.map(item => [item.file, item] as const));
  const entries = buildActiveEntries(scoredByFile, orderedTargets, bucketByFile, maxCost, budgetOpts);

  for (const item of skipped) {
    entries.push({
      file: item.file,
      riskScore: item.riskScore,
      estimatedCost: item.estimatedCost,
      bucketIndex: 0,
      shardOrder: 0,
      timeBudgetMs: budgetOpts.minTimeBudgetMs,
      tokenBudget: budgetOpts.minTokenBudget,
      skipDeadEnd: true,
      skipReason: item.memory.skipReason ?? 'Skipped prior dead end',
      rejectedFingerprints: item.memory.rejectedFingerprints,
      cheatViolations: item.memory.cheatViolations.map(v => `${v.rule}: ${v.detail}`),
      unresolvedSpecQuestions: item.memory.unresolvedSpecQuestions.map(q => q.question),
      metrics: { sonar: item.sonar, local: item.local },
    });
  }

  return {
    version: 1,
    runId: options.runId,
    repoPath: resolve(options.repoPath),
    createdAt: now().toISOString(),
    sonarSource: options.sonarSource ?? 'empty',
    workerCount,
    orderedTargets,
    skippedTargets: skipped.map(item => ({
      file: item.file,
      reason: item.memory.skipReason ?? 'Skipped prior dead end',
    })),
    buckets,
    entries,
  };
}

export function resolveRiskQueuePath(runId: string, runsRoot = 'runs'): string {
  if (!SAFE_RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
    throw new Error(`Invalid runId for queue path: '${runId}'`);
  }
  return resolve(runsRoot, runId, 'queue.json');
}

export async function persistRiskQueueAtomic(
  queue: RiskQueueDocument,
  queuePath?: string,
  runsRoot = 'runs',
): Promise<PersistedRiskQueue> {
  const targetPath = queuePath ? resolve(queuePath) : resolveRiskQueuePath(queue.runId, runsRoot);
  const text = `${JSON.stringify(queue, null, 2)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');

  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }

  return {
    queue,
    ref: {
      path: targetPath,
      sha256,
      bytes,
    },
  };
}

export async function loadRiskQueue(
  queuePath: string,
  expectedSha256?: string,
): Promise<RiskQueueDocument | null> {
  const res = await safeCall(() => readFile(resolve(queuePath), 'utf8'), { label: 'load-risk-queue' });
  if (!res.ok) {
    return null;
  }
  if (expectedSha256) {
    const actualSha = createHash('sha256').update(res.value, 'utf8').digest('hex');
    if (actualSha !== expectedSha256) {
      throw new Error(`Risk queue SHA-256 mismatch at ${queuePath}`);
    }
  }
  const parsed = JSON.parse(res.value) as Partial<RiskQueueDocument>;
  if (parsed.version !== 1 || !Array.isArray(parsed.orderedTargets) || !Array.isArray(parsed.entries)) {
    throw new Error(`Invalid risk queue JSON at ${queuePath}`);
  }
  return parsed as RiskQueueDocument;
}

export async function buildAndPersistRiskQueue(
  options: BuildRiskQueueOptions,
): Promise<PersistedRiskQueue> {
  const queue = buildRiskQueueDocument(options);
  return persistRiskQueueAtomic(queue, options.queuePath, options.runsRoot);
}

export function getRiskEntryForTarget(
  queue: RiskQueueDocument | undefined,
  file: string,
): RiskQueueEntry | undefined {
  if (!queue) return undefined;
  return queue.entries.find(entry => entry.file === file);
}

export function getRiskQueueArtifactDir(runId: string, runsRoot = 'runs'): string {
  return join(resolve(runsRoot), runId);
}
