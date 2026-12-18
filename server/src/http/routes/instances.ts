import { Hono } from 'hono';
import * as fs from 'fs';
import * as path from 'path';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { resolveAgentLaunch } from '../../services/agentLaunch.js';
import { ClaudeSessionBusyError } from '../../services/ClaudeCodeSessionManager.js';
import { resolveClaudeCwd, coderChatPlacement } from '../../services/claudeSessions/resolveClaudeCwd.js';
import { isValidSessionId } from '../../services/claudeSessions/transcriptPaths.js';
import { ClaudeSessionCatalog, confinedClaudeCatalog } from '../../services/claudeSessions/ClaudeSessionCatalog.js';
import { continuingPermissionMode } from '../../services/claudeSessions/conversationModes.js';
import { deriveJobClaudeLaunchSpec } from '../../services/claudeSessions/jobClaudeLaunchSpec.js';
import { terminalClaudeHolders, terminalCodexHolders } from '../../services/claudeSessions/terminalAdapters.js';
import { jobCoderTerminal } from '../../workflow/coderTerminal.js';
import { isClaudeEffortLevel, isClaudePermissionMode } from '../../services/claudeSessions/sessionSettings.js';
import { isCodexEffortLevel, isCodexSandboxMode } from '@runhq/server-protocol';

/**
 * Budget for the conversation history seeded into a resumed chat session.
 *
 * Smaller than the catalog's own default on purpose: this payload crosses the
 * WebSocket to a phone on every connect, and a few hundred KB of recent
 * conversation is what a person actually scrolls. Older turns stay in Claude's
 * context either way — only the rendering is trimmed, and the client says so.
 */
const RESUME_HISTORY_BUDGET_BYTES = 600_000;
import type { TerminalSessionManager, TerminalSession } from '../../services/TerminalSessionManager.js';
import type { ClaudeSessionInfo } from '../../services/ClaudeCodeSessionManager.js';
import type { CodexSessionInfo } from '../../services/codexSessions/CodexChatSessionManager.js';

/** A terminal as the instances list describes it — the shape `/api/init` repeats. */
export interface TerminalInstanceShape {
  instanceId: string;
  modalityType: 'terminal';
  label: string;
  commandId?: string;
  createdAt: number;
  lastActivityAt: number;
  state: Record<string, unknown>;
}

/** A Claude Code (stream-json) chat as the instances list describes it. */
/**
 * A coder chat session — the `claude-code` modality, historically named
 * after its first backend. `state.coder` says which CLI is behind it; the
 * Formatted view renders either.
 */
export interface ClaudeInstanceShape {
  instanceId: string;
  modalityType: 'claude-code';
  label: string;
  createdAt: number;
  lastActivityAt: number;
  state: { cwd: string; claudeSessionId: string; resumed: boolean; kind: ClaudeSessionInfo['kind']; terminalId: string | null; coder: 'claude' | 'codex' };
}

export function terminalInstanceOf(
  terminalManager: TerminalSessionManager,
  terminal: TerminalSession,
): TerminalInstanceShape {
  return {
    instanceId: terminal.id,
    modalityType: 'terminal',
    label: terminal.label,
    commandId: terminal.commandId,
    createdAt: terminal.createdAt,
    lastActivityAt: terminal.lastActivityAt,
    state: (terminalManager.getState(terminal.id) ?? {}) as Record<string, unknown>,
  };
}

export function claudeInstanceOf(s: ClaudeSessionInfo): ClaudeInstanceShape {
  return {
    instanceId: s.id,
    modalityType: 'claude-code',
    label: s.label,
    createdAt: s.createdAt,
    lastActivityAt: s.lastActivityAt,
    // `claudeSessionId` is the portable conversation id — it is what lets
    // a client offer "continue this in a terminal". `terminalId` binds the
    // session to the terminal pane it was opened from, so a reload lands
    // that pane back in chat view.
    state: { cwd: s.cwd, claudeSessionId: s.claudeSessionId, resumed: s.resumed, kind: s.kind, terminalId: s.terminalId, coder: 'claude' },
  };
}

/** The Codex chat session in the same instance shape. `claudeSessionId` carries the thread id ('' until codex names one). */
export function codexInstanceOf(s: CodexSessionInfo): ClaudeInstanceShape {
  return {
    instanceId: s.id,
    modalityType: 'claude-code',
    label: s.label,
    createdAt: s.createdAt,
    lastActivityAt: s.lastActivityAt,
    state: { cwd: s.cwd, claudeSessionId: s.claudeSessionId, resumed: s.resumed, kind: s.kind, terminalId: s.terminalId, coder: 'codex' },
  };
}

