import type { ExecutionBoundary, MorningReportData, OverallQualityGate, VerifiedCommitRow } from './evidence.js';
import {
  buildMorningHeadline,
  escapeMarkdownCode,
  escapeMarkdownText,
  formatCostUsd,
  formatDuration,
  formatProjectedScore,
  formatScoreMetric,
  formatStopStatus,
  formatTimestamp,
  isProjectionUnsupported,
  partitionHonestStops,
} from './sanitize.js';

export interface RenderMarkdownOptions {
  env?: NodeJS.ProcessEnv;
}

function formatBoundaryLabel(boundary: ExecutionBoundary): string {
  switch (boundary) {
    case 'simulated':
      return 'Simulated Run';
    case 'live':
      return 'Live Run';
    case 'mixed':
      return 'Mixed (Simulated + Live)';
    case 'unknown':
      return 'Unknown Provenance';
  }
}

function formatGateLabel(gate: OverallQualityGate): string {
  switch (gate) {
    case 'PASSED':
      return 'Passed';
    case 'PARTIAL':
      return 'Partial';
    case 'FAILED':
      return 'Failed';
    case 'UNKNOWN':
      return 'Unknown';
  }
}

function renderBoundaryCallout(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { executionBoundary, executionBoundaryDetail, incompleteShift } = data.header;
  const label = formatBoundaryLabel(executionBoundary);
  const detail = escapeMarkdownText(executionBoundaryDetail, env);
  const lines = [`> **Execution Boundary (${label}):** ${detail}`];
  if (incompleteShift) {
    lines.push(
      `> **Shift Incomplete:** ${data.kpis.shardsIncomplete} shard(s) have not reached a terminal state.`,
    );
  }
  return lines.join('\n');
}

function renderHeaderSection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { header } = data;
  const rows = [
    ['Shift Status', header.incompleteShift ? 'Incomplete' : 'Complete'],
    ['Quality Gate', formatGateLabel(header.overallQualityGate)],
    ['Execution Boundary', formatBoundaryLabel(header.executionBoundary)],
    ['Target Repository', escapeMarkdownCode(header.repoPath, env)],
    ['Integration Branch', escapeMarkdownCode(header.integrationBranch, env)],
    ['Shift Start', escapeMarkdownText(formatTimestamp(header.shiftStartAt), env)],
    ['Shift End', escapeMarkdownText(formatTimestamp(header.shiftEndAt), env)],
    ['Duration', escapeMarkdownText(formatDuration(header.durationMs), env)],
    ['Report Generated', escapeMarkdownText(formatTimestamp(header.generatedAt), env)],
  ];

  const table = [
    '| Field | Value |',
    '| :--- | :--- |',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
  ];

  return ['## Morning Summary', '', ...table].join('\n');
}

function renderBaselineBreakdown(data: MorningReportData): string {
  const { kpis } = data;
  if (kpis.baselineTotalMutants === null) {
    return 'Not available (baseline Stryker counts missing)';
  }
  return [
    `total=${kpis.baselineTotalMutants}`,
    `valid=${kpis.baselineValidMutants ?? 0}`,
    `detected=${kpis.baselineDetectedMutants ?? 0}`,
    `killed=${kpis.baselineKilledMutants ?? 0}`,
    `timeout=${kpis.baselineTimeoutMutants ?? 0}`,
    `survived=${kpis.baselineSurvivedMutants ?? 0}`,
    `noCoverage=${kpis.baselineNoCoverageMutants ?? 0}`,
    `compileError=${kpis.baselineCompileErrorMutants ?? 0}`,
    `ignored=${kpis.baselineIgnoredMutants ?? 0}`,
  ].join(', ');
}

function renderProjectionValue(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const unsupported = isProjectionUnsupported(data);
  const { projectedMutationScoreAfter, mutantsKilledByNightshift } = data.kpis;
  if (unsupported) {
    const reason =
      mutantsKilledByNightshift > 0 && projectedMutationScoreAfter.value !== null
        ? 'Verified kills could not be matched to baseline mutant identities; unsupported projection omitted.'
        : projectedMutationScoreAfter.basis;
    return `Not projected — ${escapeMarkdownText(reason, env)}`;
  }
  return `${formatProjectedScore(projectedMutationScoreAfter, false)} — ${escapeMarkdownText(projectedMutationScoreAfter.basis, env)}`;
}

