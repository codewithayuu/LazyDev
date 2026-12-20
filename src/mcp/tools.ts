import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { buildAutopsySummary } from '../delivery/autopsy.js';
import type { SkippedItem, SpecQuestion } from '../discovery/contractGuard.js';
import { buildShardHandoff, formatHandoffBrief } from '../handoff.js';
import { buildMorningReportData } from '../report/evidence.js';
import { renderMorningReportMarkdown } from '../report/markdownRenderer.js';
import { RiskMemoryClient } from '../risk/memory.js';
import { CheckpointStore, type ShardState } from '../state/checkpoint.js';
import { readJsonIfExists, writeAtomicJson } from '../utils/atomicJson.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export interface McpServerOptions {
  statePath?: string;
  reportPath?: string;
  runsRoot?: string;
  memoryPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface McpTextResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const MCP_TOOLS = [
  {
    name: 'get_morning_report',
    description: 'Return the latest Stryker Nightshift morning report (Markdown or checkpoint summary).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_deferred_shard',
    description: 'Return persisted state, attempts, and failure details for a deferred shard.',
    inputSchema: {
      type: 'object',
      properties: { shardId: { type: 'string', description: 'Shard ID (e.g. src/array/alphabetical.ts)' } },
      required: ['shardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'prepare_handoff',
    description: 'Return a structured Tirion handoff brief and ready-to-run command for a shard.',
    inputSchema: {
      type: 'object',
      properties: { shardId: { type: 'string', description: 'Shard ID (e.g. src/array/alphabetical.ts)' } },
      required: ['shardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_autopsy',
    description: 'Return structured M6 autopsy summary, caught cheats, and holdout scores for a run.',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', description: 'Run identifier under runs/' } },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'resolve_spec_question',
    description: 'Resolve an unresolved spec question in Omega Memory and run manifest, clearing resolved tombstones.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run identifier under runs/' },
        questionId: { type: 'string', description: 'Spec question ID' },
        decision: { type: 'string', description: 'Human decision resolving the spec question' },
      },
      required: ['runId', 'questionId', 'decision'],
      additionalProperties: false,
    },
  },
  {
    name: 'resume_shift',
    description: 'Return exact safe CLI resume command and prewarmed checkpoint context without blind holdout leakage.',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', description: 'Run identifier under runs/' } },
      required: ['runId'],
      additionalProperties: false,
    },
  },
] as const;

export function textResult(text: string, isError = false): McpTextResult {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function resolveConfinedRunDir(runsRootInput: string | undefined, rawRunId: unknown): {
  runsRoot: string;
  runId: string;
  runDir: string;
} {
  const runId = typeof rawRunId === 'string' ? rawRunId.trim() : '';
  if (!runId || !SAFE_RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
    throw new Error(`Invalid or unsafe runId: "${runId}"`);
  }
  const runsRoot = resolve(runsRootInput ?? 'runs');
  const runDir = resolve(join(runsRoot, runId));
  if (!runDir.startsWith(`${runsRoot}${sep}`)) {
    throw new Error(`Path confinement violation for runId: "${runId}"`);
  }
  return { runsRoot, runId, runDir };
}

function requireNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = typeof args[key] === 'string' ? args[key].trim() : '';
  if (!val) throw new Error(`Missing required argument: ${key}`);
  return val;
}

function shellSafeArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function handleGetMorningReport(options: McpServerOptions): Promise<McpTextResult> {
  const reportPath = options.reportPath ?? 'runs/morning-report.md';
  try {
    const content = await readFile(reportPath, 'utf8');
    return textResult(redactSecrets(content, options.env));
  } catch {
    const checkpoint = await new CheckpointStore(options.statePath).load();
    if (!checkpoint) {
      return textResult(`No morning report at ${reportPath} and no checkpoint at ${options.statePath ?? '.omega/nightshift-state.json'}.`, true);
    }
    const data = buildMorningReportData({ checkpoint, env: options.env });
    return textResult(renderMorningReportMarkdown(data, { env: options.env }));
  }
}

