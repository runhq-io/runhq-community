/**
 * What a chat is waiting for, over HTTP.
 *
 * Five routes: four about ONE chat's automations, and the counts read that
 * answers for every chat at once. The permission rule is the
 * chat's own, not a new one: seeing what a room has armed is seeing the room
 * (`view_channel`); arming something is telling the agent to do something,
 * which is messaging (`send_messages`); and taking an automation away is the
 * person who armed it, or whoever manages the channel.
 *
 * Validation lives in `ChatAutomationService` — a `ChatAutomationError`
 * carries the status it should be answered with, so these handlers translate
 * rather than re-decide.
 */

import { Hono } from 'hono';
import { ChatAutomationError } from '../../services/ChatAutomationService.js';
import type { ChatAutomationInput, ChatScheduleSpec } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createChatAutomationRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService } = deps;
  const { requireChannelPermission } = createPermissionHelpers(config, roleService);

  /** The service, or the 503 that says this server has no automations wired. */
  const service = () => deps.chatAutomationService ?? null;
  const unavailable = 'Chat automations are not available on this server';

  api.get('/chat/channels/:channelId/automations', (c) => {
    const automations = service();
    if (!automations) return c.json({ success: false, error: unavailable }, 503);
    const channelId = c.req.param('channelId');
    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);
    return c.json({ success: true, data: automations.list(channelId) });
  });

  /**
   * How many automations each chat has ARMED, in one read: the mark on the
   * sidebar's agent-chat rows, which now lists every chat of every project.
   *
   * One request rather than one per chat — the pane used to ask per pinned
   * chat, which was tolerable for a handful of pins and is not for every
   * room on the server. Only ARMED ones are counted (a disabled automation
   * waits for nothing) and only chats this caller may SEE are answered for,
   * by the room's own `view_channel` — the same rule the per-chat read
   * applies, asked once per distinct room. A chat with nothing armed is
   * absent rather than zero: the map is a list of marks, not a census.
   *
   * The sidebar's chat rows are gone (agent chats live in the Help panel), so
   * current clients no longer read this; it stays for mobile builds released
   * before that, which still do.
   */
  api.get('/chat/automations/counts', (c) => {
    const automations = service();
    if (!automations) return c.json({ success: false, error: unavailable }, 503);
    const counts: Record<string, number> = {};
    const allowed = new Map<string, boolean>();
    for (const automation of automations.listForServer(config.serverId, { enabled: true })) {
      const { channelId } = automation;
      let visible = allowed.get(channelId);
      if (visible === undefined) {
        visible = requireChannelPermission(c, channelId, 'view_channel') === null;
        allowed.set(channelId, visible);
      }
      if (!visible) continue;
      counts[channelId] = (counts[channelId] ?? 0) + 1;
    }
    return c.json({ success: true, data: counts });
  });

  api.post('/chat/channels/:channelId/automations', async (c) => {
    const automations = service();
    if (!automations) return c.json({ success: false, error: unavailable }, 503);
    const channelId = c.req.param('channelId');
    const denied = requireChannelPermission(c, channelId, 'send_messages');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = (await c.req.json().catch(() => null)) as Partial<ChatAutomationInput> | null;
    if (!body || typeof body !== 'object') return c.json({ success: false, error: 'A JSON body is required' }, 400);

    try {
      // The channel comes from the path, never the body: the permission above
      // was checked against the path.
      const created = automations.create(
        { ...body, channelId } as ChatAutomationInput,
        { userId: c.get('userId') ?? null, userName: c.get('userName') ?? null },
      );
      return c.json({ success: true, data: created }, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.patch('/chat/automations/:id', async (c) => {
    const automations = service();
    if (!automations) return c.json({ success: false, error: unavailable }, 503);
    const id = c.req.param('id');
    const existing = automations.get(id);
    if (!existing) return c.json({ success: false, error: 'Automation not found' }, 404);
    const denied = requireOwnership(c, existing.channelId, existing.createdBy);
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return c.json({ success: false, error: 'A JSON body is required' }, 400);

    try {
      const updated = automations.update(id, {
        ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
        ...(body.instruction !== undefined ? { instruction: body.instruction as string } : {}),
        ...(body.schedule !== undefined ? { schedule: body.schedule as ChatScheduleSpec } : {}),
      });
      return c.json({ success: true, data: updated });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.delete('/chat/automations/:id', (c) => {
    const automations = service();
    if (!automations) return c.json({ success: false, error: unavailable }, 503);
    const id = c.req.param('id');
    const existing = automations.get(id);
    if (!existing) return c.json({ success: false, error: 'Automation not found' }, 404);
    const denied = requireOwnership(c, existing.channelId, existing.createdBy);
    if (denied) return c.json({ success: false, error: denied }, 403);
    automations.delete(id);
    return c.json({ success: true });
  });

  /**
   * The person who armed it may always take it away; anyone else needs
   * `manage_channel` on the room it is armed in.
   */
  function requireOwnership(
    c: Parameters<typeof requireChannelPermission>[0],
    channelId: string,
    createdBy: string | null,
  ): string | null {
    if (config.authMode === 'none') return null;
    const userId = c.get('userId');
    if (userId && createdBy && userId === createdBy) return null;
    return requireChannelPermission(c, channelId, 'manage_channel');
  }

  return api;
}

/** A service refusal becomes its own status; anything else is a 400 with its message. */
function fail(c: { json: (body: unknown, status: 400 | 404 | 500) => Response }, err: unknown): Response {
  if (err instanceof ChatAutomationError) {
    const status = err.status === 404 ? 404 : err.status === 500 ? 500 : 400;
    return c.json({ success: false, error: err.message }, status);
  }
  return c.json({ success: false, error: err instanceof Error ? err.message : 'Failed' }, 400);
}