function renderKpiSection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { kpis } = data;
  const cost = kpis.cost;
  const tokenSummary =
    cost.measuredAttempts > 0
      ? `in=${cost.totalInputTokens}, out=${cost.totalOutputTokens}, reasoning=${cost.totalReasoningTokens} (${cost.measuredAttempts} measured, ${cost.unknownAttempts} unknown attempts)`
      : `Not measured (${cost.unknownAttempts} unknown attempts)`;

  const rows = [
    ['Shards Verified / Total', `${kpis.shardsVerified} / ${kpis.shardsTotal}`],
    ['Needs Review (Deferred)', String(kpis.shardsDeferred)],
    ['Incomplete Shards', String(kpis.shardsIncomplete)],
    ['Equivalent Mutants Skipped', String(kpis.shardsEquivalentSkipped)],
    ['Already Covered (No Actionable)', String(kpis.shardsNoActionable)],
    ['Skipped Terminal (Recovery)', String(kpis.shardsSkippedTerminal)],
    ['Mutants Killed by Nightshift', String(kpis.mutantsKilledByNightshift)],
    ['Baseline Mutants', renderBaselineBreakdown(data)],
    ['Baseline Killed Fraction', formatScoreMetric(kpis.baselineKilledFraction)],
    ['Measured Score (Before)', formatScoreMetric(kpis.mutationScoreBefore)],
    ['Measured Score (After)', formatScoreMetric(kpis.mutationScoreAfter)],
    ['Measured After (Touched Files)', formatScoreMetric(kpis.touchedFilesMeasuredAfter)],
    ['Projected Score (After)', renderProjectionValue(data, env)],
    ['Total Cost (USD)', formatCostUsd(cost)],
    ['Cost Completeness', `${cost.status} (${cost.measuredAttempts} measured, ${cost.unknownAttempts} unknown attempts)`],
    ['Token Usage', escapeMarkdownText(tokenSummary, env)],
    ['Token Savings', escapeMarkdownText(kpis.tokenSavings.reason, env)],
  ];

  return [
    '## KPIs, Scores & Cost Completeness',
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
  ].join('\n');
}

function renderHumanAttentionSection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { humanStops } = partitionHonestStops(data.honestStops);
  if (humanStops.length === 0) {
    return [
      '## Needs Human Attention',
      '',
      data.kpis.shardsTotal === 0
        ? '_No shards recorded in this shift._'
        : '_No shards require human attention._',
    ].join('\n');
  }

  const lines = [
    '## Needs Human Attention',
    '',
    '| Shard | Status | Attempts | Reason | Recommended Action |',
    '| :--- | :--- | ---: | :--- | :--- |',
  ];

  for (const stop of humanStops) {
    const statusLabel = formatStopStatus(stop.category, stop.state);
    lines.push(
      `| ${escapeMarkdownCode(stop.shardId, env)} | ${escapeMarkdownText(statusLabel, env)} | ${stop.attempts} | ${escapeMarkdownText(stop.reason, env)} | ${escapeMarkdownText(stop.recommendedAction, env)} |`,
    );
  }

  const withAttempts = humanStops.filter(s => s.attemptDetails.length > 0);
  if (withAttempts.length > 0) {
    lines.push('', '<details>', '<summary>Attempt & Stop Details</summary>', '');
    for (const stop of withAttempts) {
      const statusLabel = formatStopStatus(stop.category, stop.state);
      lines.push(`- ${escapeMarkdownCode(stop.shardId, env)} (${escapeMarkdownText(statusLabel, env)}):`);
      for (const att of stop.attemptDetails) {
        const parts = [`attempt #${att.attempt}`];
        if (att.outcomeStatus) parts.push(`outcome=${escapeMarkdownText(att.outcomeStatus, env)}`);
        if (att.gateCode) parts.push(`gate=${escapeMarkdownText(att.gateCode, env)}`);
        if (att.sessionId) parts.push(`session=${escapeMarkdownCode(att.sessionId, env)}`);
        if (att.usage) {
          if (att.usage.status === 'measured') {
            parts.push(
              `usage=measured ($${(att.usage.estimatedUsdMicros / 1_000_000).toFixed(4)}, in=${att.usage.inputTokens}, out=${att.usage.outputTokens})`,
            );
          } else {
            parts.push(`usage=unknown (${escapeMarkdownText(att.usage.reason, env)})`);
          }
        } else {
          parts.push('usage=unknown');
        }
        if (att.stopReason) parts.push(`stop=${escapeMarkdownText(att.stopReason, env)}`);
        lines.push(`  - ${parts.join(' | ')}`);
      }
    }
    lines.push('', '</details>');
  }

  return lines.join('\n');
}

