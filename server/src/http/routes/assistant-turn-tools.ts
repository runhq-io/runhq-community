/**
 * /api/internal/assistant-turns/:turnId/tools[/:name]
 *
 * Shared by every edition: the caller is a coder CLI on this very machine, never RunHQ's cloud (the cloud's own
 * HMAC-signed `/api/internal/*` routes are the cloud edition's, under ee/).
 *
 * The loopback side of the stdio MCP shim (`assistant/mcp/stdioBridge.ts`).
 * A coder CLI running one assistant turn spawns the shim; the shim turns
 * `tools/list` and `tools/call` into these two requests. They deliberately
 * carry no user session — the `/api/internal/` prefix skips the bearer
 * middleware — because the CLI is not a user. Instead:
 *
 *  - The token IS the caller. The `x-runhq-assistant-turn` header must match
 *    the token the engine minted for this turn (`TurnRegistry`); that maps the
 *    request to the turn's own `call`, which already carries the user, their
 *    permissions, the action record and the call cap. No second permission
 *    layer lives here — anything the CLI may do, the user may do.
 *  - Loopback only. Anything but the machine itself gets 403 before the token
 *    is even looked at, so a token that somehow leaves the workspace buys
 *    nothing. The check sits behind `isLoopback` so tests inject the verdict.
 *  - Dies with the turn. The engine closes the registry entry when the CLI
 *    exits and a ttl bounds the rest; from then on the token is a 401.
 *
 * Unknown turn, wrong token and expired turn are ONE answer (401): nothing
 * here confirms whether a turn id exists.
 *
 * `POST …/tools/:name` answers 200 for both `ok:true` and `ok:false` — a
 * failed tool is a result for the model to read, not a transport error; the
 * shim marks it `isError` and the CLI decides what to do with it.
 */

import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { getConnInfo } from '@hono/node-server/conninfo';
import { z } from 'zod';
import type { EngineTurn } from '../../assistant/engines/AssistantEngine.js';
import { ASSISTANT_TURN_HEADER, type TurnRegistry } from '../../assistant/mcp/TurnRegistry.js';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * The remote address as `@hono/node-server` reports it. Its helper reads
 * `c.env.incoming.socket` and throws when the app was invoked without Node
 * bindings (`app.fetch(request)` with no env, which is how tests and the
 * hand-rolled Node bridge in `server.ts` call it) — so the bindings are
 * checked first and their absence FAILS CLOSED: no socket, no loopback.
 * Production therefore needs `app.fetch(request, { incoming, outgoing })`.
 */
export function isLoopbackRequest(c: Context): boolean {
  const env = c.env as { server?: { incoming?: unknown }; incoming?: unknown } | undefined;
  const bindings = env?.server ?? env;
  if (!bindings?.incoming) return false;
  const address = getConnInfo(c).remote.address;
  return address !== undefined && LOOPBACK_ADDRESSES.has(address);
}

const callBodySchema = z.object({
  input: z.record(z.string(), z.unknown()).optional(),
});

export interface InternalAssistantTurnRouteOptions {
  /** Whether the request comes from this machine. Defaults to the socket check. */
  isLoopback?: (c: Context) => boolean;
}

/** The MCP `Tool` shape the shim relays verbatim to the CLI. */
function toMcpTool(tool: EngineTurn['tools'][number]) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input_schema,
    annotations: tool.annotations,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerInternalAssistantTurnRoute(app: Hono<any>, registry: TurnRegistry, opts: InternalAssistantTurnRouteOptions = {}): void {
  const isLoopback = opts.isLoopback ?? isLoopbackRequest;

  /** 403 off-machine, then 401 unless the header names a live turn. */
  function authorize(c: Context, turnId: string): EngineTurn {
    if (!isLoopback(c)) throw new HTTPException(403, { message: 'loopback only' });
    const token = c.req.header(ASSISTANT_TURN_HEADER);
    const turn = token ? registry.get(turnId, token) : null;
    if (!turn) throw new HTTPException(401, { message: 'unknown turn' });
    return turn;
  }

  app.get('/api/internal/assistant-turns/:turnId/tools', (c) => {
    const turn = authorize(c, c.req.param('turnId'));
    return c.json({ tools: turn.tools.map(toMcpTool) });
  });

  app.post('/api/internal/assistant-turns/:turnId/tools/:name', async (c) => {
    const turn = authorize(c, c.req.param('turnId'));
    let parsed: ReturnType<typeof callBodySchema.safeParse>;
    try {
      parsed = callBodySchema.safeParse(await c.req.json());
    } catch {
      throw new HTTPException(400, { message: 'invalid JSON body' });
    }
    if (!parsed.success) throw new HTTPException(400, { message: parsed.error.message });
    const outcome = await turn.call(c.req.param('name'), parsed.data.input ?? {});
    return c.json({ ok: outcome.ok, result: outcome.result });
  });
}
