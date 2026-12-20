import type {
  ExecutionBoundary,
  HonestStopCategory,
  HonestStopRow,
  MorningReportData,
  OverallQualityGate,
  RecoveryTimelineEvent,
  VerifiedCommitRow,
} from './evidence.js';
import {
  buildMorningHeadline,
  escapeHtml,
  formatCostUsd,
  formatDuration,
  formatProjectedScore,
  formatScoreMetric,
  formatStopStatus,
  formatTimestamp,
  isProjectionUnsupported,
  partitionHonestStops,
} from './sanitize.js';

export interface RenderHtmlOptions {
  env?: NodeJS.ProcessEnv;
}

const CSS = `
:root {
  --bg: #0b0f17;
  --surface: #111827;
  --surface-2: #1a2333;
  --border: #263244;
  --text: #e6edf3;
  --muted: #9fb0c3;
  --accent: #58a6ff;
  --ok: #3fb950;
  --ok-bg: rgba(63, 185, 80, 0.14);
  --warn: #d29922;
  --warn-bg: rgba(210, 153, 34, 0.15);
  --bad: #f85149;
  --bad-bg: rgba(248, 81, 73, 0.15);
  --sim: #a371f7;
  --sim-bg: rgba(163, 113, 247, 0.16);
  --neutral-bg: rgba(159, 176, 195, 0.14);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.28);
}

@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    --bg: #f6f8fa;
    --surface: #ffffff;
    --surface-2: #f0f3f6;
    --border: #d0d7de;
    --text: #1f2328;
    --muted: #59636e;
    --accent: #0969da;
    --ok: #1a7f37;
    --ok-bg: rgba(26, 127, 55, 0.12);
    --warn: #9a6700;
    --warn-bg: rgba(154, 103, 0, 0.12);
    --bad: #cf222e;
    --bad-bg: rgba(207, 34, 46, 0.12);
    --sim: #8250df;
    --sim-bg: rgba(130, 80, 223, 0.12);
    --neutral-bg: rgba(89, 99, 110, 0.12);
    --shadow: 0 1px 3px rgba(31, 35, 40, 0.08);
  }
}

:root[data-theme="light"] {
  --bg: #f6f8fa;
  --surface: #ffffff;
  --surface-2: #f0f3f6;
  --border: #d0d7de;
  --text: #1f2328;
  --muted: #59636e;
  --accent: #0969da;
  --ok: #1a7f37;
  --ok-bg: rgba(26, 127, 55, 0.12);
  --warn: #9a6700;
  --warn-bg: rgba(154, 103, 0, 0.12);
  --bad: #cf222e;
  --bad-bg: rgba(207, 34, 46, 0.12);
  --sim: #8250df;
  --sim-bg: rgba(130, 80, 223, 0.12);
  --neutral-bg: rgba(89, 99, 110, 0.12);
  --shadow: 0 1px 3px rgba(31, 35, 40, 0.08);
}

*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 15px;
  line-height: 1.55;
}

.container {
  max-width: 1220px;
  margin: 0 auto;
  padding: 1.5rem 1.25rem 3rem;
}

.header {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.25rem 1.5rem;
  margin-bottom: 1.25rem;
  box-shadow: var(--shadow);
}

.header-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
}

.title {
  margin: 0;
  font-size: 1.5rem;
  line-height: 1.25;
}

.headline {
  margin: 0.4rem 0 0;
  font-size: 1rem;
  font-weight: 500;
  color: var(--text);
}

.header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.theme-btn {
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.4rem 0.75rem;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
}

.theme-btn:focus-visible,
summary:focus-visible,
.table-wrap:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.banner {
  margin-top: 1rem;
  padding: 0.75rem 1rem;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 0.92rem;
}

.banner-sim { border-color: var(--sim); background: var(--sim-bg); }
.banner-warn { border-color: var(--warn); background: var(--warn-bg); }
.banner-ok { border-color: var(--ok); background: var(--ok-bg); }

.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 0.75rem 1rem;
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
}

.meta-item {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.meta-label {
  font-size: 0.74rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}

.meta-value {
  font-size: 0.9rem;
  overflow-wrap: break-word;
}

.ts-nowrap {
  white-space: nowrap;
  display: inline-block;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.badge-ok { color: var(--ok); background: var(--ok-bg); }
.badge-warn { color: var(--warn); background: var(--warn-bg); }
.badge-bad { color: var(--bad); background: var(--bad-bg); }
.badge-sim { color: var(--sim); background: var(--sim-bg); }
.badge-neutral { color: var(--muted); background: var(--neutral-bg); }

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0.9rem;
  margin-bottom: 1.25rem;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1rem 1.1rem;
  box-shadow: var(--shadow);
  min-width: 0;
}

.kpi-label {
  font-size: 0.76rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}

.kpi-value {
  font-size: 1.4rem;
  font-weight: 700;
  margin: 0.25rem 0;
  line-height: 1.25;
}

.kpi-note {
  font-size: 0.84rem;
  color: var(--muted);
  margin: 0;
}

.section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.2rem 1.35rem;
  margin-bottom: 1.25rem;
  box-shadow: var(--shadow);
}

.section-title {
  margin: 0 0 0.85rem;
  font-size: 1.12rem;
}

.table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
}

th, td {
  text-align: left;
  padding: 0.55rem 0.65rem;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

th {
  background: var(--surface-2);
  font-size: 0.74rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--muted);
}

tr:last-child td { border-bottom: none; }

code {
  font-family: var(--mono);
  font-size: 0.84em;
  background: var(--surface-2);
  padding: 0.1rem 0.35rem;
  border-radius: 4px;
}

.path-code {
  word-break: normal;
  overflow-wrap: break-word;
}

details {
  margin-top: 0.4rem;
}

summary {
  cursor: pointer;
  color: var(--accent);
  font-weight: 600;
  font-size: 0.85rem;
}

.detail-list {
  margin: 0.45rem 0 0;
  padding-left: 1.15rem;
  font-size: 0.84rem;
}

.detail-list li {
  margin-bottom: 0.25rem;
}

.empty-state {
  color: var(--muted);
  font-style: italic;
  margin: 0;
}

.recovery-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0.75rem 1rem;
  margin-bottom: 1rem;
}

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 1.25rem;
}

.filter-tab {
  background: var(--surface);
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.4rem 0.85rem;
  font-size: 0.83rem;
  font-weight: 600;
  cursor: pointer;
}

.filter-tab.is-active {
  background: var(--accent);
  color: #0b0f17;
  border-color: var(--accent);
}

.module-list {
  display: grid;
  gap: 0.75rem;
}

.module-row {
  display: grid;
  grid-template-columns: minmax(140px, 220px) 1fr auto;
  align-items: center;
  gap: 0.85rem;
}

.module-bar-track {
  height: 10px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 999px;
  overflow: hidden;
}

.module-bar-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--accent), var(--ok));
  border-radius: 999px;
}

.module-stats {
  font-size: 0.82rem;
  color: var(--muted);
  white-space: nowrap;
}

.diff-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
  margin-top: 0.65rem;
}

.diff-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  overflow: hidden;
}

.diff-card-header {
  padding: 0.35rem 0.65rem;
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border);
  color: var(--muted);
}

.diff-pre {
  margin: 0;
  padding: 0.6rem 0.75rem;
  font-family: var(--mono);
  font-size: 0.78rem;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-del { color: var(--bad); }
.diff-add { color: var(--ok); }

.copy-btn {
  margin-top: 0.45rem;
  background: var(--surface-2);
  color: var(--accent);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 0.28rem 0.6rem;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.copy-btn.is-copied {
  color: var(--ok);
  border-color: var(--ok);
}

.briefing-status {
  font-size: 0.8rem;
  color: var(--muted);
}

.is-hidden {
  display: none;
}

@media (max-width: 640px) {
  .diff-grid, .module-row {
    grid-template-columns: 1fr;
  }
  .container {
    padding: 0.9rem 0.75rem 2rem;
  }
  .header, .section {
    padding: 1rem;
  }
  .kpi-grid {
    grid-template-columns: 1fr;
  }
  .ts-nowrap {
    white-space: normal;
  }
  .path-code {
    white-space: normal;
    overflow-wrap: break-word;
  }
}
`;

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

