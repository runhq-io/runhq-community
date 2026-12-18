/**
 * The chat's HTTP surface: a user's private transcript, the agents a chat
 * can run on, and the trace behind a room turn.
 *
 * The conversation itself runs over the socket (`assistant:send` →
 * `assistant:message`); the transcript routes only load it on open and clear
 * it. Both are scoped to the caller — there is no cross-user read. The agent
 * list is the same for everyone: every agent the server has, which engine
 * each runs on and — for a coder — whether its CLI is logged in here.
 *
 * A turn's trace (what the agent thought, called and got back) streams to
 * the room live as `assistant:trace`; the route is how a reader who opened
 * the room later, or missed a burst, gets the same events. It carries the
 * turn's tool inputs and results, so it is held to `view_channel` on the
 * room the turn ran in — the same gate the room's messages have.
 *
 * Which chats are ACTIVE (a turn running, automations armed) is the Agent
 * Chat button's count: read whole here on connect, then kept by the
 * `chat:activity` events. Only chats the caller may see are answered for.
 */
import { Hono } from 'hono';
import type { ChatActivity } from '@runhq/server-protocol';
import { createPermissionHelpers, type RouteDeps, type Variables } from './deps.js';

export function createAssistantRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { assistantStore, agentOptions, turnTraceStore, chatActivity, config, roleService } = deps;
  const { requireChannelPermission } = createPermissionHelpers(config, roleService);

  api.get('/assistant/agents', (c) => {
    if (!agentOptions) return c.json({ success: false, error: 'Assistant not available' }, 503);
    return c.json({ success: true, data: agentOptions.list() });
  });

  api.get('/assistant/messages', (c) => {
    if (!assistantStore) return c.json({ success: false, error: 'Assistant not available' }, 503);
    const userId = c.get('userId') ?? 'local';
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    return c.json({ success: true, data: assistantStore.list(userId, limit) });
  });

  api.delete('/assistant/messages', (c) => {
    if (!assistantStore) return c.json({ success: false, error: 'Assistant not available' }, 503);
    const userId = c.get('userId') ?? 'local';
    const removed = assistantStore.clear(userId);
    return c.json({ success: true, removed });
  });

  api.get('/assistant/turns/:turnId/trace', (c) => {
    if (!turnTraceStore) return c.json({ success: false, error: 'Assistant not available' }, 503);
    const trace = turnTraceStore.list(c.req.param('turnId'));
    if (!trace) return c.json({ success: false, error: 'Turn not found' }, 404);
    const denied = requireChannelPermission(c, trace.channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);
    return c.json({ success: true, data: trace });
  });

  api.get('/chat/activity', (c) => {
    if (!chatActivity) return c.json({ success: false, error: 'Chat activity not available' }, 503);
    const data: Record<string, ChatActivity> = {};
    for (const [channelId, activity] of chatActivity.snapshot()) {
      if (requireChannelPermission(c, channelId, 'view_channel') === null) data[channelId] = activity;
    }
    return c.json({ success: true, data });
  });

  return api;
}
