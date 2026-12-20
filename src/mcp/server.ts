import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { dispatchMcpToolCall, MCP_TOOLS, type McpServerOptions } from './tools.js';

export type { McpServerOptions };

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
      const rawArgs = params.arguments;
      const toolArgs = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
      const result = await dispatchMcpToolCall(name, toolArgs, options);
      if (!result) {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } };
      }
      return { jsonrpc: '2.0', id, result };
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