function boundaryBadgeClass(boundary: ExecutionBoundary): string {
  if (boundary === 'live') return 'badge-ok';
  if (boundary === 'simulated') return 'badge-sim';
  if (boundary === 'mixed') return 'badge-warn';
  return 'badge-neutral';
}

function boundaryBannerClass(boundary: ExecutionBoundary): string {
  if (boundary === 'live') return 'banner-ok';
  if (boundary === 'simulated') return 'banner-sim';
  return 'banner-warn';
}

function gateBadgeClass(gate: OverallQualityGate): string {
  if (gate === 'PASSED') return 'badge-ok';
  if (gate === 'PARTIAL') return 'badge-warn';
  if (gate === 'FAILED') return 'badge-bad';
  return 'badge-neutral';
}

function stopBadgeClass(category: HonestStopCategory): string {
  if (category === 'DEFERRED_TO_HUMAN') return 'badge-bad';
  if (category === 'INCOMPLETE') return 'badge-warn';
  if (category === 'EQUIVALENT_SKIP') return 'badge-sim';
  return 'badge-neutral';
}

function recoveryKindClass(kind: RecoveryTimelineEvent['kind']): string {
  if (kind === 'interruption') return 'badge-bad';
  if (kind === 'detection') return 'badge-warn';
  if (kind === 'reconciliation' || kind === 'resume') return 'badge-ok';
  return 'badge-neutral';
}

