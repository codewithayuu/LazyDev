import type { Logger } from '../state/logger.js';
import { execResolvedFile } from '../utils/executable.js';
import { redactSecrets } from '../workers/tirionWorker.js';
import type { MorningReportData } from './evidence.js';
import { buildMorningHeadline, formatScoreMetric, partitionHonestStops } from './sanitize.js';

export const DEFAULT_PR_SUMMARY_PATH = 'runs/pr-summary.md';

export interface PrSummaryOptions {
  env?: NodeJS.ProcessEnv;
  baseBranch?: string;
}

export function buildPrTitle(data: MorningReportData): string {
  const { kpis } = data;
  if (kpis.mutantsKilledByNightshift > 0) {
    return `chore(tests): kill ${kpis.mutantsKilledByNightshift} surviving mutants across ${kpis.shardsVerified} verified shards`;
  }
  return `chore(tests): Stryker Nightshift report (${kpis.shardsVerified}/${kpis.shardsTotal} shards verified)`;
}

export function renderPrSummaryMarkdown(
  data: MorningReportData,
  options: PrSummaryOptions = {},
): string {
  const env = options.env;
  const title = redactSecrets(buildPrTitle(data), env);
  const headline = redactSecrets(buildMorningHeadline(data), env);
  const { kpis, header } = data;
  const baseBranch = options.baseBranch ?? 'main';

  const lines: string[] = [
    `# ${title}`,
    '',
    `> ${headline}`,
    '',
    '## Summary',
    `- **Target Repository:** \`${redactSecrets(header.repoPath, env)}\``,
    `- **Integration Branch:** \`${redactSecrets(header.integrationBranch, env)}\` -> \`${redactSecrets(baseBranch, env)}\``,
    `- **Verified Shards:** ${kpis.shardsVerified} / ${kpis.shardsTotal}`,
    `- **Mutants Killed by Nightshift:** ${kpis.mutantsKilledByNightshift}`,
    `- **Measured Score (Before):** ${formatScoreMetric(kpis.mutationScoreBefore)}`,
    `- **Measured Score (After):** ${formatScoreMetric(kpis.mutationScoreAfter)}`,
    `- **Measured After (Touched Files):** ${formatScoreMetric(kpis.touchedFilesMeasuredAfter)}`,
    `- **Quality Gate:** ${header.overallQualityGate}`,
    '',
  ];

  if (data.verifiedCommits.length > 0) {
    lines.push('## Verified Commits on `' + redactSecrets(header.integrationBranch, env) + '`');
    lines.push('');
    lines.push('| Shard | Commit | Test Path | Killed | Vitest | Quality Gate |');
    lines.push('| --- | --- | --- | ---: | --- | --- |');
    for (const c of data.verifiedCommits) {
      lines.push(
        `| \`${redactSecrets(c.shardId, env)}\` | \`${redactSecrets(c.commitSha, env)}\` | \`${redactSecrets(c.testPath, env)}\` | ${c.killedMutants.length} | ${redactSecrets(c.vitestSummary, env)} | ${redactSecrets(c.qualityGateSummary, env)} |`,
      );
    }
    lines.push('');
  }

  if (data.moduleBreakdown.length > 0) {
    lines.push('## Module Breakdown');
    lines.push('');
    lines.push('| Module | Verified / Total | Mutants Killed | Score |');
    lines.push('| --- | ---: | ---: | ---: |');
    for (const m of data.moduleBreakdown) {
      const score = m.scorePercent !== null ? `${m.scorePercent.toFixed(1)}%` : 'N/A';
      lines.push(`| \`${redactSecrets(m.module, env)}\` | ${m.shardsVerified}/${m.shardsTotal} | ${m.mutantsKilledByNightshift} | ${score} |`);
    }
    lines.push('');
  }

  const { humanStops } = partitionHonestStops(data.honestStops);
  if (humanStops.length > 0) {
    lines.push('## Deferred / Needs Human Attention');
    lines.push('');
    for (const stop of humanStops) {
      lines.push(`- \`${redactSecrets(stop.shardId, env)}\` (${stop.state}, ${stop.attempts} attempts): ${redactSecrets(stop.reason, env)}`);
    }
    lines.push('');
  }

  lines.push('## Quality-Gate Proof');
  lines.push(`- Overall Quality Gate: **${header.overallQualityGate}**`);
  lines.push(`- Execution Boundary: **${header.executionBoundary}** — ${redactSecrets(header.executionBoundaryDetail, env)}`);
  lines.push('');

  return lines.join('\n');
}