function formatBoolStatus(val: boolean | null): string {
  if (val === true) return 'Pass';
  if (val === false) return 'Fail';
  return 'Not recorded';
}

function renderVerifiedCommitsSection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  if (data.verifiedCommits.length === 0) {
    return [
      '## Verified Commits & Mutant Evidence',
      '',
      '_No verified commits recorded._',
    ].join('\n');
  }

  const orderedCommits: VerifiedCommitRow[] = [...data.verifiedCommits].sort((a, b) => {
    const shardCmp = a.shardId.localeCompare(b.shardId, 'en');
    if (shardCmp !== 0) return shardCmp;
    return a.clusterKey.localeCompare(b.clusterKey, 'en');
  });

  const lines = [
    '## Verified Commits & Mutant Evidence',
    '',
    '| Shard | Cluster | Commit | Test Path | Attempts | Vitest | Quality Gate | Mutants Killed |',
    '| :--- | :--- | :--- | :--- | ---: | :--- | :--- | ---: |',
  ];

  for (const row of orderedCommits) {
    lines.push(
      `| ${escapeMarkdownCode(row.shardId, env)} | ${escapeMarkdownCode(row.clusterKey, env)} | ${escapeMarkdownCode(row.commitSha, env)} | ${escapeMarkdownCode(row.testPath, env)} | ${row.attempts} | ${formatBoolStatus(row.vitestPassed)} | ${formatBoolStatus(row.qualityGatePassed)} | ${row.killedMutants.length} |`,
    );
  }

  lines.push('', '<details>', '<summary>Verification Summaries & Killed Mutants</summary>', '');
  for (const row of orderedCommits) {
    lines.push(
      `- ${escapeMarkdownCode(row.shardId, env)} / ${escapeMarkdownCode(row.clusterKey, env)} (${escapeMarkdownCode(row.commitSha, env)})`,
    );
    lines.push(`  - Vitest: ${escapeMarkdownText(row.vitestSummary, env)}`);
    lines.push(`  - Quality Gate: ${escapeMarkdownText(row.qualityGateSummary, env)}`);
    if (row.killedMutants.length === 0) {
      lines.push('  - Killed Mutants: none recorded');
    } else {
      for (const m of row.killedMutants) {
        lines.push(
          `  - Mutant ${escapeMarkdownCode(m.id, env)}: ${escapeMarkdownText(m.mutatorName, env)} at line ${m.line} -> ${escapeMarkdownCode(m.replacement, env)}`,
        );
      }
    }
  }
  lines.push('', '</details>');

  return lines.join('\n');
}