function renderBoolBadge(val: boolean | null): string {
  if (val === true) return '<span class="badge badge-ok">Pass</span>';
  if (val === false) return '<span class="badge badge-bad">Fail</span>';
  return '<span class="badge badge-neutral">Not recorded</span>';
}

function renderHeader(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { header } = data;
  const shiftBadge = header.incompleteShift
    ? '<span class="badge badge-warn">Shift Incomplete</span>'
    : '<span class="badge badge-ok">Shift Complete</span>';

  const boundaryLabel = formatBoundaryLabel(header.executionBoundary);
  const gateLabel = formatGateLabel(header.overallQualityGate);
  const headline = buildMorningHeadline(data);

  return `
  <header class="header">
    <div class="header-top">
      <div>
        <h1 class="title">Stryker Nightshift — Morning Report</h1>
        <p class="headline">${escapeHtml(headline, env)}</p>
      </div>
      <div class="header-actions">
        <span class="badge ${boundaryBadgeClass(header.executionBoundary)}">${escapeHtml(boundaryLabel, env)}</span>
        <span class="badge ${gateBadgeClass(header.overallQualityGate)}">Quality Gate: ${escapeHtml(gateLabel, env)}</span>
        ${shiftBadge}
        <button type="button" class="theme-btn" id="play-briefing">Play 20s Morning Briefing</button>
        <button type="button" class="theme-btn" id="theme-toggle" aria-pressed="false">Toggle Light/Dark</button>
        <span id="briefing-status" class="briefing-status" role="status" aria-live="polite"></span>
      </div>
    </div>
    <div class="banner ${boundaryBannerClass(header.executionBoundary)}" role="status">
      <strong>${escapeHtml(boundaryLabel, env)}:</strong>
      ${escapeHtml(header.executionBoundaryDetail, env)}
    </div>
    <div class="meta-grid">
      <div class="meta-item">
        <span class="meta-label">Target Repository</span>
        <span class="meta-value"><code class="path-code">${escapeHtml(header.repoPath, env)}</code></span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Integration Branch</span>
        <span class="meta-value"><code class="path-code">${escapeHtml(header.integrationBranch, env)}</code></span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Shift Window</span>
        <span class="meta-value">
          <span class="ts-nowrap">${escapeHtml(formatTimestamp(header.shiftStartAt), env)}</span>
          &rarr;
          <span class="ts-nowrap">${escapeHtml(formatTimestamp(header.shiftEndAt), env)}</span>
        </span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Duration / Generated</span>
        <span class="meta-value">
          <span class="ts-nowrap">${escapeHtml(formatDuration(header.durationMs), env)}</span>
          &middot;
          <span class="ts-nowrap">${escapeHtml(formatTimestamp(header.generatedAt), env)}</span>
        </span>
      </div>
    </div>
  </header>`;
}

