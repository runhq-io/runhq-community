/**
 * Claude Code conversation routes — discovery and handoff.
 *
 * A conversation with Claude Code is a file the CLI owns; a terminal running
 * `claude` and the chat surface are two ways to attach to it, one at a time.
 * These routes are what lets the chat surface find a conversation it did not
 * start and move it between the two surfaces safely:
 *
 *   GET  /agents/:id/claude/sessions   every conversation in the channel's
 *                                      directory, with who holds it now
 *   POST /agents/:id/claude/takeover   terminal → chat: stop the TUI, attach a
 *                                      process to its conversation
 *   POST /agents/:id/claude/release    chat → terminal: close the process,
 *                                      resume the conversation in the shell
 *
 * The working directory is resolved server-side from the channel, never taken
 * from the request — a client-supplied cwd would turn this into a way to read
 * any transcript on the box. A conversation's *history* is not served here: it
 * is seeded into the session's replay buffer when a process or mirror attaches
 * (see `instances.ts`), so the client renders one ordered stream.
 */

import { Hono, type Context } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { ClaudeSessionCatalog, confinedClaudeCatalog } from '../../services/claudeSessions/ClaudeSessionCatalog.js';
import {
  backingJobFor,
  coderChatPlacement,
  jobSessionName,
  terminalCoderPlacement,
  resolveClaudeCwd,
} from '../../services/claudeSessions/resolveClaudeCwd.js';
import { isValidSessionId } from '../../services/claudeSessions/transcriptPaths.js';
import { releaseToTerminal, takeOverTerminal, TakeoverError, type TakeoverDeps } from '../../services/claudeSessions/terminalTakeover.js';
import { takeoverTerminals, terminalClaudeHolders } from '../../services/claudeSessions/terminalAdapters.js';
import { ClaudeSessionBusyError } from '../../services/ClaudeCodeSessionManager.js';
import { isClaudeEffortLevel, isClaudePermissionMode } from '../../services/claudeSessions/sessionSettings.js';
import { takeOverTerminalCodex, type CodexTakeoverDeps } from '../../services/codexSessions/codexTerminalTakeover.js';
import { codexInstanceOf } from './instances.js';
import { isCodexEffortLevel, isCodexSandboxMode } from '@runhq/server-protocol';
import { ownerSignInGate, registerClaudeLoginRoutes, registerCodexLoginRoutes } from './coderLogin.js';
import type { CoderConfinement } from '../../services/coderSandbox.js';

/** HTTP status for each way a handoff can be refused. */
const TAKEOVER_STATUS: Record<TakeoverError['code'], 400 | 403 | 404 | 409 | 500> = {
  TERMINAL_NOT_FOUND: 404,
  CLAUDE_UNIDENTIFIED: 409,
  NO_CONVERSATION: 400,
  STOP_FAILED: 500,
  TERMINAL_BUSY: 409,
  CLAUDE_CHAT_UNAVAILABLE: 403,
};

