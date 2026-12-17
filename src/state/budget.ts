import type { Checkpoint, ShardCheckpoint } from './checkpoint.js';
import type { TirionUsage } from '../workers/tirionWorker.js';

interface BudgetAttemptRecord {
  attempt: number;
  sessionId?: string;
  usage?: TirionUsage;
}

interface BudgetClusterProgress {
  attempts?: number;
  sessionId?: string;
  usage?: TirionUsage;
  attemptRecords?: BudgetAttemptRecord[];
}

interface BudgetSurgeonState {
  attempt?: number;
  sessionId?: string;
  usage?: TirionUsage;
  clusters?: Record<string, BudgetClusterProgress>;
}

export interface BudgetAccounting {
  spentUsdMicros: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  measuredAttempts: number;
  unresolvedAttempts: number;
  unresolvedDetails: string[];
}

export type BudgetDecision =
  | {
      allowed: true;
      accounting: BudgetAccounting;
      remainingUsdMicros: number | null;
    }
  | {
      allowed: false;
      accounting: BudgetAccounting;
      reason: string;
    };

const BUDGET_USD_RE = /^(\d+)(?:\.(\d{1,6}))?$/;

export function parseBudgetUsdMicros(raw: string): number {
  const trimmed = raw.trim();
  const match = BUDGET_USD_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      '--budget-usd must be a non-negative decimal USD amount with at most 6 decimal places (e.g. 0, 1.50, 0.002500)',
    );
  }
  const whole = Number(match[1]);
  const frac = Number((match[2] ?? '').padEnd(6, '0'));
  const micros = whole * 1_000_000 + frac;
  if (!Number.isSafeInteger(micros) || micros < 0) {
    throw new Error('--budget-usd exceeds safe integer micro-dollar range');
  }
  return micros;
}

export function formatUsdMicros(micros: number): string {
  const safe = Math.max(0, Math.trunc(micros));
  const whole = Math.floor(safe / 1_000_000);
  const frac = String(safe % 1_000_000).padStart(6, '0');
  return `${whole}.${frac}`;
}

function safeAdd(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new Error(`Unsafe integer overflow in ${label}: ${a} + ${b}`);
  }
  return sum;
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isMeasuredUsageValid(usage: TirionUsage | undefined): usage is Extract<TirionUsage, { status: 'measured' }> {
  return Boolean(
    usage &&
      usage.status === 'measured' &&
      isNonNegSafeInt(usage.estimatedUsdMicros) &&
      isNonNegSafeInt(usage.inputTokens) &&
      isNonNegSafeInt(usage.outputTokens) &&
      isNonNegSafeInt(usage.reasoningOutputTokens),
  );
}

function usageSignature(usage: TirionUsage | undefined): string {
  if (!usage) return 'none';
  if (usage.status === 'measured') {
    if (!isMeasuredUsageValid(usage)) return 'measured:invalid';
    return `measured:${usage.inputTokens}:${usage.outputTokens}:${usage.reasoningOutputTokens}:${usage.estimatedUsdMicros}`;
  }
  return `unknown:${usage.reason}`;
}

function addMeasuredUsage(usage: Extract<TirionUsage, { status: 'measured' }>, acc: BudgetAccounting): void {
  acc.measuredAttempts += 1;
  acc.spentUsdMicros = safeAdd(acc.spentUsdMicros, usage.estimatedUsdMicros, 'spentUsdMicros');
  acc.totalInputTokens = safeAdd(acc.totalInputTokens, usage.inputTokens, 'totalInputTokens');
  acc.totalOutputTokens = safeAdd(acc.totalOutputTokens, usage.outputTokens, 'totalOutputTokens');
  acc.totalReasoningTokens = safeAdd(acc.totalReasoningTokens, usage.reasoningOutputTokens, 'totalReasoningTokens');
}

function recordUnresolved(detail: string, acc: BudgetAccounting): void {
  acc.unresolvedAttempts += 1;
  acc.unresolvedDetails.push(detail);
}