export type ExecGhFn = (
  file: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface OpenDraftPrOptions {
  repoPath: string;
  headBranch: string;
  baseBranch?: string;
  title: string;
  bodyFilePath: string;
  execFn?: ExecGhFn;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
}

export interface OpenDraftPrResult {
  ok: boolean;
  url?: string;
  error?: string;
}

export async function openDraftPr(options: OpenDraftPrOptions): Promise<OpenDraftPrResult> {
  const args = [
    'pr',
    'create',
    '--draft',
    '--head',
    options.headBranch,
    ...(options.baseBranch ? ['--base', options.baseBranch] : []),
    '--title',
    options.title,
    '--body-file',
    options.bodyFilePath,
  ];

  const runner: ExecGhFn =
    options.execFn ??
    ((file, cmdArgs, cmdOpts) => execResolvedFile(file, cmdArgs, { cwd: cmdOpts.cwd, env: cmdOpts.env, timeout: cmdOpts.timeout }));

  try {
    const { stdout } = await runner('gh', args, {
      cwd: options.repoPath,
      env: options.env,
      timeout: 30_000,
    });
    const url = redactSecrets(stdout.trim(), options.env);
    options.logger?.info(`Opened draft PR: ${url}`, { component: 'Report', event: 'draft-pr-opened' });
    return { ok: true, url };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = redactSecrets(rawMsg, options.env);
    options.logger?.warn(`Draft PR creation skipped/failed: ${safeMsg}`, {
      component: 'Report',
      event: 'draft-pr-failed',
    });
    return { ok: false, error: safeMsg };
  }
}

export interface SendWebhookDigestOptions {
  webhookUrl: string;
  data: MorningReportData;
  fetchFn?: typeof fetch;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
}

export interface SendWebhookDigestResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export function buildWebhookDigestText(data: MorningReportData, env?: NodeJS.ProcessEnv): string {
  const headline = redactSecrets(buildMorningHeadline(data), env);
  const { kpis, header } = data;
  return [
    `**Stryker Nightshift** (${header.overallQualityGate})`,
    headline,
    `Branch: \`${redactSecrets(header.integrationBranch, env)}\` | Verified: ${kpis.shardsVerified}/${kpis.shardsTotal} | Mutants Killed: ${kpis.mutantsKilledByNightshift} | Deferred: ${kpis.shardsDeferred}`,
  ].join('\n');
}

export async function sendWebhookDigest(options: SendWebhookDigestOptions): Promise<SendWebhookDigestResult> {
  const fetchImpl = options.fetchFn ?? fetch;
  const message = buildWebhookDigestText(options.data, options.env);
  const payload = JSON.stringify({ content: message, text: message });

  try {
    const response = await fetchImpl(options.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    if (!response.ok) {
      const safeErr = `Webhook returned HTTP ${response.status}`;
      options.logger?.warn(safeErr, { component: 'Report', event: 'webhook-failed' });
      return { ok: false, status: response.status, error: safeErr };
    }
    options.logger?.info(`Sent shift digest webhook (HTTP ${response.status})`, {
      component: 'Report',
      event: 'webhook-sent',
    });
    return { ok: true, status: response.status };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = redactSecrets(rawMsg, options.env);
    options.logger?.warn(`Webhook delivery failed: ${safeMsg}`, {
      component: 'Report',
      event: 'webhook-failed',
    });
    return { ok: false, error: safeMsg };
  }
}
