import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildShardHandoff, formatHandoffBrief, runHandoffCli } from '../src/handoff.js';
import { handleMcpRequest, startMcpServer } from '../src/mcp/server.js';
import type { NightshiftCheckpoint } from '../src/report/evidence.js';

describe('handoff CLI and stdio MCP server', () => {
  let tempDir: string;
  let statePath: string;
  let reportPath: string;

  const checkpoint: NightshiftCheckpoint = {
    version: 1,
    repoPath: '/tmp/radashi-copy',
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T01:00:00.000Z',
    shards: {
      'src/array/chunk.ts': {
        id: 'src/array/chunk.ts',
        state: 'DEFERRED_TO_HUMAN',
        attempts: 2,
        lastError: 'GATEKEEPER_TEST_FAILED: expected 2 to be 3',
        clusters: [
          {
            filePath: 'src/array/chunk.ts',
            startLine: 10,
            endLine: 20,
            mutants: [
              {
                id: 'm-chunk-1',
                filePath: 'src/array/chunk.ts',
                mutatorName: 'ArithmeticOperator',
                original: 'size + 1',
                replacement: 'size - 1',
                status: 'Survived',
                location: { start: { line: 12, column: 1 }, end: { line: 12, column: 8 } },
              },
            ],
          },
        ],
        triageHandoff: {
          testPath: 'tests/array/chunk.test.ts',
        },
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T01:00:00.000Z',
      },
    },
  };

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nightshift-handoff-mcp-'));
    statePath = join(tempDir, 'nightshift-state.json');
    reportPath = join(tempDir, 'morning-report.md');
    await writeFile(statePath, JSON.stringify(checkpoint), 'utf8');
    await writeFile(reportPath, '# Morning Report\n- `src/array/chunk.ts` deferred\n', 'utf8');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('builds and formats a focused handoff brief and handles CLI args', async () => {
    const brief = await buildShardHandoff({
      shardId: 'src/array/chunk.ts',
      statePath,
      reportPath,
    });
    expect(brief.state).toBe('DEFERRED_TO_HUMAN');
    expect(brief.testPath).toBe('tests/array/chunk.test.ts');
    expect(brief.survivingMutants).toHaveLength(1);
    expect(brief.lastFailureReason).toContain('GATEKEEPER_TEST_FAILED');
    expect(brief.tirionCommand).toContain('tirion --cd "/tmp/radashi-copy"');

    const formatted = formatHandoffBrief(brief);
    expect(formatted).toContain('# Handoff Brief: src/array/chunk.ts');
    expect(formatted).toContain('ArithmeticOperator @ L12 -> size - 1');
    expect(formatted).toContain('Ready-to-Run Tirion Command:');

    let out = '';
    let err = '';
    const io = {
      stdout: { write: (c: string | Uint8Array) => { out += String(c); return true; } },
      stderr: { write: (c: string | Uint8Array) => { err += String(c); return true; } },
    };

    expect(await runHandoffCli([], io, { statePath, reportPath })).toBe(2);
    expect(err).toContain('Usage: npm run handoff -- <shard-id>');

    expect(await runHandoffCli(['src/missing.ts'], io, { statePath, reportPath })).toBe(1);
    expect(err).toContain('not found in checkpoint');

    expect(await runHandoffCli(['src/array/chunk.ts'], io, { statePath, reportPath })).toBe(0);
    expect(out).toContain('# Handoff Brief: src/array/chunk.ts');

    await expect(buildShardHandoff({ shardId: 'src/a.ts', statePath: join(tempDir, 'no-such.json') })).rejects.toThrow('No checkpoint found');

    const inferredBrief = await buildShardHandoff({
      shardId: 'src/util/slug.ts',
      reportPath: join(tempDir, 'no-such-report.md'),
      checkpoint: {
        version: 1,
        repoPath: '/tmp/r',
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
        shards: {
          'src/util/slug.ts': {
            id: 'src/util/slug.ts',
            state: 'DEFERRED_TO_HUMAN',
            attempts: 1,
            clusters: [],
            surgeonState: {
              clusters: {
                c1: {
                  clusterKey: 'c1',
                  testPath: '',
                  attempts: 1,
                  verified: false,
                  attemptRecords: [{ attempt: 1, gateCode: 'VITEST_FAILED', stopReason: 'boom' }],
                },
              },
            },
            createdAt: '2026-12-17T00:00:00.000Z',
            updatedAt: '2026-12-17T00:00:00.000Z',
          },
        },
      },
    });
    expect(inferredBrief.testPath).toBe('tests/util/slug.test.ts');
    expect(inferredBrief.lastFailureReason).toBe('VITEST_FAILED: boom');
    expect(formatHandoffBrief(inferredBrief)).toContain('(none recorded in checkpoint clusters)');
  });

  it('handles MCP JSON-RPC initialize, tools/list, and tools/call requests', async () => {
    const initResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { statePath, reportPath });
    expect(initResp?.id).toBe(1);
    expect((initResp?.result as { protocolVersion: string }).protocolVersion).toBe('2024-11-05');

    const notifResp = await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, { statePath, reportPath });
    expect(notifResp).toBeNull();

    const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { statePath, reportPath });
    const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map(t => t.name)).toEqual([
      'get_morning_report',
      'get_deferred_shard',
      'prepare_handoff',
      'get_autopsy',
      'resolve_spec_question',
      'resume_shift',
    ]);

    const reportCall = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_morning_report', arguments: {} } },
      { statePath, reportPath },
    );
    expect((reportCall?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('# Morning Report');

    const shardCall = await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_deferred_shard', arguments: { shardId: 'src/array/chunk.ts' } } },
      { statePath, reportPath },
    );
    expect((shardCall?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('GATEKEEPER_TEST_FAILED');

    const handoffCall = await handleMcpRequest(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'prepare_handoff', arguments: { shardId: 'src/array/chunk.ts' } } },
      { statePath, reportPath },
    );
    expect((handoffCall?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('tirion --cd');

    const unknownTool = await handleMcpRequest(
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } },
      { statePath, reportPath },
    );
    expect(unknownTool?.error?.code).toBe(-32601);

    const unknownMethod = await handleMcpRequest(
      { jsonrpc: '2.0', id: 7, method: 'unknown/method' },
      { statePath, reportPath },
    );
    expect(unknownMethod?.error?.code).toBe(-32601);

    // Fallback to checkpoint when morning-report.md does not exist
    const missingReportPath = join(tempDir, 'missing-report.md');
    const fallbackReport = await handleMcpRequest(
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_morning_report', arguments: {} } },
      { statePath, reportPath: missingReportPath },
    );
    expect((fallbackReport?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('src/array/chunk.ts');

    // Error cases when checkpoint is missing or shardId is missing/not found
    const missingStatePath = join(tempDir, 'missing-state.json');
    const noBoth = await handleMcpRequest(
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_morning_report', arguments: {} } },
      { statePath: missingStatePath, reportPath: missingReportPath },
    );
    expect((noBoth?.result as { isError?: boolean }).isError).toBe(true);

    const missingArg = await handleMcpRequest(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_deferred_shard', arguments: {} } },
      { statePath, reportPath },
    );
    expect((missingArg?.result as { isError?: boolean }).isError).toBe(true);

    const missingShard = await handleMcpRequest(
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_deferred_shard', arguments: { shardId: 'src/nope.ts' } } },
      { statePath, reportPath },
    );
    expect((missingShard?.result as { isError?: boolean }).isError).toBe(true);

    const missingHandoffArg = await handleMcpRequest(
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'prepare_handoff', arguments: {} } },
      { statePath, reportPath },
    );
    expect((missingHandoffArg?.result as { isError?: boolean }).isError).toBe(true);

    const missingHandoffShard = await handleMcpRequest(
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'prepare_handoff', arguments: { shardId: 'src/nope.ts' } } },
      { statePath, reportPath },
    );
    expect((missingHandoffShard?.result as { isError?: boolean }).isError).toBe(true);
  });

  it('streams JSON-RPC lines through startMcpServer and handles parse errors', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let received = '';
    output.on('data', (chunk) => {
      received += String(chunk);
    });

    startMcpServer({ statePath, reportPath, input, output });
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
    input.write('not-valid-json\n');
    input.end();

    await new Promise(resolve => setTimeout(resolve, 60));
    const lines = received.trim().split('\n').map(l => JSON.parse(l) as { id: number | null; error?: { code: number } });
    expect(lines).toHaveLength(2);
    expect(lines.some(l => l.id === 1)).toBe(true);
    expect(lines.some(l => l.error?.code === -32700)).toBe(true);
  });
});