async function handleGetDeferredShard(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpTextResult> {
  const shardId = typeof args.shardId === 'string' ? args.shardId.trim() : '';
  if (!shardId) return textResult('Missing required argument: shardId', true);
  const checkpoint = await new CheckpointStore(options.statePath).load();
  if (!checkpoint) return textResult(`No checkpoint found at ${options.statePath ?? '.omega/nightshift-state.json'}.`, true);
  const shard = checkpoint.shards[shardId];
  if (!shard) return textResult(`Shard "${shardId}" not found in checkpoint.`, true);

  const payload = {
    shardId: shard.id,
    state: shard.state,
    attempts: shard.attempts,
    lastError: shard.lastError ? redactSecrets(shard.lastError, options.env) : undefined,
    statusCounts: shard.statusCounts,
    triageHandoff: shard.triageHandoff,
    surgeonState: shard.surgeonState,
  };
  return textResult(JSON.stringify(payload, null, 2));
}

async function handlePrepareHandoff(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpTextResult> {
  const shardId = typeof args.shardId === 'string' ? args.shardId.trim() : '';
  if (!shardId) return textResult('Missing required argument: shardId', true);
  try {
    const brief = await buildShardHandoff({
      shardId,
      statePath: options.statePath,
      reportPath: options.reportPath,
      env: options.env,
    });
    return textResult(JSON.stringify({ brief, formatted: formatHandoffBrief(brief) }, null, 2));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return textResult(redactSecrets(msg, options.env), true);
  }
}

async function handleGetAutopsy(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpTextResult> {
  const { runsRoot, runId } = resolveConfinedRunDir(options.runsRoot, args.runId);
  const summary = await buildAutopsySummary({ runId, runsRoot, env: options.env });
  const payload = {
    summary,
    cheats: summary.whatWentWrong.caughtCheats,
    holdoutScores: {
      blindHoldoutPercent: summary.receipt.blindHoldoutPercent,
      shards: summary.evidence.acceptedTests.map((t) => ({
        shardId: t.shardId,
        holdoutKilled: t.holdoutKilled,
        holdoutTotal: t.holdoutTotal,
      })),
    },
  };
  return textResult(JSON.stringify(payload, null, 2));
}

interface SpecQuestionsManifest {
  version?: number;
  seed?: number;
  numRuns?: number;
  specQuestions?: Array<SpecQuestion & { decision?: string; resolvedAt?: string }>;
}

async function handleResolveSpecQuestion(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpTextResult> {
  const { runsRoot, runId, runDir } = resolveConfinedRunDir(options.runsRoot, args.runId);
  const questionId = requireNonEmptyString(args, 'questionId');
  const decision = requireNonEmptyString(args, 'decision');

  const manifestPath = join(runDir, 'spec_questions.json');
  const manifest = await readJsonIfExists<SpecQuestionsManifest>(manifestPath);
  const questions = Array.isArray(manifest?.specQuestions) ? manifest.specQuestions : [];
  const target = questions.find((q) => q.id === questionId);
  if (!target) {
    return textResult(`Spec question "${questionId}" not found in ${manifestPath}.`, true);
  }

  const resolvedAt = new Date().toISOString();
  const updatedQuestions = questions.map((q) => (
    q.id === questionId ? { ...q, resolved: true, decision, resolvedAt } : q
  ));
  await writeAtomicJson(manifestPath, {
    ...(manifest ?? { version: 1 }),
    specQuestions: updatedQuestions,
  });

  const checkpoint = await new CheckpointStore(join(runDir, 'nightshift-state.json')).load();
  const memoryClient = new RiskMemoryClient({
    memoryPath: options.memoryPath ?? join(runsRoot, '.omega-memory.json'),
    workspaceId: checkpoint?.repoPath ?? runDir,
  });
  const memoryRes = await memoryClient.resolveSpecQuestion({
    questionId,
    file: target.file,
    decision,
    question: target.question,
  });

  const skippedPath = join(runDir, 'skipped.json');
  const skippedDoc = await readJsonIfExists<{ version?: number; skipped?: SkippedItem[] }>(skippedPath);
  let tombstonesCleared = memoryRes.purgedTombstones;
  if (Array.isArray(skippedDoc?.skipped)) {
    const remaining = skippedDoc.skipped.filter((item) => {
      const isSpecTombstone = item.file === target.file && /spec/i.test(`${item.reasonCode} ${item.reason}`);
      if (isSpecTombstone) tombstonesCleared += 1;
      return !isSpecTombstone;
    });
    if (remaining.length !== skippedDoc.skipped.length) {
      await writeAtomicJson(skippedPath, { ...(skippedDoc ?? { version: 1 }), skipped: remaining });
    }
  }

  return textResult(JSON.stringify({
    ok: true,
    runId,
    questionId,
    file: target.file,
    decision: redactSecrets(decision, options.env),
    resolvedAt,
    memoryUpdated: memoryRes.updatedRecords,
    tombstonesCleared,
  }, null, 2));
}

async function handleResumeShift(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpTextResult> {
  const { runId, runDir } = resolveConfinedRunDir(options.runsRoot, args.runId);
  const checkpoint = await new CheckpointStore(join(runDir, 'nightshift-state.json')).load();
  if (!checkpoint) {
    return textResult(`No checkpoint found for run "${runId}".`, true);
  }

  const repoPath = checkpoint.repoPath ?? '.';
  const command = `npm run lazydev -- start --repo ${shellSafeArg(repoPath)} --resume ${shellSafeArg(runId)}`;
  const counts: Partial<Record<ShardState, number>> = {};
  const resumableShards: Array<{ id: string; state: ShardState; attempts: number; lastError?: string }> = [];

  for (const shard of Object.values(checkpoint.shards)) {
    counts[shard.state] = (counts[shard.state] ?? 0) + 1;
    if (shard.state === 'PENDING' || shard.state === 'SCANNED' || shard.state === 'TRIAGED' || shard.state === 'PATCHING') {
      resumableShards.push({
        id: shard.id,
        state: shard.state,
        attempts: shard.attempts,
        ...(shard.lastError ? { lastError: redactSecrets(shard.lastError, options.env) } : {}),
      });
    }
  }

  const payload = {
    ok: true,
    runId,
    command,
    context: {
      repoPath,
      updatedAt: checkpoint.updatedAt,
      shardCounts: counts,
      resumableShards,
      hasAutopsy: Boolean(checkpoint.autopsyRef),
      hasDraftPr: Boolean(checkpoint.draftPrRef),
    },
  };
  return textResult(JSON.stringify(payload, null, 2));
}

export async function dispatchMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<McpTextResult | null> {
  try {
    switch (name) {
      case 'get_morning_report':
        return await handleGetMorningReport(options);
      case 'get_deferred_shard':
        return await handleGetDeferredShard(args, options);
      case 'prepare_handoff':
        return await handlePrepareHandoff(args, options);
      case 'get_autopsy':
        return await handleGetAutopsy(args, options);
      case 'resolve_spec_question':
        return await handleResolveSpecQuestion(args, options);
      case 'resume_shift':
        return await handleResumeShift(args, options);
      default:
        return null;
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return textResult(redactSecrets(msg, options.env), true);
  }
}
