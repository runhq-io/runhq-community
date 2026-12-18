import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AgentConversationService } from '../../services/AgentConversationService.js';
import type { RoleService } from '../../services/RoleService.js';
import type { Config } from '../../config.js';
import { createPermissionHelpers } from './deps.js';
import type { Variables } from './deps.js';

export interface AgentEditorChatRoutesDeps {
  agentEditorChatService: AgentConversationService;
  roleService: RoleService;
  config: Config;
}

/**
 * Creates a Hono sub-app with HTTP routes for the agent template editor chat.
 *
 * Routes use relative paths (no /api prefix) so the caller can mount this
 * sub-app on the auth-protected `api` sub-app in createHttpServer. Auth is
 * enforced by the api sub-app's bearer-token middleware.
 *
 * Permission matrix:
 *
 * | Route | Permission |
 * |---|---|
 * | GET /agent-entities/:agentId/editor-chat | view_agent |
 * | POST /agent-entities/:agentId/editor-chat/messages | manage_agent |
 * | DELETE /agent-entities/:agentId/editor-chat/messages | manage_agent |
 */
export function createAgentEditorChatRoutes(
  deps: AgentEditorChatRoutesDeps,
): Hono<{ Variables: Variables }> {
  const { agentEditorChatService, config, roleService } = deps;
  const { requireAgentPermission } = createPermissionHelpers(config, roleService);
  const app = new Hono<{ Variables: Variables }>();

  /**
   * GET /agent-entities/:agentId/editor-chat
   *
   * Returns (or lazily creates) the persistent editor-chat channel for this
   * agent template. The client uses the returned channelId to subscribe to WS
   * events for the channel before sending its first message.
   */
  app.get('/agent-entities/:agentId/editor-chat', (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const channel = agentEditorChatService.getOrCreateChannel(agentId);
    return c.json({ channelId: channel.id });
  });

  /**
   * POST /agent-entities/:agentId/editor-chat/messages
   *
   * Appends a user message to the editor-chat channel and triggers (or
   * resumes) the template-editor agent turn.
   *
   * Body: { message: string, canvasDirty?: boolean, expectedWorkflowVersion?: number }
   *
   * Returns: { channelId: string, messageId: string }
   *   or 409 when canvasDirty=true and expectedWorkflowVersion doesn't match
   *   the current saved version (caller must save/discard local edits first).
   */
  app.post('/agent-entities/:agentId/editor-chat/messages', async (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const body = await c.req.json();
    const message: unknown = body?.message;
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw new HTTPException(400, { message: 'message is required and must be a non-empty string' });
    }

    const canvasDirty = typeof body?.canvasDirty === 'boolean' ? body.canvasDirty : false;
    const expectedWorkflowVersion =
      typeof body?.expectedWorkflowVersion === 'number' ? body.expectedWorkflowVersion : undefined;

    const userId = c.get('userId') ?? 'anonymous';
    const userName = c.get('userName') ?? userId;

    // Forward the requesting user's bearer token to the agent turn — the
    // Claude proxy 401s ("Missing or invalid Authorization header") on an
    // unauthenticated LLM call, terminating the run. Same extraction the
    // legacy agent-start route uses.
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

    try {
      const result = await agentEditorChatService.sendMessage({
        agentEntityId: agentId,
        message: message.trim(),
        userId,
        userName,
        canvasDirty,
        expectedWorkflowVersion,
        ...(authToken !== undefined ? { authToken } : {}),
      });
      return c.json(result);
    } catch (err) {
      const status = (err as Error & { status?: number }).status;
      if (status === 409) {
        return c.json({ success: false, error: (err as Error).message }, 409);
      }
      throw new HTTPException(400, { message: (err as Error).message });
    }
  });

  /**
   * DELETE /agent-entities/:agentId/editor-chat/messages
   *
   * Clears all messages from the editor-chat thread and aborts any in-flight
   * agent turn. Returns 204 No Content on success.
   */
  app.delete('/agent-entities/:agentId/editor-chat/messages', async (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    await agentEditorChatService.clearThread(agentId);
    return c.body(null, 204);
  });

  return app;
}
