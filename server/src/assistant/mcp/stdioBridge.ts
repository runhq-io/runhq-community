/**
 * stdioBridge — the stdio MCP server a coder CLI spawns to reach the
 * assistant's tools for ONE turn.
 *
 * The CLI engines (`ClaudeSessionEngine`, `CodexExecEngine`) run claude/codex
 * with an MCP server entry that points at this file (`node dist/assistant/mcp/stdioBridge.js`). The CLI
 * talks MCP over our stdin/stdout; we hold no tool logic at all and forward
 * every request over loopback HTTP to the workspace's turn routes
 * (`http/routes/assistant-turn-tools.ts`), which run the turn's own
 * `call`. That keeps permission checks, the action record, status events
 * and the call cap in ONE place (`AssistantService`) whichever engine drives
 * the model.
 *
 * Security model, from the shim's side: the three environment variables are
 * the whole credential. `RUNHQ_ASSISTANT_TOKEN` is minted by the
 * `TurnRegistry` (per turn, or per session for a process that runs many
 * turns), reaches us only through the child's environment, is accepted only
 * over loopback, and stops working when the turn closes. A
 * request that fails is reported to the model as an error result — never as
 * a crash of the shim, which would tear the CLI's MCP session down mid-turn.
 *
 * stdout is the MCP channel. Nothing here may write to it except the
 * transport; diagnostics go to stderr.
 */

import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { ASSISTANT_TURN_HEADER } from './TurnRegistry.js';

export interface BridgeEnv {
  /** The workspace server's base URL, e.g. `http://127.0.0.1:3001`. */
  url: string;
  turnId: string;
  token: string;
}

const ENV_URL = 'RUNHQ_ASSISTANT_URL';
const ENV_TURN = 'RUNHQ_ASSISTANT_TURN';
const ENV_TOKEN = 'RUNHQ_ASSISTANT_TOKEN';

/** Reads the bridge credentials; throws naming the first missing variable. */
export function readBridgeEnv(env: NodeJS.ProcessEnv = process.env): BridgeEnv {
  const require = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set — the assistant engine must spawn this shim`);
    return value;
  };
  return { url: require(ENV_URL), turnId: require(ENV_TURN), token: require(ENV_TOKEN) };
}

/** What the turn route answers to `POST …/tools/:name`. */
interface CallResponse {
  ok: boolean;
  result: unknown;
}

/** The SDK's `Server` name/version the CLI sees in `initialize`. */
const SERVER_INFO = { name: 'runhq-assistant', version: '1.0.0' };

export function createBridgeServer(env: BridgeEnv, fetchImpl: typeof fetch = fetch): Server {
  const base = env.url.replace(/\/+$/, '');
  const turnUrl = `${base}/api/internal/assistant-turns/${encodeURIComponent(env.turnId)}/tools`;
  const headers = { [ASSISTANT_TURN_HEADER]: env.token, 'content-type': 'application/json' };

  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const res = await fetchImpl(turnUrl, { headers });
    if (!res.ok) throw new Error(`assistant turn tools: ${res.status} ${res.statusText}`.trim());
    const body = (await res.json()) as { tools: Tool[] };
    return { tools: body.tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: input } = request.params;
    let res: Response;
    try {
      res = await fetchImpl(`${turnUrl}/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: input ?? {} }),
      });
    } catch (err) {
      // The workspace is unreachable: tell the model, keep the session alive.
      return errorResult(`assistant tool ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      // 401 = the turn ended (or the token is wrong), 403 = not loopback,
      // anything else = the workspace itself. All are "this tool is gone".
      return errorResult(`assistant tool ${name}: ${res.status} ${res.statusText}`.trim());
    }
    const outcome = (await res.json()) as CallResponse;
    return {
      content: [{ type: 'text', text: JSON.stringify(outcome.result) }],
      isError: !outcome.ok,
    };
  });

  return server;
}

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

async function main(): Promise<void> {
  const env = readBridgeEnv();
  const server = createBridgeServer(env);
  await server.connect(new StdioServerTransport());
}

// Executable when run directly (`node dist/assistant/mcp/stdioBridge.js`);
// inert when imported by the engine or the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`[assistant-bridge] ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
