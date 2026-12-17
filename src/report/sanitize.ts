import { redactSecrets } from '../workers/tirionWorker.js';
import type {
  CostSummary,
  HonestStopCategory,
  HonestStopRow,
  MorningReportData,
  ProjectedScoreMetric,
  ScoreMetric,
} from './evidence.js';

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const DANGEROUS_SCHEME_RE = /\b(javascript|data|vbscript):/gi;
const MARKDOWN_SYNTAX_RE = /([[\]()|`*_~#])/g;

const STOP_PRIORITY: Record<HonestStopCategory, number> = {
  DEFERRED_TO_HUMAN: 0,
  INCOMPLETE: 1,
  EQUIVALENT_SKIP: 2,
  NO_ACTIONABLE: 3,
};

const UTC_FORMATTER = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: 'UTC',
});

export function sanitizeSingleLine(value: string, env?: NodeJS.ProcessEnv): string {
  return redactSecrets(value, env)
    .replace(/\r?\n|\t/g, ' ')
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();
}

export function escapeHtml(value: string, env?: NodeJS.ProcessEnv): string {
  return redactSecrets(value, env)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function escapeMarkdownText(value: string, env?: NodeJS.ProcessEnv): string {
  return sanitizeSingleLine(value, env)
    .replaceAll('\\', '\\\\')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(MARKDOWN_SYNTAX_RE, '\\$1')
    .replaceAll('://', '&#58;//')
    .replace(DANGEROUS_SCHEME_RE, '$1&#58;');
}

export function escapeMarkdownCode(value: string, env?: NodeJS.ProcessEnv): string {
  const safe = escapeHtml(sanitizeSingleLine(value, env), env)
    .replaceAll('|', '&#124;')
    .replaceAll('://', '&#58;//')
    .replace(DANGEROUS_SCHEME_RE, '$1&#58;');
  return `<code>${safe}</code>`;
}

export function formatTimestamp(iso: string | null): string {
  if (!iso) return 'Not recorded';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'Invalid timestamp';
  return `${UTC_FORMATTER.format(new Date(ms))} UTC`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'Not recorded';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatScoreMetric(metric: ScoreMetric): string {
  if (metric.value === null) {
    return metric.status === 'partial' ? 'Partial (unmeasured)' : 'Not measured';
  }
  return metric.status === 'partial'
    ? `${metric.value.toFixed(2)}% (partial)`
    : `${metric.value.toFixed(2)}%`;
}

export function isProjectionUnsupported(data: MorningReportData): boolean {
  const { projectedMutationScoreAfter, mutantsKilledByNightshift } = data.kpis;
  if (projectedMutationScoreAfter.value === null) return true;
  return (
    mutantsKilledByNightshift > 0 &&
    projectedMutationScoreAfter.basis.includes('+ 0 baseline-matched')
  );
}

export function formatProjectedScore(
  metric: ProjectedScoreMetric,
  unsupported = false,
): string {
  if (unsupported || metric.value === null) {
    return 'Not projected';
  }
  return metric.status === 'partial'
    ? `${metric.value.toFixed(2)}% (partial)`
    : `${metric.value.toFixed(2)}%`;
}

export function formatCostUsd(cost: CostSummary): string {
  if (cost.totalUsd === null) {
    return cost.status === 'partial' ? 'Partial (unmeasured)' : 'Not measured';
  }
  return cost.status === 'partial'
    ? `$${cost.totalUsd.toFixed(4)} (partial)`
    : `$${cost.totalUsd.toFixed(4)}`;
}

export function formatStopStatus(category: HonestStopCategory, state: string): string {
  switch (category) {
    case 'DEFERRED_TO_HUMAN':
      return 'Needs Review';
    case 'INCOMPLETE':
      return `Incomplete (${state.toLowerCase()})`;
    case 'EQUIVALENT_SKIP':
      return 'Equivalent Mutant';
    case 'NO_ACTIONABLE':
      return 'Already Covered';
  }
}

export function sortHonestStops(stops: readonly HonestStopRow[]): HonestStopRow[] {
  return [...stops].sort((a, b) => {
    const prioDiff = STOP_PRIORITY[a.category] - STOP_PRIORITY[b.category];
    if (prioDiff !== 0) return prioDiff;
    return a.shardId.localeCompare(b.shardId, 'en');
  });
}

export function partitionHonestStops(stops: readonly HonestStopRow[]): {
  humanStops: HonestStopRow[];
  noActionableStops: HonestStopRow[];
} {
  const sorted = sortHonestStops(stops);
  return {
    humanStops: sorted.filter(s => s.category !== 'NO_ACTIONABLE'),
    noActionableStops: sorted.filter(s => s.category === 'NO_ACTIONABLE'),
  };
}

export function buildMorningHeadline(data: MorningReportData): string {
  const { kpis, verifiedCommits, header } = data;
  if (kpis.shardsTotal === 0) {
    return 'No shards were processed in this shift.';
  }

  const actionableCount = kpis.shardsDeferred + kpis.shardsIncomplete + kpis.shardsEquivalentSkipped;
  const attentionText =
    actionableCount === 0
      ? 'No shards require human attention'
      : `${actionableCount} shard${actionableCount === 1 ? '' : 's'} need${actionableCount === 1 ? 's' : ''} attention`;

  const verifiedText = `${kpis.shardsVerified} verified (${kpis.mutantsKilledByNightshift} mutant${kpis.mutantsKilledByNightshift === 1 ? '' : 's'} killed across ${verifiedCommits.length} commit${verifiedCommits.length === 1 ? '' : 's'})`;
  const noopText =
    kpis.shardsNoActionable > 0
      ? `, and ${kpis.shardsNoActionable} already covered`
      : '';
  const shiftPrefix = header.incompleteShift ? 'Shift incomplete: ' : '';

  return `${shiftPrefix}${attentionText}; ${verifiedText}${noopText}.`;
}