function reconcileClusterSpend(
  shardId: string,
  clusterKey: string,
  cluster: BudgetClusterProgress,
  acc: BudgetAccounting,
): number {
  const reservedCount = isNonNegSafeInt(cluster.attempts) ? cluster.attempts : 0;
  const records = Array.isArray(cluster.attemptRecords) ? cluster.attemptRecords : [];

  if (records.length > 0) {
    const byAttempt = new Map<number, { sig: string; usage: TirionUsage | undefined; conflict: boolean }>();
    let invalidAttemptCount = 0;

    for (const rec of records) {
      if (!isNonNegSafeInt(rec?.attempt) || rec.attempt < 1) {
        invalidAttemptCount += 1;
        recordUnresolved(`${shardId}:${clusterKey}#invalid`, acc);
        continue;
      }
      const sig = usageSignature(rec.usage);
      const existing = byAttempt.get(rec.attempt);
      if (!existing) {
        byAttempt.set(rec.attempt, { sig, usage: rec.usage, conflict: false });
      } else if (existing.sig !== sig) {
        existing.conflict = true;
      }
    }

    let maxAttempt = reservedCount;
    for (const attemptNum of byAttempt.keys()) {
      if (attemptNum > maxAttempt) maxAttempt = attemptNum;
    }

    let accounted = invalidAttemptCount;
    for (let attemptNum = 1; attemptNum <= maxAttempt; attemptNum += 1) {
      const entry = byAttempt.get(attemptNum);
      if (!entry) {
        accounted += 1;
        recordUnresolved(`${shardId}:${clusterKey}#${attemptNum} (missing attempt record)`, acc);
        continue;
      }
      accounted += 1;
      if (entry.conflict) {
        recordUnresolved(`${shardId}:${clusterKey}#${attemptNum} (conflicting duplicate usage)`, acc);
        continue;
      }
      if (isMeasuredUsageValid(entry.usage)) {
        addMeasuredUsage(entry.usage, acc);
      } else {
        recordUnresolved(`${shardId}:${clusterKey}#${attemptNum}`, acc);
      }
    }
    return accounted;
  }

  // Legacy cluster record without attemptRecords
  if (reservedCount > 0 || cluster.usage || cluster.sessionId) {
    const count = Math.max(1, reservedCount);
    if (isMeasuredUsageValid(cluster.usage)) {
      addMeasuredUsage(cluster.usage, acc);
    } else {
      recordUnresolved(`${shardId}:${clusterKey}#1`, acc);
    }
    for (let attemptNum = 2; attemptNum <= count; attemptNum += 1) {
      recordUnresolved(`${shardId}:${clusterKey}#${attemptNum} (missing attempt record)`, acc);
    }
    return count;
  }

  return 0;
}

export function collectShardSpend(shard: ShardCheckpoint, acc: BudgetAccounting): void {
  const surgeonState = (shard.surgeonState ?? {}) as BudgetSurgeonState;
  const shardAttempts = isNonNegSafeInt(shard.attempts) ? shard.attempts : 0;
  let reconciledAttempts = 0;

  if (surgeonState.clusters) {
    for (const [clusterKey, cluster] of Object.entries(surgeonState.clusters)) {
      reconciledAttempts += reconcileClusterSpend(shard.id, clusterKey, cluster, acc);
    }
  } else if (surgeonState.attempt || surgeonState.usage || surgeonState.sessionId) {
    const legacyCount = Math.max(1, isNonNegSafeInt(surgeonState.attempt) ? surgeonState.attempt : 1);
    if (isMeasuredUsageValid(surgeonState.usage)) {
      addMeasuredUsage(surgeonState.usage, acc);
    } else {
      recordUnresolved(`${shard.id}#1`, acc);
    }
    for (let i = 2; i <= legacyCount; i += 1) {
      recordUnresolved(`${shard.id}#${i} (missing legacy attempt)`, acc);
    }
    reconciledAttempts = legacyCount;
  }

  if (shardAttempts > reconciledAttempts) {
    const missing = shardAttempts - reconciledAttempts;
    for (let i = 1; i <= missing; i += 1) {
      recordUnresolved(`${shard.id}#unaccounted-${reconciledAttempts + i}`, acc);
    }
  }
}

export function computeCheckpointSpend(checkpoint: Checkpoint | null): BudgetAccounting {
  const acc: BudgetAccounting = {
    spentUsdMicros: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    measuredAttempts: 0,
    unresolvedAttempts: 0,
    unresolvedDetails: [],
  };
  if (!checkpoint) return acc;

  for (const shard of Object.values(checkpoint.shards)) {
    collectShardSpend(shard, acc);
  }
  return acc;
}

export function evaluateBudget(
  checkpoint: Checkpoint | null,
  budgetUsdMicros: number | undefined,
): BudgetDecision {
  const accounting = computeCheckpointSpend(checkpoint);
  if (budgetUsdMicros === undefined) {
    return { allowed: true, accounting, remainingUsdMicros: null };
  }

  if (accounting.unresolvedAttempts > 0) {
    return {
      allowed: false,
      accounting,
      reason:
        `Budget stop before paid generation: ${accounting.unresolvedAttempts} prior attempt(s) have unresolved/unknown spend ` +
        `(${accounting.unresolvedDetails.join(', ')}) under configured --budget-usd $${formatUsdMicros(budgetUsdMicros)} ` +
        '(post-call estimate cutoff, not a provider hard cap).',
    };
  }

  if (accounting.spentUsdMicros >= budgetUsdMicros) {
    return {
      allowed: false,
      accounting,
      reason:
        `Budget exhausted before paid generation: cumulative estimated spend $${formatUsdMicros(accounting.spentUsdMicros)} ` +
        `reached configured --budget-usd $${formatUsdMicros(budgetUsdMicros)} ` +
        '(post-call estimate cutoff, not a provider hard cap).',
    };
  }

  return {
    allowed: true,
    accounting,
    remainingUsdMicros: budgetUsdMicros - accounting.spentUsdMicros,
  };
}
