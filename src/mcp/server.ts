import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { buildShardHandoff, formatHandoffBrief } from '../handoff.js';
import { buildMorningReportData } from '../report/evidence.js';
import { renderMorningReportMarkdown } from '../report/markdownRenderer.js';
import { CheckpointStore } from '../state/checkpoint.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpServerOptions {
  statePath?: string;
  reportPath?: string;
  env?: NodeJS.ProcessEnv;
}

const MCP_TOOLS = [
  {
    name: 'get_morning_report',
    description: 'Return the latest Stryker Nightshift morning report (Markdown or checkpoint summary).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_deferred_shard',
    description: 'Return persisted state, attempts, and failure details for a deferred shard.',
    inputSchema: {
      type: 'object',
      properties: {
        shardId: { type: 'string', description: 'Shard ID (e.g. src/array/alphabetical.ts)' },
      },
      required: ['shardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'prepare_handoff',
    description: 'Return a structured Tirion handoff brief and ready-to-run command for a shard.',
    inputSchema: {
      type: 'object',
      properties: {
        shardId: { type: 'string', description: 'Shard ID (e.g. src/array/alphabetical.ts)' },
      },
      required: ['shardId'],
      additionalProperties: false,
    },
  },
] as const;

function textResult(text: string, isError = false): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

async function handleGetMorningReport(options: McpServerOptions): Promise<ReturnType<typeof textResult>> {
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
): Promise<ReturnType<typeof textResult>> {
  const shardId = typeof args.shardId === 'string' ? args.shardId.trim() : '';
  if (!shardId) {
    return textResult('Missing required argument: shardId', true);
  }
  const checkpoint = await new CheckpointStore(options.statePath).load();
  if (!checkpoint) {
    return textResult(`No checkpoint found at ${options.statePath ?? '.omega/nightshift-state.json'}.`, true);
  }
  const shard = checkpoint.shards[shardId];
  if (!shard) {
    return textResult(`Shard "${shardId}" not found in checkpoint.`, true);
  }
  const payload = {
    shardId: shard.id,
    state: shard.state,
    attempts: shard.attempts,
    lastError: shard.lastError ? redactSecrets(shard.lastError, options.env) : undefined,
    statusCounts: shard.statusCounts,
    triageHandoff: shard.triageHandoff,
    surgeonState: shard.surgeonState,
  };
  return textResult(redactSecrets(JSON.stringify(payload, null, 2), options.env));
}

async function handlePrepareHandoff(
  args: Record<string, unknown>,
  options: McpServerOptions,
): Promise<ReturnType<typeof textResult>> {
  const shardId = typeof args.shardId === 'string' ? args.shardId.trim() : '';
  if (!shardId) {
    return textResult('Missing required argument: shardId', true);
  }
  try {
    const brief = await buildShardHandoff({
      shardId,
      statePath: options.statePath,
      reportPath: options.reportPath,
      env: options.env,
    });
    const formatted = formatHandoffBrief(brief);
    return textResult(JSON.stringify({ brief, formatted }, null, 2));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return textResult(redactSecrets(msg, options.env), true);
  }
}

export async function handleMcpRequest(
  request: JsonRpcRequest,
  options: McpServerOptions = {},
): Promise<JsonRpcResponse | null> {
  if (request.id === undefined) {
    return null;
  }
  const id = request.id ?? null;

  switch (request.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'stryker-nightshift-mcp', version: '0.1.0' },
        },
      };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      };
    case 'tools/call': {
      const params = request.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      if (name === 'get_morning_report') {
        return { jsonrpc: '2.0', id, result: await handleGetMorningReport(options) };
      }
      if (name === 'get_deferred_shard') {
        return { jsonrpc: '2.0', id, result: await handleGetDeferredShard(toolArgs, options) };
      }
      if (name === 'prepare_handoff') {
        return { jsonrpc: '2.0', id, result: await handlePrepareHandoff(toolArgs, options) };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    }
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${request.method ?? ''}` },
      };
  }
}

export function startMcpServer(
  options: McpServerOptions & { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): void {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcRequest;
        const response = await handleMcpRequest(parsed, options);
        if (response !== null) {
          output.write(`${JSON.stringify(response)}\n`);
        }
      } catch {
        const errResp: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
      }
    })();
  });
}

function isDirectExecution(): boolean {
  const scriptPath = process.argv[1];
  return scriptPath !== undefined && import.meta.url === pathToFileURL(resolve(scriptPath)).href;
}

if (isDirectExecution()) {
  startMcpServer();
}