function renderKpis(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { kpis } = data;
  const cost = kpis.cost;
  const baselineText =
    kpis.baselineTotalMutants === null
      ? 'Baseline status counts unavailable'
      : `Total ${kpis.baselineTotalMutants} (valid ${kpis.baselineValidMutants ?? 0}, killed ${kpis.baselineKilledMutants ?? 0}, timeout ${kpis.baselineTimeoutMutants ?? 0}, survived ${kpis.baselineSurvivedMutants ?? 0}, no coverage ${kpis.baselineNoCoverageMutants ?? 0})`;

  const tokenText =
    cost.measuredAttempts > 0
      ? `In ${cost.totalInputTokens} / Out ${cost.totalOutputTokens} / Reasoning ${cost.totalReasoningTokens} (${cost.measuredAttempts} measured, ${cost.unknownAttempts} unknown)`
      : `Not measured (${cost.unknownAttempts} unknown attempts)`;

  const unsupportedProjection = isProjectionUnsupported(data);
  const projectionBasis =
    unsupportedProjection && kpis.mutantsKilledByNightshift > 0 && kpis.projectedMutationScoreAfter.value !== null
      ? 'Verified kills could not be matched to baseline mutant identities; unsupported projection omitted.'
      : kpis.projectedMutationScoreAfter.basis;

  return `
  <section class="kpi-grid" aria-label="Morning summary metrics">
    <article class="card">
      <div class="kpi-label">Shards Verified / Total</div>
      <div class="kpi-value">${kpis.shardsVerified} / ${kpis.shardsTotal}</div>
      <p class="kpi-note">
        Needs review: ${kpis.shardsDeferred} &middot; Incomplete: ${kpis.shardsIncomplete} &middot; Equiv: ${kpis.shardsEquivalentSkipped} &middot; Covered: ${kpis.shardsNoActionable}
      </p>
    </article>
    <article class="card">
      <div class="kpi-label">Mutants Killed by Nightshift</div>
      <div class="kpi-value">${kpis.mutantsKilledByNightshift}</div>
      <p class="kpi-note">${escapeHtml(baselineText, env)}</p>
    </article>
    <article class="card">
      <div class="kpi-label">Measured Score (Before &rarr; After)</div>
      <div class="kpi-value">${escapeHtml(formatScoreMetric(kpis.mutationScoreBefore), env)}</div>
      <p class="kpi-note">
        Measured After: <strong>${escapeHtml(formatScoreMetric(kpis.mutationScoreAfter), env)}</strong><br>
        Measured After (Touched Files): <strong>${escapeHtml(formatScoreMetric(kpis.touchedFilesMeasuredAfter), env)}</strong><br>
        Baseline Killed Fraction: ${escapeHtml(formatScoreMetric(kpis.baselineKilledFraction), env)}
      </p>
    </article>
    <article class="card">
      <div class="kpi-label">Projected Score (After)</div>
      <div class="kpi-value">${escapeHtml(formatProjectedScore(kpis.projectedMutationScoreAfter, unsupportedProjection), env)}</div>
      <p class="kpi-note">${escapeHtml(projectionBasis, env)}</p>
    </article>
    <article class="card">
      <div class="kpi-label">Cost &amp; Completeness</div>
      <div class="kpi-value">${escapeHtml(formatCostUsd(cost), env)}</div>
      <p class="kpi-note">
        Completeness: <strong>${escapeHtml(cost.status, env)}</strong> &middot; ${escapeHtml(tokenText, env)}<br>
        Token savings: ${escapeHtml(kpis.tokenSavings.reason, env)}
      </p>
    </article>
  </section>`;
}

function renderFilterBar(): string {
  return `
  <nav class="filter-bar" aria-label="Report section filters">
    <button type="button" class="filter-tab is-active" data-filter="all" aria-pressed="true">All</button>
    <button type="button" class="filter-tab" data-filter="verified" aria-pressed="false">Verified</button>
    <button type="button" class="filter-tab" data-filter="deferred" aria-pressed="false">Deferred / Honest Stops</button>
    <button type="button" class="filter-tab" data-filter="equivalent" aria-pressed="false">Equivalent Skipped</button>
    <button type="button" class="filter-tab" data-filter="recovery" aria-pressed="false">Crash Recovery</button>
  </nav>`;
}

function renderModuleBreakdown(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  if (data.moduleBreakdown.length === 0) {
    return '';
  }

  const rowsHtml = data.moduleBreakdown
    .map(mod => {
      const pct = mod.scorePercent ?? 0;
      const pctLabel = mod.scorePercent !== null ? `${mod.scorePercent.toFixed(1)}%` : 'N/A';
      return `
      <div class="module-row">
        <div><code class="path-code">${escapeHtml(mod.module, env)}</code></div>
        <div class="module-bar-track" role="progressbar" aria-label="${escapeHtml(mod.module, env)} mutation score" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
          <div class="module-bar-fill" style="width: ${pct}%"></div>
        </div>
        <div class="module-stats">
          <strong>${escapeHtml(pctLabel, env)}</strong> &middot; ${mod.shardsVerified}/${mod.shardsTotal} verified &middot; ${mod.mutantsKilledByNightshift} killed
        </div>
      </div>`;
    })
    .join('');

  return `
  <section class="section" data-section-group="verified" aria-labelledby="modules-heading">
    <h2 class="section-title" id="modules-heading">Module Mutation Scores</h2>
    <div class="module-list">${rowsHtml}</div>
  </section>`;
}