function renderEquivalentMutantsSection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  if (data.equivalentMutants.length === 0) {
    return '';
  }

  const ordered = [...data.equivalentMutants].sort((a, b) => {
    const shardCmp = a.shardId.localeCompare(b.shardId, 'en');
    if (shardCmp !== 0) return shardCmp;
    return a.line - b.line || a.id.localeCompare(b.id, 'en');
  });

  const lines = [
    '## Equivalent Mutants Excluded (Prefilter)',
    '',
    '| Shard | Shard State | Mutant | Mutator | Line | Mutation | Equivalent Reason |',
    '| :--- | :--- | :--- | :--- | ---: | :--- | :--- |',
  ];

  for (const eq of ordered) {
    const mut = eq.original !== undefined
      ? `${escapeMarkdownCode(eq.original, env)} &rarr; ${escapeMarkdownCode(eq.replacement, env)}`
      : escapeMarkdownCode(eq.replacement, env);
    lines.push(
      `| ${escapeMarkdownCode(eq.shardId, env)} | ${escapeMarkdownText(eq.shardState, env)} | ${escapeMarkdownCode(eq.id, env)} | ${escapeMarkdownText(eq.mutatorName, env)} | ${eq.line} | ${mut} | ${escapeMarkdownText(eq.reason, env)} |`,
    );
  }
  return lines.join('\n');
}

function renderNoActionableSection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { noActionableStops } = partitionHonestStops(data.honestStops);
  if (noActionableStops.length === 0) {
    return '';
  }

  const lines = [
    '## Already Covered (No Actionable Mutants)',
    '',
    '| Shard | Reason |',
    '| :--- | :--- |',
  ];
  for (const stop of noActionableStops) {
    lines.push(`| ${escapeMarkdownCode(stop.shardId, env)} | ${escapeMarkdownText(stop.reason, env)} |`);
  }
  return lines.join('\n');
}

function renderRecoverySection(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { recovery } = data;
  const skippedList =
    recovery.skippedTerminalShards.length > 0
      ? recovery.skippedTerminalShards.map(s => escapeMarkdownCode(s, env)).join(', ')
      : 'none';
  const reusedList =
    recovery.reusedGeneratedShards.length > 0
      ? recovery.reusedGeneratedShards.map(s => escapeMarkdownCode(s, env)).join(', ')
      : 'none';

  const lines = [
    '## Crash-Recovery Proof',
    '',
    `- **Interruption:** ${escapeMarkdownText(formatTimestamp(recovery.interruptionTimestamp), env)}`,
    `- **Detection:** ${escapeMarkdownText(formatTimestamp(recovery.detectionTimestamp), env)}`,
    `- **Skipped Terminal Shards (${recovery.skippedTerminalShards.length}):** ${skippedList}`,
    `- **Reused Generated Shards (${recovery.reusedGeneratedShards.length}):** ${reusedList}`,
  ];

  if (recovery.events.length === 0) {
    lines.push('', '_No crash-recovery events recorded._');
    return lines.join('\n');
  }

  lines.push(
    '',
    '| Timestamp | Kind | Event | Shard | Message |',
    '| :--- | :--- | :--- | :--- | :--- |',
  );
  for (const ev of recovery.events) {
    lines.push(
      `| ${escapeMarkdownText(formatTimestamp(ev.timestamp), env)} | ${escapeMarkdownText(ev.kind, env)} | ${escapeMarkdownCode(ev.event, env)} | ${ev.shardId ? escapeMarkdownCode(ev.shardId, env) : '—'} | ${escapeMarkdownText(ev.message, env)} |`,
    );
  }

  return lines.join('\n');
}

export function renderMorningReportMarkdown(
  data: MorningReportData,
  options: RenderMarkdownOptions = {},
): string {
  const env = options.env;
  const headline = escapeMarkdownText(buildMorningHeadline(data), env);
  const equivalentSection = renderEquivalentMutantsSection(data, env);
  const noActionable = renderNoActionableSection(data, env);

  const sections = [
    '# Stryker Nightshift — Morning Report',
    '',
    `**${headline}**`,
    '',
    renderBoundaryCallout(data, env),
    '',
    renderHeaderSection(data, env),
    '',
    renderKpiSection(data, env),
    '',
    renderHumanAttentionSection(data, env),
    '',
    renderVerifiedCommitsSection(data, env),
    ...(equivalentSection ? ['', equivalentSection] : []),
    ...(noActionable ? ['', noActionable] : []),
    '',
    renderRecoverySection(data, env),
    '',
  ];
  return sections.join('\n');
}
