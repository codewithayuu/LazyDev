import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SkippedItem, SpecQuestion } from '../discovery/contractGuard.js';
import type { CaughtCheatEntry } from '../referee/antiCheatReferee.js';
import { parseStructuredLogText } from '../report/evidence.js';
import { escapeHtml, formatDuration } from '../report/sanitize.js';
import { CheckpointStore, type Checkpoint, type DiskArtifactRef, type ShardCheckpoint } from '../state/checkpoint.js';
import { readJsonIfExists, writeAtomicFile } from '../utils/atomicJson.js';
import type { PersistedVerificationEvidence, ShardVerificationEvidence } from '../verification/verifyCandidate.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export const AUTOPSY_FILENAME = 'night-shift-autopsy.html';
export const MAX_AUTOPSY_TEMPLATE_BYTES = 8192;

export const AUTOPSY_HTML_TEMPLATE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night Shift Autopsy — {{RUN_ID}}</title><style>:root{color-scheme:dark light;--bg:#0d1117;--fg:#e6edf3;--mut:#8b949e;--card:#161b22;--bd:#30363d;--ok:#3fb950;--bad:#f85149;--warn:#d29922;--acc:#58a6ff}body{margin:0;padding:16px;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg);max-width:980px;margin-inline:auto}h1,h2{margin:0 0 8px}h1{font-size:18px}h2{font-size:14px;margin-top:16px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}.kpi{background:var(--card);border:1px solid var(--bd);border-radius:6px;padding:8px 10px}.kpi b{display:block;font-size:16px}.kpi span{font-size:11px;color:var(--mut)}.box{background:var(--card);border:1px solid var(--bd);border-radius:6px;padding:10px 12px;margin-top:8px}.red{border-left:3px solid var(--bad)}details{border-top:1px solid var(--bd);padding:6px 0}details:first-child{border-top:0}summary{cursor:pointer;font-weight:600}ul{margin:6px 0;padding-left:18px}code{font-family:ui-monospace,monospace;font-size:12px}a{color:var(--acc)}.tag{display:inline-block;padding:1px 6px;border-radius:99px;font-size:11px;border:1px solid var(--bd);margin-right:4px}</style></head><body><h1>Night Shift Autopsy <code>{{RUN_ID}}</code></h1><p style="margin:0 0 12px;color:var(--mut)">Generated {{GENERATED_AT}} {{LINKS_HTML}}</p><section class="grid" aria-label="Receipt">{{RECEIPT_HTML}}</section><h2>Two-Shift Timeline</h2><div class="box">{{TIMELINE_SVG}}{{TIMELINE_HTML}}</div><h2>What Went Wrong</h2><div class="box red">{{REDLINE_HTML}}</div><h2>Evidence &amp; Unreachable Proposals</h2><div class="box">{{EVIDENCE_HTML}}</div><script type="application/json" id="night-shift-autopsy-summary">{{MACHINE_JSON}}</script></body></html>`;

export interface AutopsyReceipt {
  durationMs: number | null;
  durationLabel: string;
  devKills: number;
  blindHoldoutPercent: number | null;
  historicalBugsCaught: number;
  cheatsBlocked: number;
  costUsd: number | null;
  sonarQualityGate: 'OK' | 'ERROR' | 'WARN' | 'UNKNOWN';
  sonarAnalysisId?: string;
}

export interface AutopsyTimeline {
  shiftCount: number;
  tombstonesBypassed: Array<{ shardId: string; reason: string; source: 'skipped' | 'checkpoint' }>;
  cheatPins: Array<{ timestamp: string; shardId: string; ruleId: string; reason: string }>;
  sigkillPins: Array<{ timestamp: string; event: string; message: string }>;
}

export interface AutopsyRedline {
  caughtCheats: Array<{ timestamp: string; shardId: string; ruleId: string; reason: string; patchHash: string }>;
  rejectedTirionAttempts: Array<{ shardId: string; clusterKey: string; attempt: number; gateCode?: string; reason: string }>;
  flakes: Array<{ shardId: string; clusterKey: string; detail: string }>;
  unresolvedSpecQuestions: Array<{ id: string; file: string; question: string; recordedAt: string }>;
}

export interface AutopsyAcceptedTest {
  shardId: string;
  testPath: string;
  commitSha: string;
  devMutantsKilled: Array<{ id: string; mutatorName: string; line: number; killedByTests: string[] }>;
  holdoutKilled: number;
  holdoutTotal: number;
  historicalCommits: Array<{ commitSha: string; commitSubject: string; testNames: string[] }>;
}

export interface AutopsyUnreachableProposal {
  shardId: string;
  state: string;
  reason: string;
  blameAgeDays: number | null;
  updatedAt: string;
}

export interface AutopsySummary {
  version: 1;
  runId: string;
  generatedAt: string;
  receipt: AutopsyReceipt;
  timeline: AutopsyTimeline;
  whatWentWrong: AutopsyRedline;
  evidence: {
    acceptedTests: AutopsyAcceptedTest[];
    unreachableProposals: AutopsyUnreachableProposal[];
  };
  links: {
    draftPrUrl?: string;
    sonarUrl?: string;
  };
}

export interface BuildAutopsyOptions {
  runId: string;
  runsRoot?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface WriteAutopsyOptions extends BuildAutopsyOptions {
  autopsyHtmlPath?: string;
}

export interface WriteAutopsyResult {
  htmlPath: string;
  html: string;
  summary: AutopsySummary;
  ref: DiskArtifactRef;
}

export function sanitizeSafeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function readVerifiedJson<T>(
  filePath: string,
  expectedRef?: DiskArtifactRef,
): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8');
    if (expectedRef && sha256Hex(raw) !== expectedRef.sha256) {
      return undefined;
    }
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

function computeDurationMs(checkpoint: Checkpoint | null, logText: string): number | null {
  if (checkpoint) {
    const start = Date.parse(checkpoint.createdAt);
    const end = Date.parse(checkpoint.updatedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      return end - start;
    }
  }
  const lines = logText.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;
  const first = Date.parse(lines[0]!.slice(0, 24));
  const last = Date.parse(lines[lines.length - 1]!.slice(0, 24));
  if (Number.isFinite(first) && Number.isFinite(last) && last >= first) {
    return last - first;
  }
  return null;
}

function computeCostUsd(checkpoint: Checkpoint | null): number | null {
  if (!checkpoint) return null;
  let totalMicros = 0;
  let sawCost = false;
  for (const shard of Object.values(checkpoint.shards)) {
    const state = shard.surgeonState as { totalCostUsdMicros?: number } | undefined;
    if (typeof state?.totalCostUsdMicros === 'number' && Number.isFinite(state.totalCostUsdMicros)) {
      totalMicros += state.totalCostUsdMicros;
      sawCost = true;
    }
  }
  return sawCost ? totalMicros / 1_000_000 : null;
}

function flattenVerificationEvidence(
  persisted: PersistedVerificationEvidence | undefined,
): ShardVerificationEvidence[] {
  if (!persisted?.shards) return [];
  const list: ShardVerificationEvidence[] = [];
  for (const clusters of Object.values(persisted.shards)) {
    for (const item of Object.values(clusters)) {
      list.push(item);
    }
  }
  return list;
}

function aggregateSonarGate(
  evidences: readonly ShardVerificationEvidence[],
): { gate: 'OK' | 'ERROR' | 'WARN' | 'UNKNOWN'; analysisId?: string } {
  if (evidences.length === 0) return { gate: 'UNKNOWN' };
  let gate: 'OK' | 'ERROR' | 'WARN' = 'OK';
  let analysisId: string | undefined;
  for (const ev of evidences) {
    if (ev.sonar.analysisId) analysisId = ev.sonar.analysisId;
    if (ev.sonar.qualityGateStatus === 'ERROR') gate = 'ERROR';
    else if (ev.sonar.qualityGateStatus === 'WARN' && gate === 'OK') gate = 'WARN';
  }
  return { gate, ...(analysisId ? { analysisId } : {}) };
}

function computeBlindHoldoutPercent(evidences: readonly ShardVerificationEvidence[]): number | null {
  let total = 0;
  let killed = 0;
  for (const ev of evidences) {
    total += ev.blindHoldoutTotal;
    killed += ev.blindHoldoutKilled;
  }
  if (total <= 0) return null;
  return Number(((killed / total) * 100).toFixed(2));
}

function extractRejectedAttempts(
  shards: Record<string, ShardCheckpoint>,
  env?: NodeJS.ProcessEnv,
): AutopsyRedline['rejectedTirionAttempts'] {
  const out: AutopsyRedline['rejectedTirionAttempts'] = [];
  for (const shard of Object.values(shards)) {
    const state = shard.surgeonState as {
      clusters?: Record<string, {
        attemptRecords?: Array<{ attempt: number; gateCode?: string; stopReason?: string }>;
      }>;
    } | undefined;
    const clusters = state?.clusters ?? {};
    for (const [clusterKey, entry] of Object.entries(clusters)) {
      for (const rec of entry.attemptRecords ?? []) {
        if (rec.gateCode || rec.stopReason) {
          out.push({
            shardId: shard.id,
            clusterKey,
            attempt: rec.attempt,
            ...(rec.gateCode ? { gateCode: rec.gateCode } : {}),
            reason: redactSecrets(rec.stopReason ?? rec.gateCode ?? 'Rejected', env),
          });
        }
      }
    }
  }
  return out;
}

function extractFlakes(
  evidences: readonly ShardVerificationEvidence[],
  rejected: AutopsyRedline['rejectedTirionAttempts'],
): AutopsyRedline['flakes'] {
  const flakes: AutopsyRedline['flakes'] = [];
  for (const item of rejected) {
    if (item.gateCode === 'FLAKE_DETECTED') {
      flakes.push({ shardId: item.shardId, clusterKey: item.clusterKey, detail: item.reason });
    }
  }
  for (const ev of evidences) {
    const failedRun = ev.flakeRuns.find((r) => !r.passed);
    if (failedRun) {
      flakes.push({
        shardId: ev.shardId,
        clusterKey: ev.clusterKey,
        detail: `Flake run ${failedRun.run} failed (seed=${failedRun.seed})`,
      });
    }
  }
  return flakes;
}

function computeBlameAgeDays(updatedAt: string, nowMs: number): number | null {
  const parsed = Date.parse(updatedAt);
  if (!Number.isFinite(parsed) || nowMs < parsed) return null;
  return Math.floor((nowMs - parsed) / 86_400_000);
}

function collectUnreachableProposals(
  shards: Record<string, ShardCheckpoint>,
  skippedItems: readonly SkippedItem[],
  nowMs: number,
  env?: NodeJS.ProcessEnv,
): AutopsyUnreachableProposal[] {
  const list: AutopsyUnreachableProposal[] = [];
  const seen = new Set<string>();
  for (const shard of Object.values(shards)) {
    if (shard.state === 'DEFERRED_TO_HUMAN' || shard.state === 'NO_ACTIONABLE' || shard.state === 'EQUIVALENT_SKIP') {
      seen.add(shard.id);
      list.push({
        shardId: shard.id,
        state: shard.state,
        reason: redactSecrets(shard.lastError ?? shard.state, env),
        blameAgeDays: computeBlameAgeDays(shard.updatedAt, nowMs),
        updatedAt: shard.updatedAt,
      });
    }
  }
  for (const item of skippedItems) {
    if (!seen.has(item.file)) {
      list.push({
        shardId: item.file,
        state: item.reasonCode,
        reason: redactSecrets(item.reason, env),
        blameAgeDays: 0,
        updatedAt: new Date(nowMs).toISOString(),
      });
    }
  }
  return list;
}

export async function buildAutopsySummary(options: BuildAutopsyOptions): Promise<AutopsySummary> {
  const runsRoot = resolve(options.runsRoot ?? 'runs');
  const runDir = join(runsRoot, options.runId);
  const env = options.env;
  const nowDate = (options.now ?? (() => new Date()))();

  const checkpoint = await new CheckpointStore(join(runDir, 'nightshift-state.json')).load();
  const logText = await readTextIfExists(join(runDir, 'night-shift.log'));
  const verification = await readVerifiedJson<PersistedVerificationEvidence>(
    join(runDir, 'verification-evidence.json'),
    checkpoint?.verificationRef,
  );
  const cheats = await readJsonIfExists<CaughtCheatEntry[]>(join(runDir, 'caught_cheats.json')) ?? [];
  const specData = await readJsonIfExists<{ specQuestions?: SpecQuestion[] }>(join(runDir, 'spec_questions.json'));
  const skippedData = await readJsonIfExists<{ skipped?: SkippedItem[] }>(join(runDir, 'skipped.json'));
  const draftPrData = await readVerifiedJson<{ htmlUrl?: string }>(
    join(runDir, 'draft-pr.json'),
    checkpoint?.draftPrRef,
  );

  const evidences = flattenVerificationEvidence(verification);
  const shards = checkpoint?.shards ?? {};
  const devKills = evidences.reduce((sum, ev) => sum + ev.testToMutant.length, 0);
  const historicalBugsCaught = evidences.reduce((sum, ev) => sum + ev.historicalBugsCaught, 0);
  const sonar = aggregateSonarGate(evidences);
  const durationMs = computeDurationMs(checkpoint, logText);

  const logEntries = parseStructuredLogText(logText, env);
  const sigkillPins = logEntries
    .filter((ev) => /SIGKILL|interrupted|resum|recover|reconcil/i.test(`${ev.event ?? ''} ${ev.message}`))
    .map((ev) => ({
      timestamp: ev.timestamp,
      event: ev.event ?? ev.level,
      message: redactSecrets(ev.message, env),
    }));

  const skippedItems = Array.isArray(skippedData?.skipped) ? skippedData.skipped : [];
  const tombstonesBypassed = [
    ...skippedItems.map((s) => ({
      shardId: s.file,
      reason: redactSecrets(s.reason, env),
      source: 'skipped' as const,
    })),
    ...Object.values(shards)
      .filter((s) => s.state === 'EQUIVALENT_SKIP' || s.state === 'NO_ACTIONABLE')
      .map((s) => ({
        shardId: s.id,
        reason: redactSecrets(s.lastError ?? s.state, env),
        source: 'checkpoint' as const,
      })),
  ];

  const rejectedAttempts = extractRejectedAttempts(shards, env);
  const flakes = extractFlakes(evidences, rejectedAttempts);
  const specQuestions = Array.isArray(specData?.specQuestions)
    ? (specData.specQuestions as Array<SpecQuestion & { resolved?: boolean; recordedAt?: string }>)
    : [];
  const unresolvedSpecQuestions = specQuestions
    .filter((q) => !q.resolved)
    .map((q) => ({
      id: q.id,
      file: q.file,
      question: redactSecrets(q.question, env),
      recordedAt: q.recordedAt ?? nowDate.toISOString(),
    }));

  const acceptedTests: AutopsyAcceptedTest[] = evidences.map((ev) => ({
    shardId: ev.shardId,
    testPath: ev.expectedTestPath,
    commitSha: ev.candidateCommitSha,
    devMutantsKilled: ev.testToMutant.map((m) => ({
      id: m.mutantId,
      mutatorName: m.mutatorName,
      line: m.line,
      killedByTests: m.killedByTests,
    })),
    holdoutKilled: ev.blindHoldoutKilled,
    holdoutTotal: ev.blindHoldoutTotal,
    historicalCommits: ev.testToCommit,
  }));

  const draftPrUrl = sanitizeSafeUrl(draftPrData?.htmlUrl);
  const sonarUrl = sonar.analysisId
    ? sanitizeSafeUrl(`https://sonarcloud.io/project/overview?id=${encodeURIComponent(evidences[0]?.sonar.projectKey ?? '')}`)
    : undefined;

  return {
    version: 1,
    runId: options.runId,
    generatedAt: nowDate.toISOString(),
    receipt: {
      durationMs,
      durationLabel: formatDuration(durationMs),
      devKills,
      blindHoldoutPercent: computeBlindHoldoutPercent(evidences),
      historicalBugsCaught,
      cheatsBlocked: cheats.length,
      costUsd: computeCostUsd(checkpoint),
      sonarQualityGate: sonar.gate,
      ...(sonar.analysisId ? { sonarAnalysisId: sonar.analysisId } : {}),
    },
    timeline: {
      shiftCount: sigkillPins.length > 0 ? 2 : 1,
      tombstonesBypassed,
      cheatPins: cheats.map((c) => ({
        timestamp: c.timestamp,
        shardId: c.shardId,
        ruleId: c.ruleId,
        reason: redactSecrets(c.reason, env),
      })),
      sigkillPins,
    },
    whatWentWrong: {
      caughtCheats: cheats.map((c) => ({
        timestamp: c.timestamp,
        shardId: c.shardId,
        ruleId: c.ruleId,
        reason: redactSecrets(c.reason, env),
        patchHash: c.patchHash,
      })),
      rejectedTirionAttempts: rejectedAttempts,
      flakes,
      unresolvedSpecQuestions,
    },
    evidence: {
      acceptedTests,
      unreachableProposals: collectUnreachableProposals(shards, skippedItems, nowDate.getTime(), env),
    },
    links: {
      ...(draftPrUrl ? { draftPrUrl } : {}),
      ...(sonarUrl ? { sonarUrl } : {}),
    },
  };
}

function renderReceiptHtml(receipt: AutopsyReceipt, env?: NodeJS.ProcessEnv): string {
  const holdout = receipt.blindHoldoutPercent === null ? 'N/A' : `${receipt.blindHoldoutPercent.toFixed(1)}%`;
  const cells: Array<[string, string]> = [
    ['Duration', receipt.durationLabel],
    ['Dev Kills', String(receipt.devKills)],
    ['Blind Holdout', holdout],
    ['Historical Bugs', String(receipt.historicalBugsCaught)],
    ['Cheats Blocked', String(receipt.cheatsBlocked)],
    ['Cost', receipt.costUsd === null ? 'N/A' : `$${receipt.costUsd.toFixed(4)}`],
    ['Sonar QG', receipt.sonarQualityGate],
  ];
  return cells
    .map(([label, val]) => `<div class="kpi"><span>${escapeHtml(label, env)}</span><b>${escapeHtml(val, env)}</b></div>`)
    .join('');
}

function renderTimelineSvg(timeline: AutopsyTimeline, env?: NodeJS.ProcessEnv): string {
  const pins: string[] = [];
  timeline.cheatPins.slice(0, 6).forEach((pin, idx) => {
    const x = 70 + idx * 80;
    pins.push(`<circle cx="${x}" cy="34" r="5" fill="#f85149"><title>Cheat: ${escapeHtml(pin.shardId, env)}</title></circle>`);
  });
  timeline.sigkillPins.slice(0, 6).forEach((pin, idx) => {
    const x = 110 + idx * 80;
    pins.push(`<polygon points="${x},56 ${x - 5},66 ${x + 5},66" fill="#d29922"><title>SIGKILL: ${escapeHtml(pin.event, env)}</title></polygon>`);
  });
  return `<svg viewBox="0 0 600 84" width="100%" height="84" role="img" aria-label="Two-shift timeline"><line x1="24" y1="34" x2="576" y2="34" stroke="#30363d" stroke-width="2"/><line x1="24" y1="62" x2="576" y2="62" stroke="#30363d" stroke-width="2"/><text x="24" y="20" fill="#8b949e" font-size="11">Shift 1 / Cheats (${timeline.cheatPins.length})</text><text x="24" y="52" fill="#8b949e" font-size="11">Shift 2 / SIGKILL Pins (${timeline.sigkillPins.length}) · Tombstones (${timeline.tombstonesBypassed.length})</text>${pins.join('')}</svg>`;
}

function renderTimelineListHtml(timeline: AutopsyTimeline, env?: NodeJS.ProcessEnv): string {
  const items: string[] = [];
  for (const t of timeline.tombstonesBypassed) {
    items.push(`<li><span class="tag">TOMBSTONE</span><code>${escapeHtml(t.shardId, env)}</code>: ${escapeHtml(t.reason, env)}</li>`);
  }
  for (const c of timeline.cheatPins) {
    items.push(`<li><span class="tag" style="color:var(--bad)">CHEAT</span><code>${escapeHtml(c.shardId, env)}</code> (${escapeHtml(c.ruleId, env)}): ${escapeHtml(c.reason, env)}</li>`);
  }
  for (const s of timeline.sigkillPins) {
    items.push(`<li><span class="tag" style="color:var(--warn)">SIGKILL</span>${escapeHtml(s.timestamp, env)} — ${escapeHtml(s.message, env)}</li>`);
  }
  return items.length > 0 ? `<ul>${items.join('')}</ul>` : '<p>No tombstones, cheat pins, or SIGKILL events recorded.</p>';
}

function renderRedlineHtml(redline: AutopsyRedline, env?: NodeJS.ProcessEnv): string {
  const items: string[] = [];
  for (const c of redline.caughtCheats) {
    items.push(`<li><b>Cheat</b> <code>${escapeHtml(c.shardId, env)}</code> (${escapeHtml(c.ruleId, env)}): ${escapeHtml(c.reason, env)}</li>`);
  }
  for (const r of redline.rejectedTirionAttempts) {
    items.push(`<li><b>Rejected Attempt</b> <code>${escapeHtml(r.shardId, env)}</code> #${r.attempt}: ${escapeHtml(r.reason, env)}</li>`);
  }
  for (const f of redline.flakes) {
    items.push(`<li><b>Flake</b> <code>${escapeHtml(f.shardId, env)}</code>: ${escapeHtml(f.detail, env)}</li>`);
  }
  for (const q of redline.unresolvedSpecQuestions) {
    items.push(`<li><b>Spec Question</b> <code>${escapeHtml(q.file, env)}</code> [${escapeHtml(q.id, env)}]: ${escapeHtml(q.question, env)}</li>`);
  }
  return items.length > 0 ? `<ul>${items.join('')}</ul>` : '<p>Zero cheats, rejected attempts, flakes, or unresolved spec questions.</p>';
}

function renderEvidenceHtml(summary: AutopsySummary, env?: NodeJS.ProcessEnv): string {
  const blocks: string[] = [];
  for (const test of summary.evidence.acceptedTests) {
    const mutants = test.devMutantsKilled
      .map((m) => `<li><code>${escapeHtml(m.id, env)}</code> ${escapeHtml(m.mutatorName, env)} L${m.line} (${escapeHtml(m.killedByTests.join(', '), env)})</li>`)
      .join('');
    const commits = test.historicalCommits
      .map((c) => `<li><code>${escapeHtml(c.commitSha.slice(0, 8), env)}</code> ${escapeHtml(c.commitSubject, env)}</li>`)
      .join('');
    blocks.push(
      `<details><summary><code>${escapeHtml(test.shardId, env)}</code> → <code>${escapeHtml(test.testPath, env)}</code> (commit <code>${escapeHtml(test.commitSha.slice(0, 8), env)}</code>, holdout ${test.holdoutKilled}/${test.holdoutTotal})</summary><ul>${mutants}${commits}</ul></details>`,
    );
  }
  for (const prop of summary.evidence.unreachableProposals) {
    const age = prop.blameAgeDays === null ? 'unknown age' : `${prop.blameAgeDays}d blame age`;
    blocks.push(
      `<details><summary><span class="tag">${escapeHtml(prop.state, env)}</span><code>${escapeHtml(prop.shardId, env)}</code> (${escapeHtml(age, env)})</summary><p>${escapeHtml(prop.reason, env)}</p></details>`,
    );
  }
  return blocks.length > 0 ? blocks.join('') : '<p>No verified tests or unreachable proposals recorded.</p>';
}

function escapeEmbeddedJson(payload: unknown): string {
  return JSON.stringify(payload)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
}

export function renderAutopsyHtml(summary: AutopsySummary, env?: NodeJS.ProcessEnv): string {
  const links: string[] = [];
  if (summary.links.draftPrUrl) {
    links.push(`<a href="${escapeHtml(summary.links.draftPrUrl, env)}" rel="noopener noreferrer">Draft PR</a>`);
  }
  if (summary.links.sonarUrl) {
    links.push(`<a href="${escapeHtml(summary.links.sonarUrl, env)}" rel="noopener noreferrer">SonarQube</a>`);
  }
  return AUTOPSY_HTML_TEMPLATE
    .replaceAll('{{RUN_ID}}', escapeHtml(summary.runId, env))
    .replaceAll('{{GENERATED_AT}}', escapeHtml(summary.generatedAt, env))
    .replaceAll('{{LINKS_HTML}}', links.length > 0 ? `· ${links.join(' · ')}` : '')
    .replace('{{RECEIPT_HTML}}', renderReceiptHtml(summary.receipt, env))
    .replace('{{TIMELINE_SVG}}', renderTimelineSvg(summary.timeline, env))
    .replace('{{TIMELINE_HTML}}', renderTimelineListHtml(summary.timeline, env))
    .replace('{{REDLINE_HTML}}', renderRedlineHtml(summary.whatWentWrong, env))
    .replace('{{EVIDENCE_HTML}}', renderEvidenceHtml(summary, env))
    .replace('{{MACHINE_JSON}}', escapeEmbeddedJson(summary));
}

export async function writeAutopsyHtml(options: WriteAutopsyOptions): Promise<WriteAutopsyResult> {
  const runsRoot = resolve(options.runsRoot ?? 'runs');
  const htmlPath = options.autopsyHtmlPath ?? join(runsRoot, options.runId, AUTOPSY_FILENAME);
  const summary = await buildAutopsySummary(options);
  const html = renderAutopsyHtml(summary, options.env);
  await writeAtomicFile(htmlPath, html);
  const ref: DiskArtifactRef = {
    path: resolve(htmlPath),
    sha256: sha256Hex(html),
    bytes: Buffer.byteLength(html, 'utf8'),
  };
  return { htmlPath: resolve(htmlPath), html, summary, ref };
}