function buildTirionResumeCommand(stop: HonestStopRow, repoPath: string): string {
  const safeRepo = repoPath.replaceAll('"', '\\"');
  const safeShard = stop.shardId.replaceAll('"', '\\"');
  const safeReason = stop.reason.replace(/\s+/g, ' ').slice(0, 140).replaceAll('"', '\\"');
  return `tirion --cd "${safeRepo}" --prompt "Resume deferred shard ${safeShard} (${safeReason}). Write targeted Vitest tests to kill surviving mutants."`;
}

function renderHumanAttention(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { humanStops } = partitionHonestStops(data.honestStops);
  if (humanStops.length === 0) {
    const emptyMsg =
      data.kpis.shardsTotal === 0
        ? 'No shards recorded in this shift.'
        : 'No shards require human attention.';
    return `
  <section class="section" data-section-group="deferred" aria-labelledby="stops-heading">
    <h2 class="section-title" id="stops-heading">Needs Human Attention</h2>
    <p class="empty-state">${emptyMsg}</p>
  </section>`;
  }

  const rowsHtml = humanStops
    .map(stop => {
      const statusLabel = formatStopStatus(stop.category, stop.state);
      const detailsHtml =
        stop.attemptDetails.length === 0
          ? ''
          : `<details>
              <summary>Attempt details (${stop.attemptDetails.length})</summary>
              <ul class="detail-list">
                ${stop.attemptDetails
                  .map(att => {
                    const usageDesc = att.usage
                      ? att.usage.status === 'measured'
                        ? `measured ($${(att.usage.estimatedUsdMicros / 1_000_000).toFixed(4)}, in=${att.usage.inputTokens}, out=${att.usage.outputTokens})`
                        : `unknown (${escapeHtml(att.usage.reason, env)})`
                      : 'unknown';
                    const parts = [
                      `Attempt #${att.attempt}`,
                      att.outcomeStatus ? `outcome=${escapeHtml(att.outcomeStatus, env)}` : '',
                      att.gateCode ? `gate=${escapeHtml(att.gateCode, env)}` : '',
                      att.sessionId ? `session=<code>${escapeHtml(att.sessionId, env)}</code>` : '',
                      `usage=${usageDesc}`,
                      att.stopReason ? `stop=${escapeHtml(att.stopReason, env)}` : '',
                    ].filter(Boolean);
                    return `<li>${parts.join(' &middot; ')}</li>`;
                  })
                  .join('')}
              </ul>
            </details>`;

      const resumeCmd = buildTirionResumeCommand(stop, data.header.repoPath);
      return `
        <tr>
          <td><code class="path-code">${escapeHtml(stop.shardId, env)}</code></td>
          <td><span class="badge ${stopBadgeClass(stop.category)}">${escapeHtml(statusLabel, env)}</span></td>
          <td>${stop.attempts}</td>
          <td>${escapeHtml(stop.reason, env)}${detailsHtml}</td>
          <td>
            <div>${escapeHtml(stop.recommendedAction, env)}</div>
            <button type="button" class="copy-btn" data-copy-cmd="${escapeHtml(resumeCmd, env)}">Copy Tirion Resume Command</button>
          </td>
        </tr>`;
    })
    .join('');

  return `
  <section class="section" data-section-group="deferred" aria-labelledby="stops-heading">
    <h2 class="section-title" id="stops-heading">Needs Human Attention</h2>
    <div class="table-wrap" role="region" aria-label="Needs human attention table" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">Shard</th>
            <th scope="col">Status</th>
            <th scope="col">Attempts</th>
            <th scope="col">Reason &amp; Attempts</th>
            <th scope="col">Recommended Action</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </section>`;
}

function renderMutantVsTestDiff(row: VerifiedCommitRow, env?: NodeJS.ProcessEnv): string {
  const mutantLines =
    row.killedMutants.length === 0
      ? '<span class="diff-add">+ No individual mutant details recorded</span>'
      : row.killedMutants
          .map(m => {
            const header = `# ${escapeHtml(m.id, env)} (${escapeHtml(m.mutatorName, env)} @ L${m.line})`;
            const origLine =
              m.original !== undefined
                ? `<span class="diff-del">- ${escapeHtml(m.original, env)}</span>\n`
                : '';
            const replLine = `<span class="diff-add">+ ${escapeHtml(m.replacement, env)}</span>`;
            return `${header}\n${origLine}${replLine}`;
          })
          .join('\n');

  const testDiffRaw =
    row.testDiff ??
    `+++ b/${row.testPath} (${row.commitSha})\n+ Verified by Vitest: ${row.vitestSummary}\n+ Quality Gate: ${row.qualityGateSummary}`;
  const testDiffHtml = testDiffRaw
    .split(/\r?\n/)
    .map(line => {
      const escaped = escapeHtml(line, env);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${escaped}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${escaped}</span>`;
      return escaped;
    })
    .join('\n');

  return `
    <div class="diff-grid">
      <div class="diff-card">
        <div class="diff-card-header">Mutant Diff</div>
        <pre class="diff-pre">${mutantLines}</pre>
      </div>
      <div class="diff-card">
        <div class="diff-card-header">New Test Diff (${escapeHtml(row.testPath, env)})</div>
        <pre class="diff-pre">${testDiffHtml}</pre>
      </div>
    </div>`;
}

function renderVerifiedCommits(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  if (data.verifiedCommits.length === 0) {
    return `
  <section class="section" data-section-group="verified" aria-labelledby="commits-heading">
    <h2 class="section-title" id="commits-heading">Verified Commits &amp; Mutant Evidence</h2>
    <p class="empty-state">No verified commits recorded.</p>
  </section>`;
  }

  const orderedCommits: VerifiedCommitRow[] = [...data.verifiedCommits].sort((a, b) => {
    const shardCmp = a.shardId.localeCompare(b.shardId, 'en');
    if (shardCmp !== 0) return shardCmp;
    return a.clusterKey.localeCompare(b.clusterKey, 'en');
  });

  const rowsHtml = orderedCommits
    .map(row => {
      const mutantsList =
        row.killedMutants.length === 0
          ? '<li>No individual mutant details recorded.</li>'
          : row.killedMutants
              .map(
                m =>
                  `<li><code>${escapeHtml(m.id, env)}</code> &middot; ${escapeHtml(m.mutatorName, env)} at line ${m.line} &rarr; <code>${escapeHtml(m.replacement, env)}</code></li>`,
              )
              .join('');

      return `
        <tr>
          <td><code class="path-code">${escapeHtml(row.shardId, env)}</code></td>
          <td><code>${escapeHtml(row.clusterKey, env)}</code></td>
          <td><code>${escapeHtml(row.commitSha, env)}</code></td>
          <td><code class="path-code">${escapeHtml(row.testPath, env)}</code></td>
          <td>${row.attempts}</td>
          <td>${renderBoolBadge(row.vitestPassed)}</td>
          <td>${renderBoolBadge(row.qualityGatePassed)}</td>
          <td>
            <strong>${row.killedMutants.length}</strong>
            <details>
              <summary>Verification &amp; mutant details</summary>
              <ul class="detail-list">
                <li><strong>Vitest:</strong> ${escapeHtml(row.vitestSummary, env)}</li>
                <li><strong>Quality Gate:</strong> ${escapeHtml(row.qualityGateSummary, env)}</li>
                ${mutantsList}
              </ul>
              ${renderMutantVsTestDiff(row, env)}
            </details>
          </td>
        </tr>`;
    })
    .join('');

  return `
  <section class="section" data-section-group="verified" aria-labelledby="commits-heading">
    <h2 class="section-title" id="commits-heading">Verified Commits &amp; Mutant Evidence</h2>
    <div class="table-wrap" role="region" aria-label="Verified commits table" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">Shard</th>
            <th scope="col">Cluster</th>
            <th scope="col">Commit</th>
            <th scope="col">Test Path</th>
            <th scope="col">Attempts</th>
            <th scope="col">Vitest</th>
            <th scope="col">Quality Gate</th>
            <th scope="col">Killed Mutants &amp; Evidence</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </section>`;
}

function renderEquivalentMutants(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  if (data.equivalentMutants.length === 0) {
    return '';
  }

  const ordered = [...data.equivalentMutants].sort((a, b) => {
    const shardCmp = a.shardId.localeCompare(b.shardId, 'en');
    if (shardCmp !== 0) return shardCmp;
    return a.line - b.line || a.id.localeCompare(b.id, 'en');
  });

  const rowsHtml = ordered
    .map(eq => {
      const mutHtml = eq.original !== undefined
        ? `<code>${escapeHtml(eq.original, env)}</code> &rarr; <code>${escapeHtml(eq.replacement, env)}</code>`
        : `<code>${escapeHtml(eq.replacement, env)}</code>`;
      return `
        <tr>
          <td><code class="path-code">${escapeHtml(eq.shardId, env)}</code></td>
          <td><code>${escapeHtml(eq.shardState, env)}</code></td>
          <td><code>${escapeHtml(eq.id, env)}</code></td>
          <td>${escapeHtml(eq.mutatorName, env)}</td>
          <td>${eq.line}</td>
          <td>${mutHtml}</td>
          <td>${escapeHtml(eq.reason, env)}</td>
        </tr>`;
    })
    .join('');

  return `
  <section class="section" data-section-group="equivalent" aria-labelledby="equiv-heading">
    <h2 class="section-title" id="equiv-heading">Equivalent Mutants Excluded (Prefilter)</h2>
    <div class="table-wrap" role="region" aria-label="Equivalent mutants excluded by prefilter" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">Shard</th>
            <th scope="col">Shard State</th>
            <th scope="col">Mutant</th>
            <th scope="col">Mutator</th>
            <th scope="col">Line</th>
            <th scope="col">Mutation</th>
            <th scope="col">Equivalent Reason</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </section>`;
}

function renderNoActionable(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { noActionableStops } = partitionHonestStops(data.honestStops);
  if (noActionableStops.length === 0) {
    return '';
  }

  const rowsHtml = noActionableStops
    .map(
      stop => `
        <tr>
          <td><code class="path-code">${escapeHtml(stop.shardId, env)}</code></td>
          <td>${escapeHtml(stop.reason, env)}</td>
        </tr>`,
    )
    .join('');

  return `
  <section class="section" data-section-group="deferred" aria-labelledby="noop-heading">
    <h2 class="section-title" id="noop-heading">Already Covered (No Actionable Mutants)</h2>
    <div class="table-wrap" role="region" aria-label="Already covered shards table" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">Shard</th>
            <th scope="col">Reason</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </section>`;
}

function renderRecovery(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const { recovery } = data;
  const skippedHtml =
    recovery.skippedTerminalShards.length > 0
      ? recovery.skippedTerminalShards.map(s => `<code class="path-code">${escapeHtml(s, env)}</code>`).join(' ')
      : 'none';
  const reusedHtml =
    recovery.reusedGeneratedShards.length > 0
      ? recovery.reusedGeneratedShards.map(s => `<code class="path-code">${escapeHtml(s, env)}</code>`).join(' ')
      : 'none';

  const eventsHtml =
    recovery.events.length === 0
      ? '<p class="empty-state">No crash-recovery events recorded.</p>'
      : `<div class="table-wrap" role="region" aria-label="Crash recovery timeline" tabindex="0">
          <table>
            <thead>
              <tr>
                <th scope="col">Timestamp</th>
                <th scope="col">Kind</th>
                <th scope="col">Event</th>
                <th scope="col">Shard</th>
                <th scope="col">Message</th>
              </tr>
            </thead>
            <tbody>
              ${recovery.events
                .map(
                  ev => `
                <tr>
                  <td><span class="ts-nowrap">${escapeHtml(formatTimestamp(ev.timestamp), env)}</span></td>
                  <td><span class="badge ${recoveryKindClass(ev.kind)}">${escapeHtml(ev.kind, env)}</span></td>
                  <td><code>${escapeHtml(ev.event, env)}</code></td>
                  <td>${ev.shardId ? `<code class="path-code">${escapeHtml(ev.shardId, env)}</code>` : '&mdash;'}</td>
                  <td>${escapeHtml(ev.message, env)}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>`;

  return `
  <section class="section" data-section-group="recovery" aria-labelledby="recovery-heading">
    <h2 class="section-title" id="recovery-heading">Crash-Recovery Proof</h2>
    <div class="recovery-meta">
      <div class="meta-item">
        <span class="meta-label">Interruption</span>
        <span class="meta-value ts-nowrap">${escapeHtml(formatTimestamp(recovery.interruptionTimestamp), env)}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Detection</span>
        <span class="meta-value ts-nowrap">${escapeHtml(formatTimestamp(recovery.detectionTimestamp), env)}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Skipped Terminal Shards (${recovery.skippedTerminalShards.length})</span>
        <span class="meta-value">${skippedHtml}</span>
      </div>
      <div class="meta-item">
        <span class="meta-label">Reused Generated Shards (${recovery.reusedGeneratedShards.length})</span>
        <span class="meta-value">${reusedHtml}</span>
      </div>
    </div>
    ${eventsHtml}
  </section>`;
}

function buildBriefingPayload(data: MorningReportData): string {
  const payload = {
    verifiedShards: data.kpis.shardsVerified,
    mutantsKilled: data.kpis.mutantsKilledByNightshift,
    deferredCount: data.kpis.shardsDeferred,
    recoveryEvents: data.recovery.events.length,
    qualityGate: formatGateLabel(data.header.overallQualityGate),
  };
  return JSON.stringify(payload).replaceAll('<', '\\u003c');
}

const DASHBOARD_SCRIPT = `
(function () {
  var btn = document.getElementById('theme-toggle');
  if (btn) {
    var root = document.documentElement;
    btn.addEventListener('click', function () {
      var current = root.getAttribute('data-theme');
      var prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
      var next = current ? (current === 'light' ? 'dark' : 'light') : (prefersLight ? 'dark' : 'light');
      root.setAttribute('data-theme', next);
      btn.setAttribute('aria-pressed', next === 'light' ? 'true' : 'false');
    });
  }

  var tabs = document.querySelectorAll('.filter-tab');
  var sections = document.querySelectorAll('[data-section-group]');
  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      var filter = tab.getAttribute('data-filter') || 'all';
      tabs.forEach(function (other) {
        var active = other === tab;
        other.classList.toggle('is-active', active);
        other.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      sections.forEach(function (sec) {
        var group = sec.getAttribute('data-section-group');
        var visible = filter === 'all' || group === filter;
        sec.classList.toggle('is-hidden', !visible);
      });
    });
  });

  var briefBtn = document.getElementById('play-briefing');
  var briefStatus = document.getElementById('briefing-status');
  var briefDataEl = document.getElementById('briefing-data');
  if (briefBtn && briefStatus && briefDataEl) {
    briefBtn.addEventListener('click', function () {
      if (!('speechSynthesis' in window) || typeof window.SpeechSynthesisUtterance !== 'function') {
        briefStatus.textContent = 'Speech synthesis unsupported in this browser.';
        return;
      }
      if (window.speechSynthesis.speaking) {
        window.speechSynthesis.cancel();
        briefStatus.textContent = 'Briefing stopped.';
        return;
      }
      var info = JSON.parse(briefDataEl.textContent || '{}');
      var text = 'Good morning. Stryker Nightshift report: ' +
        (info.verifiedShards || 0) + ' shards verified, ' +
        (info.mutantsKilled || 0) + ' mutants killed, ' +
        (info.deferredCount || 0) + ' shards deferred for review, and ' +
        (info.recoveryEvents || 0) + ' crash recovery events recorded. Quality gate: ' +
        (info.qualityGate || 'Unknown') + '.';
      var utterance = new window.SpeechSynthesisUtterance(text);
      utterance.rate = 1.05;
      utterance.onend = function () { briefStatus.textContent = 'Briefing complete.'; };
      briefStatus.textContent = 'Playing 20s briefing...';
      window.speechSynthesis.speak(utterance);
    });
  }

  document.addEventListener('click', function (ev) {
    var target = ev.target;
    if (!target || !target.classList || !target.classList.contains('copy-btn')) return;
    var cmd = target.getAttribute('data-copy-cmd') || '';
    var markCopied = function () {
      target.textContent = 'Copied!';
      target.classList.add('is-copied');
      setTimeout(function () {
        target.textContent = 'Copy Tirion Resume Command';
        target.classList.remove('is-copied');
      }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).then(markCopied, function () {});
    } else {
      var ta = document.createElement('textarea');
      ta.value = cmd;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); markCopied(); } catch (_) {}
      document.body.removeChild(ta);
    }
  });
})();
`;

export function renderMorningReportHtml(
  data: MorningReportData,
  options: RenderHtmlOptions = {},
): string {
  const env = options.env;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <title>Stryker Nightshift — Morning Report</title>
  <style>${CSS}</style>
</head>
<body>
  <main class="container">
    ${renderHeader(data, env)}
    ${renderKpis(data, env)}
    ${renderFilterBar()}
    ${renderModuleBreakdown(data, env)}
    ${renderHumanAttention(data, env)}
    ${renderVerifiedCommits(data, env)}
    ${renderEquivalentMutants(data, env)}
    ${renderNoActionable(data, env)}
    ${renderRecovery(data, env)}
  </main>
  <script id="briefing-data" type="application/json">${buildBriefingPayload(data)}</script>
  <script>${DASHBOARD_SCRIPT}</script>
</body>
</html>
`;
}