export function createClaudeSessionRoutes(
  deps: RouteDeps,
  catalog: ClaudeSessionCatalog = new ClaudeSessionCatalog(),
  takeoverOverrides: Partial<TakeoverDeps> = {},
): Hono<{ Variables: Variables }> {
  const { config, roleService, claudeCodeManager, terminalManager, eventBus, claudeLoginService, codexLoginService } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireAgentPermission } = createPermissionHelpers(config, roleService);

  const cwdFor = (agentId: string) => resolveClaudeCwd(deps, agentId);

  /** The reason this channel has no chat at all, as a response — or null to proceed. */
  const gate = (c: Context<{ Variables: Variables }>, agentId: string, permission: 'view_agent' | 'interact_agent' | 'manage_agent') => {
    const denied = requireAgentPermission(c, agentId, permission);
    if (denied) return c.json({ success: false, error: denied }, 403);
    if (!config.flags.CLAUDE_CODE_TAB) {
      return c.json({ success: false, error: 'Claude Code chat is not enabled on this server' }, 403);
    }
    return null;
  };

  /**
   * Every Claude Code conversation available in this channel's working
   * directory, newest first — whether it was started here, in a terminal tab,
   * or on another device — and who holds each one right now.
   */
  api.get('/agents/:id/claude/sessions', async (c) => {
    const agentId = c.req.param('id');
    const refused = gate(c, agentId, 'view_agent');
    if (refused) return refused;

    // A channel with no chat surface has no conversations to offer either.
    const placement = coderChatPlacement(deps, agentId);
    if ('unavailable' in placement) {
      return c.json({ success: true, cwd: null, sessions: [], unavailable: true, jobSessionName: null });
    }

    const cwd = cwdFor(agentId);
    // A confined channel's conversations are in its coder HOME — the ones its
    // terminal and its chat both write.
    const sessions = await catalogFor(placement.confinement).list(cwd);
    const jobName = jobSessionName(backingJobFor(deps, agentId));

    // A conversation with a live writer cannot be attached to twice. The
    // writer is either a chat process this server spawned, or a `claude` in
    // one of the channel's terminals — the client is told which, so it can
    // offer "watch" or "take over" instead of an attach that would only 409.
    const terminalHolders = new Map(
      terminalClaudeHolders(terminalManager, agentId).map((h) => [h.claude.claudeSessionId, h.terminalId]),
    );
    const withLiveness = sessions.map((session) => ({
      ...session,
      liveInstanceId: claudeCodeManager?.liveInstanceFor(cwd, session.sessionId) ?? null,
      liveTerminalId: terminalHolders.get(session.sessionId) ?? null,
      isJobConversation: jobName !== null && session.name === jobName,
    }));

    return c.json({ success: true, cwd, sessions: withLiveness, jobSessionName: jobName });
  });

  /** The catalog of the conversations a channel's coder can resume: the account's, or a confined coder's own. */
  const catalogFor = (confinement: CoderConfinement | null): ClaudeSessionCatalog =>
    confinement ? confinedClaudeCatalog(confinement) : catalog;

  /** A take-over's chat runs where the terminal's own coder ran — by the terminal's job. */
  const placementOf = (terminal: { agentId: string; jobId?: string | null }) =>
    terminalCoderPlacement({ ...deps, jobs: deps.jobService }, terminal);

  const takeoverDeps = (): TakeoverDeps | null => {
    if (!claudeCodeManager) return null;
    return {
      claudeCodeManager,
      catalog,
      placementOf,
      terminals: takeoverTerminals(terminalManager),
      ...takeoverOverrides,
    };
  };

  const codexTakeoverDeps = (): CodexTakeoverDeps | null => {
    const { codexChatManager, codexSessions, jobService } = deps;
    if (!codexChatManager) return null;
    return {
      codexChatManager,
      terminals: takeoverTerminals(terminalManager),
      placementOf,
      jobOf: (terminalId, cwd) => {
        const jobId = terminalManager?.getSession(terminalId)?.jobId;
        const job = jobId ? jobService?.get(jobId) : null;
        if (!job) return null;
        const taskId = job.todoId ?? job.id;
        return {
          jobId: job.id,
          threadId: codexSessions?.resolve(taskId, cwd) ?? null,
          pin: (threadId) => { codexSessions?.pin(taskId, threadId); },
        };
      },
      ...takeoverOverrides,
    };
  };

  /**
   * terminal → chat. Stops the coder running in `terminalId` (if any), then
   * attaches a chat to its conversation, bound to that terminal. When the
   * terminal is at a prompt, `claudeSessionId` names the conversation to
   * attach — what a mirror was watching, or the job's own session.
   *
   * `coder: 'codex'` does the same for a `codex` TUI: `claudeSessionId` is
   * then the thread, and the chat continues it in its own `codex app-server`.
   */
  api.post('/agents/:id/claude/takeover', async (c) => {
    const agentId = c.req.param('id');
    const refused = gate(c, agentId, 'interact_agent');
    if (refused) return refused;
    // Where the chat runs is the take-over's own decision, by the TERMINAL's
    // job (a channel can hold several) — see placementOf above.

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const terminalId = typeof body.terminalId === 'string' ? body.terminalId : '';
    if (!terminalId) return c.json({ success: false, error: 'terminalId is required' }, 400);
    if (body.claudeSessionId !== undefined && !isValidSessionId(body.claudeSessionId)) {
      return c.json({ success: false, error: 'Invalid claudeSessionId' }, 400);
    }

    if (body.coder === 'codex') {
      const cd = codexTakeoverDeps();
      if (!cd) return c.json({ success: false, error: 'Codex chat not available' }, 503);
      try {
        const result = await takeOverTerminalCodex(cd, {
          agentId,
          terminalId,
          threadId: typeof body.claudeSessionId === 'string' ? body.claudeSessionId : undefined,
          sandbox: isCodexSandboxMode(body.permissionMode) ? body.permissionMode : undefined,
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
          effort: isCodexEffortLevel(body.effort) ? body.effort : undefined,
        });
        for (const retired of result.retiredMirrors) eventBus?.emit('instance:closed', agentId, retired);
        const session = cd.codexChatManager.getSession(result.instanceId);
        if (session) eventBus?.emit('instance:created', agentId, codexInstanceOf(session));
        terminalManager?.probeNow();
        return c.json({ success: true, modalityType: 'claude-code', coder: 'codex', ...result });
      } catch (err) {
        if (err instanceof TakeoverError) {
          return c.json({ success: false, error: err.message, code: err.code }, TAKEOVER_STATUS[err.code]);
        }
        return c.json({ success: false, error: String(err) }, 500);
      }
    }

    const td = takeoverDeps();
    if (!td) return c.json({ success: false, error: 'Claude Code not available' }, 503);

    try {
      const result = await takeOverTerminal(td, {
        agentId,
        terminalId,
        claudeSessionId: typeof body.claudeSessionId === 'string' ? body.claudeSessionId : undefined,
        permissionMode: isClaudePermissionMode(body.permissionMode) ? body.permissionMode : undefined,
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        effort: isClaudeEffortLevel(body.effort) ? body.effort : undefined,
      });
      // Mirrors of this conversation are superseded; every device watching one
      // has to drop it, not just the client that asked for the take-over.
      for (const retired of result.retiredMirrors) eventBus?.emit('instance:closed', agentId, retired);
      eventBus?.emit('instance:created', agentId, {
        instanceId: result.instanceId,
        modalityType: 'claude-code',
        label: 'Claude Code',
        state: { cwd: result.cwd, claudeSessionId: result.claudeSessionId, resumed: result.resumed, kind: 'process', terminalId },
      });
      // The terminal's activity just changed under it; say so now rather than
      // on the next probe tick.
      terminalManager?.probeNow();
      return c.json({ success: true, modalityType: 'claude-code', ...result });
    } catch (err) {
      if (err instanceof TakeoverError) {
        return c.json({ success: false, error: err.message, code: err.code }, TAKEOVER_STATUS[err.code]);
      }
      if (err instanceof ClaudeSessionBusyError) {
        return c.json(
          { success: false, error: 'This conversation is already open in another chat', code: 'CLAUDE_SESSION_BUSY', conflictInstanceId: err.instanceId },
          409,
        );
      }
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  /**
   * chat → terminal. Closes the chat process (awaited: the transcript must be
   * free first), then types `claude --resume <id>` into the terminal the chat
   * was opened from. Reports `terminalId: null` when that terminal is gone, so
   * the client can open a new one and run `resumeCommand` itself.
   */
  api.post('/agents/:id/claude/release', async (c) => {
    const agentId = c.req.param('id');
    const refused = gate(c, agentId, 'interact_agent');
    if (refused) return refused;
    const td = takeoverDeps();
    if (!td) return c.json({ success: false, error: 'Claude Code not available' }, 503);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId : '';
    if (!instanceId) return c.json({ success: false, error: 'instanceId is required' }, 400);

    try {
      const result = await releaseToTerminal(td, { agentId, instanceId });
      eventBus?.emit('instance:closed', agentId, instanceId);
      terminalManager?.probeNow();
      return c.json({ success: true, ...result });
    } catch (err) {
      if (err instanceof TakeoverError) {
        return c.json({ success: false, error: err.message, code: err.code }, TAKEOVER_STATUS[err.code]);
      }
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // -------------------------------------------------------------------------
  // Signing the workspace in to its coders from the chat — `claude auth
  // login` / `codex login --device-auth` behind the chat's account panel
  // (handlers: coderLogin.ts). Gated on manage_agent for the channel: the
  // login binds the whole workspace (one HOME) to an account. It runs on the
  // server, never in a job's sandbox — and a confined coder reads that same
  // login (its credentials are the account's, overlaid read-only), so a
  // confined job's chat signs in here like any other.
  // -------------------------------------------------------------------------

  const loginGate = (c: Context<{ Variables: Variables }>) => {
    const agentId = c.req.param('id') ?? '';
    const refused = gate(c, agentId, 'manage_agent');
    if (refused) return refused;
    const placement = coderChatPlacement(deps, agentId);
    if ('unavailable' in placement) return c.json({ success: false, error: placement.unavailable, code: 'CLAUDE_CHAT_UNAVAILABLE' }, 403);
    return null;
  };
  const signInChangeGate = ownerSignInGate(deps);
  registerClaudeLoginRoutes(api, '/agents/:id/claude', loginGate, claudeLoginService, signInChangeGate);
  registerCodexLoginRoutes(api, '/agents/:id/codex', loginGate, codexLoginService, signInChangeGate);

  return api;
}
