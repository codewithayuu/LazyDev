import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PersistedSurgeonState } from './crew/surgeon.js';
import { CheckpointStore, type ShardCheckpoint } from './state/checkpoint.js';
import type { MutantCluster } from './stryker/types.js';
import { redactSecrets } from './workers/tirionWorker.js';

export interface SurvivingMutantSummary {
  id: string;
  mutatorName: string;
  line: number;
  replacement: string;
}

export interface ShardHandoffBrief {
  shardId: string;
  state: ShardCheckpoint['state'];
  repoPath: string;
  sourcePath: string;
  testPath: string;
  attempts: number;
  lastFailureReason: string;
  survivingMutants: SurvivingMutantSummary[];
  tirionCommand: string;
  reportExcerpt?: string;
}

export interface BuildShardHandoffOptions {
  shardId: string;
  statePath?: string;
  reportPath?: string;
  checkpoint?: Awaited<ReturnType<CheckpointStore['load']>>;
  reportText?: string;
  env?: NodeJS.ProcessEnv;
}

function inferTestPath(shard: ShardCheckpoint): string {
  const triage = shard.triageHandoff as { testPath?: string } | undefined;
  if (triage?.testPath) return triage.testPath;
  const surgeon = (shard.surgeonState ?? {}) as PersistedSurgeonState;
  for (const cluster of Object.values(surgeon.clusters ?? {})) {
    if (cluster.testPath) return cluster.testPath;
  }
  return shard.id.replace(/^src\//, 'tests/').replace(/\.ts$/, '.test.ts');
}

function extractLastFailureReason(shard: ShardCheckpoint, env?: NodeJS.ProcessEnv): string {
  const surgeon = (shard.surgeonState ?? {}) as PersistedSurgeonState;
  const attemptReasons: string[] = [];
  for (const cluster of Object.values(surgeon.clusters ?? {})) {
    for (const rec of cluster.attemptRecords ?? []) {
      const detail = [rec.gateCode, rec.stopReason].filter(Boolean).join(': ');
      if (detail) attemptReasons.push(detail);
    }
    if (cluster.lastFeedback) attemptReasons.push(cluster.lastFeedback);
  }
  const raw =
    shard.lastError ??
    attemptReasons.at(-1) ??
    (shard.triageHandoff as { reason?: string } | undefined)?.reason ??
    `Shard is in state ${shard.state}`;
  return redactSecrets(raw, env);
}

function extractSurvivingMutants(shard: ShardCheckpoint): SurvivingMutantSummary[] {
  const mutants: SurvivingMutantSummary[] = [];
  for (const rawCluster of shard.clusters ?? []) {
    const cluster = rawCluster as MutantCluster;
    for (const m of cluster.mutants ?? []) {
      if (m.status === 'Survived' || m.status === 'NoCoverage') {
        mutants.push({
          id: m.id,
          mutatorName: m.mutatorName,
          line: m.location.start.line,
          replacement: m.replacement,
        });
      }
    }
  }
  return mutants;
}

function extractReportExcerpt(reportText: string, shardId: string): string | undefined {
  if (!reportText) return undefined;
  const matching = reportText
    .split(/\r?\n/)
    .filter(line => line.includes(shardId))
    .slice(0, 6);
  return matching.length > 0 ? matching.join('\n') : undefined;
}

export async function buildShardHandoff(
  options: BuildShardHandoffOptions,
): Promise<ShardHandoffBrief> {
  const checkpoint =
    options.checkpoint !== undefined
      ? options.checkpoint
      : await new CheckpointStore(options.statePath).load();
  if (!checkpoint) {
    throw new Error(`No checkpoint found at ${options.statePath ?? '.omega/nightshift-state.json'}`);
  }
  const shard = checkpoint.shards[options.shardId];
  if (!shard) {
    const available = Object.keys(checkpoint.shards);
    throw new Error(
      `Shard "${options.shardId}" not found in checkpoint (available: ${available.slice(0, 10).join(', ') || 'none'})`,
    );
  }

  let reportText = options.reportText;
  if (reportText === undefined) {
    try {
      reportText = await readFile(options.reportPath ?? 'runs/morning-report.md', 'utf8');
    } catch {
      reportText = '';
    }
  }

  const repoPath = checkpoint.repoPath ?? process.cwd();
  const testPath = inferTestPath(shard);
  const lastFailureReason = extractLastFailureReason(shard, options.env);
  const survivingMutants = extractSurvivingMutants(shard);

  const safeRepo = repoPath.replaceAll('"', '\\"');
  const safeShard = shard.id.replaceAll('"', '\\"');
  const safeTest = testPath.replaceAll('"', '\\"');
  const tirionCommand = `tirion --cd "${safeRepo}" --prompt "Fix deferred shard ${safeShard} by adding Vitest tests in ${safeTest} to kill ${survivingMutants.length} surviving mutant(s). Last failure: ${lastFailureReason.replace(/\s+/g, ' ').slice(0, 160).replaceAll('"', '\\"')}"`;

  const excerpt = extractReportExcerpt(reportText, shard.id);
  return {
    shardId: shard.id,
    state: shard.state,
    repoPath,
    sourcePath: shard.id,
    testPath,
    attempts: shard.attempts,
    lastFailureReason,
    survivingMutants,
    tirionCommand,
    ...(excerpt ? { reportExcerpt: redactSecrets(excerpt, options.env) } : {}),
  };
}

export function formatHandoffBrief(brief: ShardHandoffBrief): string {
  const lines: string[] = [
    `# Handoff Brief: ${brief.shardId}`,
    `State:       ${brief.state} (${brief.attempts} attempt(s))`,
    `Repository:  ${brief.repoPath}`,
    `Source Path: ${brief.sourcePath}`,
    `Test Path:   ${brief.testPath}`,
    `Last Failure: ${brief.lastFailureReason}`,
    '',
    `Surviving Mutants (${brief.survivingMutants.length}):`,
  ];

  if (brief.survivingMutants.length === 0) {
    lines.push('  (none recorded in checkpoint clusters)');
  } else {
    for (const m of brief.survivingMutants) {
      lines.push(`  - [${m.id}] ${m.mutatorName} @ L${m.line} -> ${m.replacement}`);
    }
  }

  if (brief.reportExcerpt) {
    lines.push('', 'Morning Report Excerpt:', brief.reportExcerpt);
  }

  lines.push('', 'Ready-to-Run Tirion Command:', brief.tirionCommand, '');
  return lines.join('\n');
}

export async function runHandoffCli(
  argv: readonly string[],
  io?: { stdout: Pick<NodeJS.WriteStream, 'write'>; stderr: Pick<NodeJS.WriteStream, 'write'> },
  options: { statePath?: string; reportPath?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const resolvedIo = io ?? { stdout: process.stdout, stderr: process.stderr };
  const shardId = argv.find(arg => !arg.startsWith('-'));
  if (!shardId) {
    resolvedIo.stderr.write('Usage: npm run handoff -- <shard-id>\n');
    return 2;
  }
  try {
    const brief = await buildShardHandoff({
      shardId,
      statePath: options.statePath,
      reportPath: options.reportPath,
      env: options.env,
    });
    resolvedIo.stdout.write(formatHandoffBrief(brief));
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    resolvedIo.stderr.write(`Handoff failed: ${redactSecrets(msg, options.env)}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const scriptPath = process.argv[1];
  return scriptPath !== undefined && import.meta.url === pathToFileURL(resolve(scriptPath)).href;
}

if (isDirectExecution()) {
  void runHandoffCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