export function createInstanceRoutes(
  deps: RouteDeps,
  claudeSessionCatalog: ClaudeSessionCatalog = new ClaudeSessionCatalog(),
): Hono<{ Variables: Variables }> {
  const { terminalManager, claudeCodeManager, codexChatManager, channelService, projectService, jobService, eventBus, config, roleService } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireAgentPermission } = createPermissionHelpers(config, roleService);

  // =========================================================================
  // Instance Management (Terminal / Claude Code / Codex instances)
  // =========================================================================

  // List all instances for an agent
  api.get('/agents/:id/instances', (c) => {
    const agentId = c.req.param('id');

    // Require at least view_agent to list instances
    const denied = requireAgentPermission(c, agentId, 'view_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const instances: any[] = [];


    // Get terminal instances
    if (terminalManager) {
      for (const terminal of terminalManager.getSessionsForAgent(agentId)) {
        instances.push(terminalInstanceOf(terminalManager, terminal));
      }
    }

    // Get Claude Code (stream-json) instances
    if (claudeCodeManager && config.flags.CLAUDE_CODE_TAB) {
      for (const s of claudeCodeManager.getSessionsForAgent(agentId)) {
        instances.push(claudeInstanceOf(s));
      }
    }
    // …and the Codex chat sessions, in the same shape.
    if (codexChatManager && config.flags.CLAUDE_CODE_TAB) {
      for (const s of codexChatManager.getSessionsForAgent(agentId)) {
        instances.push(codexInstanceOf(s));
      }
    }

    // Which of these terminals the job's agent works in, and which coder it
    // runs — a job-level fact from the workflow, addressed by session LABEL
    // (the identity the engine itself resolves terminals by). The "view this
    // job's agent conversation" control lives on that pane and no other.
    // Archived jobs count: the workflow is the same either way, and a pane
    // opened on an archived job keeps this answer through Unarchive/Resume —
    // nothing re-reads it — so a null here hid the switch until a reload.
    const backingJob = jobService?.listByChannel(agentId, { includeArchived: true })?.[0];
    const coderTerminal = backingJob ? jobCoderTerminal(deps, backingJob.id) : null;

    const terminalCount = instances.filter((i: any) => i.modalityType === 'terminal').length;
    console.log(`[Instances] GET /agents/${agentId}/instances → ${instances.length} instances (${terminalCount} terminals)${terminalCount > 0 ? ': ' + instances.filter((i: any) => i.modalityType === 'terminal').map((i: any) => i.instanceId).join(', ') : ''}`);
    return c.json({ success: true, instances, coderTerminal });
  });

  // Create a new instance
  api.post('/agents/:id/instances', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const { modalityType, params } = body;

    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (modalityType === 'terminal') {
      if (!terminalManager) {
        return c.json({ success: false, error: 'Terminal not available' }, 503);
      }
      try {
        const flyInstanceHeader = c.req.header('fly-force-instance-id');
        const machineId = process.env.FLY_MACHINE_ID || 'local';

        // What this agent's terminals run (a private job: only what it was created with — services/agentLaunch.ts).
        const launch = resolveAgentLaunch(agentId, { channelService, jobService, projectService, jobPrivacy: deps.jobPrivacy });
        const { project, agentConfig: agentCfg } = launch;
        const activeJob = launch.backingJob ?? undefined;

        const agentPath = path.resolve(config.dataDir, 'sessions', agentId);
        if (!fs.existsSync(agentPath)) {
          fs.mkdirSync(agentPath, { recursive: true });
        }
        const defaultCwd = params?.cwd || project?.startingFolder || agentCfg?.startingFolder || agentPath;

        // ---------------------------------------------------------------
        // Reconcile path: ensure one session per configured preview command.
        // Triggered by ensureOne (default BrowserView auto-create) OR explicit
        // reconcile=true. Returns the first session for backward compatibility
        // with callers expecting a single instanceId.
        // ---------------------------------------------------------------
        const shouldReconcile = params?.reconcile === true || params?.ensureOne === true;

        if (shouldReconcile) {
          // A project workspace's terminal definitions live in `project.tabs`
          // (post preview→tabs migration), NOT in the files-channel owner's
          // agentConfig (which is empty). Prefer the project's tab terminals;
          // fall back to the channel-backed previewStartCommands path for
          // legacy preview channels with no backing project tabs. The tab id
          // is preserved as the commandId so the client's tab→session binding
          // (`session.commandId === tab.id`) matches.
          // Slot mode: the preview slot owns these processes. Spawn nothing,
          // legacy fallbacks included — see slotOwnsProcesses.
          const commandsToSpawn = launch.reconcileCommands;

          // No commands configured at all — ensureOne falls back to "any
          // existing terminal, else create one blank session".
          if (commandsToSpawn.length === 0) {
            if (params?.ensureOne) {
              const existing = terminalManager.getSessionsForAgent(agentId);
              if (existing.length > 0) {
                return c.json({
                  success: true,
                  instanceId: existing[0].id,
                  modalityType: 'terminal',
                });
              }
            }
            const sessionId = terminalManager.createSession(agentId, {
              cwd: defaultCwd,
              cols: params?.cols,
              rows: params?.rows,
              jobId: activeJob?.id,
              source: 'http:instance-create',
            });
            const session = terminalManager.getSession(sessionId);
            const instance = {
              instanceId: sessionId,
              modalityType: 'terminal',
              label: session?.label ?? 'terminal_unknown',
              commandId: undefined as string | undefined,
              createdAt: session?.createdAt || Date.now(),
              lastActivityAt: session?.lastActivityAt || Date.now(),
              state: { cwd: session?.cwd || agentPath },
            };
            eventBus?.emit('instance:created', agentId, instance);
            return c.json({ success: true, instanceId: sessionId, modalityType: 'terminal' });
          }

          // Commands configured (real multi-command OR legacy startingCommand
          // synthesized). Reconcile — spawn only missing commandIds.
          const existingAll = terminalManager.getSessionsForAgent(agentId);
          const byCommandId = new Map<string, string>();
          for (const s of existingAll) {
            if (s.commandId) byCommandId.set(s.commandId, s.id);
          }

          const createdIds: string[] = [];
          for (const cmd of commandsToSpawn) {
            if (byCommandId.has(cmd.id)) continue;
            const sessionId = terminalManager.createSession(agentId, {
              cwd: defaultCwd,
              cols: params?.cols,
              rows: params?.rows,
              jobId: activeJob?.id,
              source: 'http:instance-create',
              label: cmd.name,
              commandId: cmd.id,
            });
            setTimeout(() => {
              if (!terminalManager.hasSession(sessionId)) return;
              terminalManager.write(sessionId, cmd.command.replace(/\r?\n/g, '\r') + '\r');
            }, 500);
            const session = terminalManager.getSession(sessionId);
            const instance = {
              instanceId: sessionId,
              modalityType: 'terminal',
              label: session?.label ?? cmd.name ?? 'terminal_unknown',
              commandId: cmd.id,
              createdAt: session?.createdAt || Date.now(),
              lastActivityAt: session?.lastActivityAt || Date.now(),
              state: { cwd: session?.cwd || agentPath },
            };
            eventBus?.emit('instance:created', agentId, instance);
            createdIds.push(sessionId);
          }

          // Return a session id for the first command (pre-existing or just
          // spawned). Loop invariant guarantees it exists.
          const primaryInstanceId = byCommandId.get(commandsToSpawn[0].id) ?? createdIds[0];
          return c.json({
            success: true,
            instanceId: primaryInstanceId,
            modalityType: 'terminal',
          });
        }

        // ---------------------------------------------------------------
        // Non-reconcile path: create a single blank terminal (e.g. user
        // clicked "+ New terminal"). No commandId, no start command.
        // ---------------------------------------------------------------
        const sessionId = terminalManager.createSession(agentId, {
          cwd: defaultCwd,
          cols: params?.cols,
          rows: params?.rows,
          jobId: activeJob?.id,
          source: 'http:instance-create',
        });

        console.log(`[HTTP] Terminal instance created`, {
          sessionId,
          agentId,
          machineId,
          flyInstanceHeader,
          totalSessions: terminalManager.getSessionCount(),
        });

        const session = terminalManager.getSession(sessionId);
        const instance = {
          instanceId: sessionId,
          modalityType: 'terminal',
          label: session?.label ?? 'terminal_unknown',
          commandId: undefined as string | undefined,
          createdAt: session?.createdAt || Date.now(),
          lastActivityAt: session?.lastActivityAt || Date.now(),
          state: { cwd: session?.cwd || agentPath },
        };
        eventBus?.emit('instance:created', agentId, instance);

        return c.json({
          success: true,
          instanceId: sessionId,
          modalityType: 'terminal',
        });
      } catch (err) {
        return c.json({ success: false, error: String(err) }, 500);
      }
    }

    if (modalityType === 'claude-code') {
      if (!config.flags.CLAUDE_CODE_TAB) {
        return c.json({ success: false, error: 'Claude Code tab is not enabled on this server' }, 403);
      }
      // The Codex backend of the same coder chat: `coder: 'codex'` on the
      // request. One `codex app-server` running the job's thread, bound to the
      // coder terminal like a Claude process would be. `resumeSessionId` is
      // the thread to resume; `resumeJob` asks for the job's own pinned
      // thread (the one the PTY kickoff would resume) when there is one.
      // `mirrorTerminalId` watches the thread a terminal's `codex` TUI is on.
      if (params?.coder === 'codex') {
        if (!codexChatManager) return c.json({ success: false, error: 'Codex chat not available' }, 503);
        const resumeThreadId = params?.resumeSessionId;
        if (resumeThreadId !== undefined && !isValidSessionId(resumeThreadId)) {
          return c.json({ success: false, error: 'Invalid resumeSessionId' }, 400);
        }
        const mirrorTerminalId = typeof params?.mirrorTerminalId === 'string' ? params.mirrorTerminalId : undefined;
        const terminalId = typeof params?.terminalId === 'string' ? params.terminalId : mirrorTerminalId;
        if (terminalId !== undefined) {
          const terminal = terminalManager?.getSession(terminalId);
          if (!terminal || terminal.agentId !== agentId) {
            return c.json({ success: false, error: 'Terminal not found', code: 'TERMINAL_NOT_FOUND' }, 404);
          }
        }
        const claudeDeps = { config, channelService, projectService, jobService, coderSandbox: deps.coderSandbox, jobEnv: deps.jobEnv };
        // The job this pane is for: the terminal's own, when the chat is opened
        // from a terminal pane — a channel can hold several jobs, each in its
        // own worktree, and the first by listing is neither the one whose pane
        // this is nor where its coder runs. A pane whose terminal has no job
        // has no job (not the channel's first); without a terminal, the
        // channel's backing job as for a Claude chat.
        const backingJob = terminalId
          ? (() => { const jobId = terminalManager?.getSession(terminalId)?.jobId; return jobId ? jobService?.get(jobId) ?? null : null; })()
          : jobService?.listByChannel(agentId)?.[0] ?? null;
        // Confined jobs' turns run in the job's sandbox, as its terminal does.
        const placement = coderChatPlacement(claudeDeps, agentId, backingJob);
        if ('unavailable' in placement) return c.json({ success: false, error: placement.unavailable, code: 'CLAUDE_CHAT_UNAVAILABLE' }, 403);
        const { confinement, env } = placement;
        const cwd = resolveClaudeCwd(claudeDeps, agentId, backingJob);

        // A mirror: watch the thread a terminal's `codex` is on, without
        // touching that process. The thread is the one the process itself
        // holds open — never a guess — and the mirror follows its rollout.
        if (mirrorTerminalId) {
          const state = terminalManager?.getState(mirrorTerminalId);
          if (!state?.codex) {
            return c.json(
              {
                success: false,
                error: state?.codexUnidentified
                  ? "Couldn't identify which conversation this terminal's codex is having"
                  : 'No Codex conversation is running in this terminal',
                code: state?.codexUnidentified ? 'CLAUDE_UNIDENTIFIED' : 'NO_CLAUDE_IN_TERMINAL',
              },
              409,
            );
          }
          const home = codexChatManager.locateThread(state.codex.threadId);
          if (!home) {
            return c.json({ success: false, error: 'No Codex conversation with that id on this server', code: 'CODEX_THREAD_NOT_FOUND' }, 404);
          }
          const mirrorCwd = state.codex.cwd ?? home.cwd ?? cwd;
          const instanceId = codexChatManager.createMirror(agentId, {
            cwd: mirrorCwd,
            threadId: state.codex.threadId,
            terminalId: mirrorTerminalId,
            rolloutFile: home.file,
          });
          eventBus?.emit('instance:created', agentId, codexInstanceOf(codexChatManager.getSession(instanceId)!));
          return c.json({
            success: true,
            instanceId,
            modalityType: 'claude-code',
            coder: 'codex',
            claudeSessionId: state.codex.threadId,
            cwd: mirrorCwd,
            kind: 'mirror',
            terminalId: mirrorTerminalId,
          });
        }

        if (params?.sandbox !== undefined && !isCodexSandboxMode(params.sandbox)) {
          return c.json({ success: false, error: 'Unknown sandbox mode' }, 400);
        }
        if (params?.effort !== undefined && !isCodexEffortLevel(params.effort)) {
          return c.json({ success: false, error: 'Unknown effort level' }, 400);
        }
        const sandbox = isCodexSandboxMode(params?.sandbox) ? params.sandbox : undefined;
        const effort = isCodexEffortLevel(params?.effort) ? params.effort : undefined;
        const model = typeof params?.model === 'string' && params.model.trim() ? params.model.trim() : undefined;

        // The job's own chat, opened from its terminal's pane. There is ONE
        // such session per job, and the job's launch sends the ticket into
        // it — so it is opened through the service that owns it. Minting one
        // here as well put two job-bound sessions side by side: the pane
        // showed an empty one while the ticket ran unseen in the other, or
        // the launch found the pane's and took it for a coder already at work.
        if (params?.resumeJob === true && backingJob && terminalId !== undefined) {
          const jobSessions = deps.jobCodexSessions;
          if (!jobSessions) return c.json({ success: false, error: 'Codex chat not available' }, 503);
          const taskId = backingJob.todoId ?? backingJob.id;
          const jobThread = jobSessions.jobThread(backingJob.id, taskId, cwd);
          // A thread a terminal's `codex` is writing: two writers on one rollout.
          const terminalHolder = jobThread ? terminalCodexHolders(terminalManager, agentId).find((h) => h.codex.threadId === jobThread.toLowerCase()) : undefined;
          if (terminalHolder) {
            return c.json({ success: false, error: 'This conversation is open in a terminal', code: 'CLAUDE_SESSION_BUSY', heldByTerminalId: terminalHolder.terminalId }, 409);
          }
          // …or one a chat that is not the job's session is writing.
          const held = jobThread ? codexChatManager.liveInstanceFor(cwd, jobThread) : undefined;
          if (held && held !== codexChatManager.liveForJob(backingJob.id)?.id) {
            return c.json({ success: false, error: 'This conversation is already open in another chat', code: 'CLAUDE_SESSION_BUSY', instanceId: held }, 409);
          }
          let opened: Awaited<ReturnType<typeof jobSessions.open>>;
          try {
            opened = await jobSessions.open({ jobId: backingJob.id, agentId, terminalId, taskId, cwd, sandbox, effort, model });
          } catch (err) {
            return c.json({ success: false, error: err instanceof Error ? err.message : String(err), code: 'CLAUDE_CHAT_UNAVAILABLE' }, 403);
          }
          if ('busy' in opened) {
            return c.json({ success: false, error: "This job's Codex conversation is open in another pane", code: 'CLAUDE_SESSION_BUSY', instanceId: opened.busy }, 409);
          }
          const session = codexChatManager.getSession(opened.instanceId)!;
          return c.json({
            success: true,
            instanceId: opened.instanceId,
            modalityType: 'claude-code',
            coder: 'codex',
            claudeSessionId: session.claudeSessionId,
            cwd: session.cwd,
            kind: 'process',
            terminalId,
          });
        }

        // A thread named by the caller is resumed only where it was had: the
        // rollout's recorded directory must be this channel's. Codex would
        // resume any thread on the machine by id; without this a caller with
        // access to channel B could read and continue channel A's thread.
        if (resumeThreadId !== undefined) {
          const home = codexChatManager.locateThread(resumeThreadId as string);
          if (!home) {
            return c.json({ success: false, error: 'No Codex conversation with that id on this server', code: 'CODEX_THREAD_NOT_FOUND' }, 404);
          }
          // A confined codex records the sandbox's name for the directory.
          const expectedCwd = confinement ? confinement.asSeen(cwd) : cwd;
          if (home.cwd === null || path.resolve(home.cwd) !== path.resolve(expectedCwd)) {
            return c.json({ success: false, error: 'That Codex conversation belongs to another folder', code: 'CODEX_THREAD_NOT_HERE' }, 403);
          }
        }
        const threadId = resumeThreadId as string | undefined;
        // A thread this manager already holds live cannot be attached twice.
        const held = threadId ? codexChatManager.liveInstanceFor(cwd, threadId) : undefined;
        if (held) {
          return c.json({ success: false, error: 'This conversation is already open in another chat', code: 'CLAUDE_SESSION_BUSY', instanceId: held }, 409);
        }
        // Nor can a thread a terminal's `codex` is writing: that would put two
        // writers on one rollout. The client offers to watch or take over.
        const terminalHolder = threadId ? terminalCodexHolders(terminalManager, agentId).find((h) => h.codex.threadId === threadId.toLowerCase()) : undefined;
        if (terminalHolder) {
          return c.json({ success: false, error: 'This conversation is open in a terminal', code: 'CLAUDE_SESSION_BUSY', heldByTerminalId: terminalHolder.terminalId }, 409);
        }
        // An ad-hoc chat: a thread named by the caller, or a fresh one. Not
        // the job's session — that one is opened above, through its owner.
        const instanceId = codexChatManager.createSession(agentId, {
          cwd,
          terminalId,
          resumeThreadId: threadId,
          sandbox,
          effort,
          model,
          env,
          confinement: confinement ?? undefined,
        });
        const session = codexChatManager.getSession(instanceId)!;
        const instance = codexInstanceOf(session);
        eventBus?.emit('instance:created', agentId, instance);
        return c.json({
          success: true,
          instanceId,
          modalityType: 'claude-code',
          coder: 'codex',
          claudeSessionId: session.claudeSessionId,
          cwd,
          kind: 'process',
          terminalId: terminalId ?? null,
        });
      }
      if (!claudeCodeManager) {
        return c.json({ success: false, error: 'Claude Code not available' }, 503);
      }
      // Resuming is how a conversation moves between surfaces, so the id has to
      // be a real session id — anything else is a client bug, not a new chat.
      const resumeSessionId = params?.resumeSessionId;
      if (resumeSessionId !== undefined && !isValidSessionId(resumeSessionId)) {
        return c.json({ success: false, error: 'Invalid resumeSessionId' }, 400);
      }
      // The terminal pane this chat belongs to (its view flips to the chat),
      // and — for a mirror — the terminal whose running `claude` to watch.
      const terminalId = typeof params?.terminalId === 'string' ? params.terminalId : undefined;
      // Spawn-time settings. Validated against the CLI's own option lists: an
      // unknown value kills the process at startup, which would read as a
      // login failure.
      if (params?.permissionMode !== undefined && !isClaudePermissionMode(params.permissionMode)) {
        return c.json({ success: false, error: 'Unknown permission mode' }, 400);
      }
      if (params?.effort !== undefined && !isClaudeEffortLevel(params.effort)) {
        return c.json({ success: false, error: 'Unknown effort level' }, 400);
      }
      const mirrorTerminalId = typeof params?.mirrorTerminalId === 'string' ? params.mirrorTerminalId : undefined;
      // The terminal must be THIS channel's, not merely exist. Terminal ids are
      // a process-wide counter that restarts with the server, so an id a client
      // remembered from before a restart can name another channel's terminal
      // now. Accepting it bound a chat — holding this job's own conversation —
      // to a pane this channel never renders: "already open in another chat
      // or terminal" for everyone, with nowhere to reach it.
      if (terminalId !== undefined) {
        const terminal = terminalManager?.getSession(terminalId);
        if (!terminal || terminal.agentId !== agentId) {
          return c.json({ success: false, error: 'Terminal not found', code: 'TERMINAL_NOT_FOUND' }, 404);
        }
      }

      const claudeDeps = { config, channelService, projectService, jobService, coderSandbox: deps.coderSandbox, jobEnv: deps.jobEnv };

      // The job's own chat, opened from its coder terminal's pane. A job has
      // ONE conversation — its id derived from the task — and the job's
      // launch sends the ticket into it, so the pane opens it through the
      // service that owns it: in the job's permission mode, with the job's
      // environment and sandbox, resumed if the CLI holds it and started if
      // not. Minting a fresh conversation here instead gave a job pane a chat
      // in the CLI's default mode, where every edit asks for an approval this
      // chat has no way to give.
      const paneJobId = params?.resumeJob === true && terminalId !== undefined ? terminalManager?.getSession(terminalId)?.jobId : undefined;
      const paneJob = paneJobId ? jobService?.get(paneJobId) ?? null : null;
      if (paneJob && terminalId !== undefined) {
        const jobSessions = deps.jobClaudeSessions;
        if (!jobSessions) return c.json({ success: false, error: 'Claude Code chat not available' }, 503);
        const placement = coderChatPlacement(claudeDeps, agentId, paneJob);
        if ('unavailable' in placement) {
          return c.json({ success: false, error: placement.unavailable, code: 'CLAUDE_CHAT_UNAVAILABLE' }, 403);
        }
        const spec = deriveJobClaudeLaunchSpec({
          taskId: paneJob.todoId ?? paneJob.id,
          cwd: resolveClaudeCwd(claudeDeps, agentId, paneJob),
          prompt: '',
          model: typeof params?.model === 'string' && params.model.trim() ? params.model.trim() : undefined,
          effort: isClaudeEffortLevel(params?.effort) ? params.effort : undefined,
        });
        if (isClaudePermissionMode(params?.permissionMode)) spec.permissionMode = params.permissionMode;
        // A conversation a terminal's `claude` is writing has a writer already.
        const terminalHolder = terminalClaudeHolders(terminalManager, agentId).find((h) => h.claude.claudeSessionId === spec.claudeSessionId);
        if (terminalHolder) {
          return c.json({ success: false, error: 'This conversation is open in a terminal', code: 'CLAUDE_SESSION_BUSY', heldByTerminalId: terminalHolder.terminalId }, 409);
        }
        let opened: Awaited<ReturnType<typeof jobSessions.open>>;
        try {
          opened = await jobSessions.open({ jobId: paneJob.id, agentId, terminalId, spec });
        } catch (err) {
          if (err instanceof ClaudeSessionBusyError) {
            return c.json({ success: false, error: 'This conversation is already open in another chat', code: 'CLAUDE_SESSION_BUSY', conflictInstanceId: err.instanceId }, 409);
          }
          return c.json({ success: false, error: err instanceof Error ? err.message : String(err) }, 500);
        }
        if ('busy' in opened) {
          return c.json({ success: false, error: "This job's conversation is open in another pane", code: 'CLAUDE_SESSION_BUSY', conflictInstanceId: opened.busy }, 409);
        }
        const session = claudeCodeManager.getSession(opened.instanceId);
        return c.json({
          success: true,
          instanceId: opened.instanceId,
          modalityType: 'claude-code',
          coder: 'claude',
          claudeSessionId: spec.claudeSessionId,
          cwd: session?.cwd ?? spec.cwd,
          kind: 'process',
          terminalId,
        });
      }

      // A confined job's coder is sandboxed and given its own HOME; its chat
      // process runs in that same sandbox, and its conversations are read
      // from that HOME — the terminal's own, so both list the same ones.
      const placement = coderChatPlacement(claudeDeps, agentId);
      if ('unavailable' in placement) {
        return c.json({ success: false, error: placement.unavailable, code: 'CLAUDE_CHAT_UNAVAILABLE' }, 403);
      }
      const { confinement, env, callSource } = placement;
      const catalog = confinement ? confinedClaudeCatalog(confinement) : claudeSessionCatalog;

      // The working directory is resolved server-side, never taken from the
      // request: it decides which conversation `--resume` opens and where the
      // process can write. For a job that is the job's own worktree, so the
      // chat and the job's terminals are looking at the same place.
      const cwd = resolveClaudeCwd(claudeDeps, agentId);

      // A mirror: watch the conversation a terminal's `claude` is having,
      // without touching that process. The conversation is whichever one the
      // process itself reports — never a guess — and the mirror follows its
      // transcript from where the seeded history ends.
      if (mirrorTerminalId) {
        const terminal = terminalManager?.getSession(mirrorTerminalId);
        if (!terminal || terminal.agentId !== agentId) {
          return c.json({ success: false, error: 'Terminal not found', code: 'TERMINAL_NOT_FOUND' }, 404);
        }
        const state = terminalManager?.getState(mirrorTerminalId);
        if (!state?.claude) {
          return c.json(
            {
              success: false,
              error: state?.claudeUnidentified
                ? "Couldn't identify which conversation this terminal's claude is having"
                : 'No Claude Code conversation is running in this terminal',
              code: state?.claudeUnidentified ? 'CLAUDE_UNIDENTIFIED' : 'NO_CLAUDE_IN_TERMINAL',
            },
            409,
          );
        }
        const mirrorCwd = state.claude.cwd ?? cwd;
        const history = await catalog
          .transcript(mirrorCwd, state.claude.claudeSessionId, { maxBytes: RESUME_HISTORY_BUDGET_BYTES })
          .catch(() => null);
        const instanceId = claudeCodeManager.createMirror(agentId, {
          cwd: mirrorCwd,
          claudeSessionId: state.claude.claudeSessionId,
          terminalId: mirrorTerminalId,
          transcriptFile: catalog.fileFor(mirrorCwd, state.claude.claudeSessionId),
          seedEvents: history?.events ?? [],
          seedTrimmed: history?.trimmed ?? false,
          inFlight: history?.inFlight ?? false,
          seedOffset: history?.readTo ?? 0,
        });
        const instance = {
          instanceId,
          modalityType: 'claude-code',
          label: 'Claude Code',
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
          state: { cwd: mirrorCwd, claudeSessionId: state.claude.claudeSessionId, resumed: true, kind: 'mirror', terminalId: mirrorTerminalId, coder: 'claude' },
        };
        eventBus?.emit('instance:created', agentId, instance);
        return c.json({
          success: true,
          instanceId,
          modalityType: 'claude-code',
          coder: 'claude',
          claudeSessionId: state.claude.claudeSessionId,
          cwd: mirrorCwd,
          kind: 'mirror',
          terminalId: mirrorTerminalId,
        });
      }

      // A conversation a terminal's `claude` is driving has a writer already.
      // Attaching a process would put two on one transcript, so it is refused
      // with the terminal named — the client offers to watch or take over.
      if (resumeSessionId) {
        const holder = terminalClaudeHolders(terminalManager, agentId).find((h) => h.claude.claudeSessionId === resumeSessionId);
        if (holder) {
          return c.json(
            {
              success: false,
              error: 'This conversation is open in a terminal',
              code: 'CLAUDE_SESSION_BUSY',
              heldByTerminalId: holder.terminalId,
            },
            409,
          );
        }
      }

      // Resuming means picking a conversation up mid-flight, so the history is
      // read here and seeded into the session's replay buffer. The client then
      // has exactly one ordered stream — history then live — instead of two
      // sources it would have to merge (and would double-render).
      let history: Awaited<ReturnType<ClaudeSessionCatalog['transcript']>> = null;
      if (resumeSessionId) {
        history = await catalog
          .transcript(cwd, resumeSessionId, { maxBytes: RESUME_HISTORY_BUDGET_BYTES })
          .catch(() => null);
      }

      // `--resume` does not restore the permission mode — a flagless resume
      // comes back in the user's default. Every re-attach that names no mode
      // (the pane re-opening a job's conversation after a restart, a switch
      // back from the terminal) continues in the mode the conversation was
      // running under: the one RunHQ last ran it in, or a newer one on file.
      const continuing = resumeSessionId
        ? continuingPermissionMode(claudeCodeManager.recordedPermissionMode(resumeSessionId), history?.settings)
        : null;
      const inheritedMode = isClaudePermissionMode(continuing) ? continuing : undefined;

      try {
        const instanceId = claudeCodeManager.createSession(agentId, {
          callSource,
          cwd,
          resumeSessionId,
          terminalId,
          // An empty array still emits the history marker, which is what tells
          // the client "this conversation simply had nothing in it yet".
          seedEvents: resumeSessionId ? (history?.events ?? []) : undefined,
          seedTrimmed: history?.trimmed ?? false,
          refusedForSignIn: history?.refusedForSignIn,
          heldForUsageLimit: history?.refusedForUsageLimit,
          permissionMode: isClaudePermissionMode(params?.permissionMode) ? params.permissionMode : inheritedMode,
          model: typeof params?.model === 'string' && params.model.trim() ? params.model.trim() : undefined,
          effort: isClaudeEffortLevel(params?.effort) ? params.effort : undefined,
          // The channel's job's env: this is how a job's conversation comes
          // back after a restart or an effort change, and its coder still has
          // to be the job's for `runhq ready-for-review`.
          env,
          confinement: confinement ?? undefined,
          promptSuggestions: true,
          // A pane's chat: a person is there to approve what the mode asks
          // about, and to rewind the code to an earlier message.
          approvals: true,
          fileCheckpointing: true,
        });
        const session = claudeCodeManager.getSession(instanceId);

        const instance = {
          instanceId,
          modalityType: 'claude-code',
          label: 'Claude Code',
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
          state: { cwd, claudeSessionId: session?.claudeSessionId, resumed: session?.resumed ?? false, kind: 'process', terminalId: terminalId ?? null, coder: 'claude' },
        };
        eventBus?.emit('instance:created', agentId, instance);
        return c.json({
          success: true,
          instanceId,
          modalityType: 'claude-code',
          coder: 'claude',
          claudeSessionId: session?.claudeSessionId,
          cwd,
          kind: 'process',
          terminalId: terminalId ?? null,
        });
      } catch (err) {
        if (err instanceof ClaudeSessionBusyError) {
          // Two live processes on one transcript would interleave writes. Point
          // the client at the tab that already has it open — under a distinct
          // name, because a client reading `instanceId` as "the one you just
          // created" would attach to someone else's session.
          return c.json(
            {
              success: false,
              error: 'This conversation is already open',
              code: 'CLAUDE_SESSION_BUSY',
              conflictInstanceId: err.instanceId,
            },
            409,
          );
        }
        return c.json({ success: false, error: String(err) }, 500);
      }
    }

    return c.json({ success: false, error: `Unknown modality type: ${modalityType}` }, 400);
  });

  // Name a terminal's tab. `title: null` (or blank) clears the name, so the
  // tab goes back to its automatic label. Display only — the session's
  // `label`, which workflows and the chat surface look terminals up by, is
  // untouched. Every client hears it through `instance:stateChanged`.
  api.patch('/agents/:id/instances/:instanceId', async (c) => {
    const agentId = c.req.param('id');
    const instanceId = c.req.param('instanceId');

    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json().catch(() => null) as { title?: unknown } | null;
    if (!body || !('title' in body) || (body.title !== null && typeof body.title !== 'string')) {
      return c.json({ success: false, error: '`title` must be a string or null' }, 400);
    }

    // Instance ids are global, so a terminal of another channel must not be
    // renameable through this one's URL (same rule as the close route).
    const terminal = terminalManager?.getSession(instanceId);
    if (!terminalManager || !terminal || terminal.agentId !== agentId) {
      return c.json({ success: false, error: 'Instance not found' }, 404);
    }

    terminalManager.setTitle(instanceId, body.title);
    return c.json({ success: true, title: terminalManager.getSession(instanceId)?.title ?? null });
  });

  // Close an instance
  api.delete('/agents/:id/instances/:instanceId', async (c) => {
    const agentId = c.req.param('id');
    const instanceId = c.req.param('instanceId');

    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    // Check if it's a Claude Code instance
    const claudeSession = claudeCodeManager?.getSession(instanceId);
    // The manager check is redundant at runtime — only a live manager can hand
    // back a session — but binding the optional call to a const loses the
    // narrowing TS gives `if (claudeCodeManager?.getSession(...))`, and
    // `close()` below needs it non-optional. Don't drop it.
    if (claudeCodeManager && claudeSession) {
      // The permission check above is against the agent in the URL, but the
      // instance id is global and sequential (`claude-1`, `claude-2`, …) — so
      // without this, anyone who can act on ANY channel could kill a
      // conversation belonging to another one.
      if (claudeSession.agentId !== agentId) {
        return c.json({ success: false, error: 'Instance not found' }, 404);
      }
      // Awaited: the caller's very next move is often to resume this
      // conversation in a terminal, and answering before the process is gone
      // would put two writers on one transcript.
      await claudeCodeManager.close(instanceId, 'closed by the user (DELETE instance)');
      eventBus?.emit('instance:closed', agentId, instanceId);
      return c.json({ success: true });
    }

    const codexSession = codexChatManager?.getSession(instanceId);
    if (codexChatManager && codexSession) {
      if (codexSession.agentId !== agentId) {
        return c.json({ success: false, error: 'Instance not found' }, 404);
      }
      await codexChatManager.close(instanceId, 'closed by the user (DELETE instance)');
      eventBus?.emit('instance:closed', agentId, instanceId);
      return c.json({ success: true });
    }

    // Check if it's a terminal instance
    if (terminalManager?.hasSession(instanceId)) {
      terminalManager.close(instanceId);
      eventBus?.emit('instance:closed',agentId, instanceId);
      return c.json({ success: true });
    }

    return c.json({ success: false, error: 'Instance not found' }, 404);
  });

  return api;
}
