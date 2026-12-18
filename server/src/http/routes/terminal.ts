import { Hono, type Context } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { authorizeTerminalSession, refuseTyping, type TerminalCaller, type TerminalNeed, type TerminalVerdict } from '../../services/terminalAccess.js';

export function createTerminalRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, terminalManager } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireAgentPermission } = createPermissionHelpers(config, roleService);

  /**
   * Every `/agents/:id/terminal/:sessionId/*` route asks this first: the session must exist and be the named agent's,
   * and the caller is authorized against the session itself (services/terminalAccess.ts) — never against the agent id
   * in the URL alone.
   */
  const callerOf = (c: Context<{ Variables: Variables }>): TerminalCaller => {
    const userId = c.get('userId');
    return {
      hasAgentPermission: (agentId, permission) =>
        config.authMode === 'none' || (!!userId && roleService.hasAgentPermission(config.serverId, userId, agentId, permission, c.get('isOwner'))),
      privateAccess: (id) => deps.jobPrivacy?.accessOf(id, userId) ?? 'all',
      refuseAct: (ids) => refuseTyping(deps.jobPrivacy, userId, ids),
    };
  };
  const authorize = (c: Context<{ Variables: Variables }>, need: TerminalNeed): TerminalVerdict =>
    authorizeTerminalSession(terminalManager?.getSession(c.req.param('sessionId')!), need, callerOf(c), c.req.param('id'));

  // =========================================================================
  // Terminal Session Endpoints
  // =========================================================================

  // Write to terminal
  api.post('/agents/:id/terminal/:sessionId/write', async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => ({}));
    const { data } = body;

    if (!terminalManager) {
      return c.json({ success: false, error: 'Terminal not available' }, 503);
    }
    const verdict = authorize(c, 'type');
    if (!verdict.ok) return c.json({ success: false, error: verdict.error }, verdict.status);

    if (!data) {
      return c.json({ success: false, error: 'data is required' }, 400);
    }

    const success = terminalManager.write(sessionId, data);
    if (!success) {
      return c.json({ success: false, error: 'Session not found or write failed' }, 404);
    }

    return c.json({ success: true });
  });

  // Resize terminal
  api.post('/agents/:id/terminal/:sessionId/resize', async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => ({}));
    const { cols, rows } = body;

    if (!terminalManager) {
      return c.json({ success: false, error: 'Terminal not available' }, 503);
    }
    const verdict = authorize(c, 'act');
    if (!verdict.ok) return c.json({ success: false, error: verdict.error }, verdict.status);

    if (typeof cols !== 'number' || typeof rows !== 'number') {
      return c.json({ success: false, error: 'cols and rows are required' }, 400);
    }

    const success = terminalManager.resize(sessionId, cols, rows);
    if (!success) {
      return c.json({ success: false, error: 'Session not found' }, 404);
    }

    return c.json({ success: true });
  });

  // Get terminal state
  api.get('/agents/:id/terminal/:sessionId/state', (c) => {
    const sessionId = c.req.param('sessionId');

    if (!terminalManager) {
      return c.json({ success: false, error: 'Terminal not available' }, 503);
    }
    const verdict = authorize(c, 'read');
    if (!verdict.ok) return c.json({ success: false, error: verdict.error }, verdict.status);

    const state = terminalManager.getState(sessionId);
    if (!state) {
      return c.json({ success: false, error: 'Session not found' }, 404);
    }

    return c.json({ success: true, state });
  });

  // Connect to terminal (returns buffered output for replay)
  // This endpoint is called when a client attaches to view a terminal session.
  // It returns the output buffer so the client can reconstruct the terminal state.
  api.get('/agents/:id/terminal/:sessionId/connect', async (c) => {
    const agentId = c.req.param('id');
    const sessionId = c.req.param('sessionId');
    const flyInstanceHeader = c.req.header('fly-force-instance-id');

    console.log(`[HTTP] Terminal connect request for session ${sessionId}`, {
      flyInstanceHeader,
      existingSessions: terminalManager?.getSessionCount() || 0,
      machineId: process.env.FLY_MACHINE_ID || 'local',
    });

    if (!terminalManager) {
      return c.json({ success: false, error: 'Terminal not available' }, 503);
    }

    const verdict = authorize(c, 'read');
    if (!verdict.ok) {
      if (verdict.status === 404) console.log(`[HTTP] Session ${sessionId} not found under agent ${agentId}. Available sessions: ${terminalManager.getSessionCount()}`);
      return c.json({ success: false, error: verdict.error }, verdict.status);
    }

    // The current screen as an escape stream (not the raw byte history) —
    // see TerminalSessionManager.getScreenSnapshot.
    const state = terminalManager.getState(sessionId);
    const snapshot = await terminalManager.getScreenSnapshot(sessionId);
    if (!snapshot) {
      return c.json({ success: false, error: 'Session not found' }, 404);
    }

    return c.json({
      success: true,
      outputBuffer: snapshot.data,
      state,
      cols: snapshot.cols,
      rows: snapshot.rows,
    });
  });

  // Run a command in a channel's terminal (finds first session or creates one)
  // Used by the preview panel to auto-start / restart dev servers
  api.post('/agents/:id/terminal/run-command', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const { command, cwd } = body;

    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (!terminalManager) {
      return c.json({ success: false, error: 'Terminal not available' }, 503);
    }

    if (!command || typeof command !== 'string') {
      return c.json({ success: false, error: 'command is required' }, 400);
    }

    // Find existing terminal sessions for this channel
    const sessions = terminalManager.getSessionsForAgent(agentId);
    let sessionId: string;

    if (sessions.length > 0) {
      // Use the first session — authorized as itself, like every other terminal route.
      sessionId = sessions[0].id;
      const verdict = authorizeTerminalSession(sessions[0], 'act', callerOf(c), agentId);
      if (!verdict.ok) return c.json({ success: false, error: verdict.error }, verdict.status);
      // Send Ctrl+C to interrupt any running process, then the command
      terminalManager.write(sessionId, '\x03');
      // Small delay for Ctrl+C to process
      await new Promise(r => setTimeout(r, 200));
    } else {
      // Create a new terminal session
      const userId = c.get('userId') ?? undefined;
      sessionId = terminalManager.createSession(agentId, {
        cwd: cwd || undefined,
        source: 'preview-auto-start',
        userId,
      });
      // Emit instance:created so the UI picks it up
      const eventBus = deps.eventBus;
      if (eventBus) {
        const newSession = terminalManager.getSession(sessionId);
        eventBus.emit('instance:created', agentId, {
          instanceId: sessionId,
          modalityType: 'terminal',
          label: newSession?.label ?? 'terminal_unknown',
          state: {},
        });
      }
      // Wait for shell to initialize
      await new Promise(r => setTimeout(r, 500));
    }

    // Replace newlines with \r so each line is "Enter"-ed in the PTY
    // (readline in raw mode treats \r as accept-line, not \n)
    const sanitized = command.replace(/\r?\n/g, '\r');
    terminalManager.write(sessionId, sanitized + '\r');
    return c.json({ success: true, sessionId });
  });

  return api;
}
