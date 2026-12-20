import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleMcpRequest } from '../src/mcp/server.js';
import { RiskMemoryClient } from '../src/risk/memory.js';
import { CheckpointStore } from '../src/state/checkpoint.js';

describe('M6 MCP tools (get_autopsy, resolve_spec_question, resume_shift)', () => {
  let tempRoot: string;
  let runsRoot: string;
  const runId = 'run-mcp-m6';
  let runDir: string;
  let memoryPath: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-m6-mcp-'));
    runsRoot = join(tempRoot, 'runs');
    runDir = join(runsRoot, runId);
    memoryPath = join(runsRoot, '.omega-memory.json');
    await mkdir(runDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('enforces path confinement on runId for all M6 tools', async () => {
    for (const badRunId of ['../etc', 'a/b', '..\\win', '.', '..', '']) {
      for (const tool of ['get_autopsy', 'resolve_spec_question', 'resume_shift']) {
        const resp = await handleMcpRequest(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: tool,
              arguments: { runId: badRunId, questionId: 'q1', decision: 'throw' },
            },
          },
          { runsRoot, memoryPath },
        );
        const res = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
        expect(res.isError).toBe(true);
      }
    }
  });

  it('returns structured autopsy, cheats, and holdout scores via get_autopsy', async () => {
    const store = new CheckpointStore(join(runDir, 'nightshift-state.json'));
    await store.loadOrInit(['src/a.ts'], { repoPath: '/tmp/repo-x' });
    await writeFile(
      join(runDir, 'caught_cheats.json'),
      JSON.stringify([
        {
          timestamp: '2026-12-20T00:00:00.000Z',
          shardId: 'src/a.ts',
          patchHash: 'p1',
          ruleId: 'MOCK_BYPASS',
          evidenceSnippet: 'vi.mock',
          reason: 'Mocked target with secret=TOK_999',
        },
      ]),
      'utf8',
    );

    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'get_autopsy', arguments: { runId } },
      },
      { runsRoot, memoryPath, env: { SECRET_TOKEN: 'TOK_999' } },
    );
    const res = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.content[0]!.text) as {
      summary: { runId: string };
      cheats: Array<{ ruleId: string; reason: string }>;
      holdoutScores: { blindHoldoutPercent: number | null };
    };
    expect(parsed.summary.runId).toBe(runId);
    expect(parsed.cheats).toHaveLength(1);
    expect(parsed.cheats[0]!.ruleId).toBe('MOCK_BYPASS');
    expect(parsed.cheats[0]!.reason).not.toContain('TOK_999');
    expect(parsed.holdoutScores.blindHoldoutPercent).toBeNull();
  });

  it('resolves spec question in Omega Memory and manifest and clears resolved tombstones', async () => {
    const store = new CheckpointStore(join(runDir, 'nightshift-state.json'));
    await store.loadOrInit(['src/a.ts'], { repoPath: '/tmp/repo-x' });

    const memory = new RiskMemoryClient({ memoryPath, workspaceId: '/tmp/repo-x' });
    await memory.recordSpecQuestion({
      file: 'src/a.ts',
      question: 'Should empty array return null?',
      resolved: false,
    });

    await writeFile(
      join(runDir, 'spec_questions.json'),
      JSON.stringify({
        version: 1,
        specQuestions: [
          { id: 'sq-1', file: 'src/a.ts', question: 'Should empty array return null?', resolved: false },
        ],
      }),
      'utf8',
    );
    await writeFile(
      join(runDir, 'skipped.json'),
      JSON.stringify({
        version: 1,
        skipped: [
          { file: 'src/a.ts', reasonCode: 'UNRESOLVED_SPEC_QUESTION', reason: 'Spec question open' },
          { file: 'src/b.ts', reasonCode: 'UNREACHABLE', reason: 'Dead export' },
        ],
      }),
      'utf8',
    );

    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'resolve_spec_question',
          arguments: { runId, questionId: 'sq-1', decision: 'Return undefined' },
        },
      },
      { runsRoot, memoryPath },
    );
    const res = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(res.content[0]!.text) as { ok: boolean; memoryUpdated: number; tombstonesCleared: number };
    expect(payload.ok).toBe(true);
    expect(payload.memoryUpdated).toBeGreaterThanOrEqual(1);
    expect(payload.tombstonesCleared).toBeGreaterThanOrEqual(1);

    const manifest = JSON.parse(await readFile(join(runDir, 'spec_questions.json'), 'utf8')) as {
      specQuestions: Array<{ id: string; resolved: boolean; decision?: string }>;
    };
    expect(manifest.specQuestions[0]?.resolved).toBe(true);
    expect(manifest.specQuestions[0]?.decision).toBe('Return undefined');

    const skipped = JSON.parse(await readFile(join(runDir, 'skipped.json'), 'utf8')) as {
      skipped: Array<{ file: string }>;
    };
    expect(skipped.skipped.map((s) => s.file)).toEqual(['src/b.ts']);

    const recall = await memory.recallDeadEndsForTarget('src/a.ts');
    expect(recall.unresolvedSpecQuestions).toHaveLength(0);
    expect(recall.shouldSkipTarget).toBe(false);
  });

  it('returns exact safe CLI resume command and prewarmed context without blind leakage', async () => {
    const store = new CheckpointStore(join(runDir, 'nightshift-state.json'));
    await store.loadOrInit(['src/a.ts', 'src/b.ts'], { repoPath: '/tmp/repo with space' });
    await store.transition('src/a.ts', 'SCANNED');
    await store.transition('src/a.ts', 'TRIAGED');
    await store.transition('src/a.ts', 'PATCHING');
    await store.transition('src/a.ts', 'VERIFIED', { commitSha: 'abc123' });
    await store.recordSealedHoldoutRef({ path: join(runDir, 'sealed-holdout.json'), sha256: 'a'.repeat(64) });

    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'resume_shift', arguments: { runId } },
      },
      { runsRoot, memoryPath },
    );
    const res = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.content[0]!.text) as {
      ok: boolean;
      command: string;
      context: { resumableShards: Array<{ id: string }>; shardCounts: Record<string, number> };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toContain("npm run lazydev -- start --repo '/tmp/repo with space' --resume run-mcp-m6");
    expect(parsed.context.resumableShards.map((s) => s.id)).toEqual(['src/b.ts']);
    expect(parsed.context.shardCounts.VERIFIED).toBe(1);
    expect(res.content[0]!.text).not.toContain('sealedHoldout');
    expect(res.content[0]!.text).not.toContain('guardTokens');
  });
});
