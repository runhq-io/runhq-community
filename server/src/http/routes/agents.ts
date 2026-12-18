/**
 * Agent CRUD, lifecycle (start/stop/resume/queue-message/heartbeat),
 * and OpenClaw endpoints.
 */
import { Hono } from 'hono';
import * as fs from 'fs';
import * as path from 'path';
import type { RouteDeps, Variables } from './deps.js';
import {
  createPermissionHelpers,
  resolveSenderInfo,
  saveImageForAgent,
  createAgentResolver,
  jobPrivateResponse,
} from './deps.js';
import type {
  Agent,
  AgentStatus,
  ApiResponse,
  ChatMessage,
} from '@runhq/server-protocol';
import { CHAT_TERMINAL_LABEL } from '@runhq/server-protocol';
import { resolveAgentLaunch, plainStartCommand } from '../../services/agentLaunch.js';
import { TaskExecutionContextService } from '../../services/TaskExecutionContextService.js';
import { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import { routeChatMessage } from '../../operator/operatorRouter.js';
import { tryConversationalChatDispatch } from './conversationalChatDispatch.js';

export function createAgentRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const {
    config,
    agentService,
    roleService,
    channelService,
    openclawManager,
    agentRunner,
    eventBus,
    terminalManager,
    jobService,
    todoService,
    canonicalTaskApi,
    activityMonitor,
    workflowSubsystem,
    operatorService,
    agentConversationService,
  } = deps;

  const api = new Hono<{ Variables: Variables }>();

  const { requireAgentPermission, requireServerPermission, requirePrivacy } = createPermissionHelpers(config, roleService);
  const resolveAgentCompat = createAgentResolver(agentService, channelService);
  const taskExecutionContext = todoService
    ? new TaskExecutionContextService(canonicalTaskApi, deps.db, config.dataDir)
    : null;
  const taskReadService = todoService
    ? new WorkspaceTaskReadService(config, canonicalTaskApi, todoService, jobService, eventBus)
    : null;

  // =========================================================================
  // Agents (unified entity)
  // =========================================================================

  api.get('/agents', (c) => {
    const serverId = c.req.query('serverId');
    const status = c.req.query('status') as AgentStatus | undefined;
    const groupId = c.req.query('groupId');
    const limit = c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined;
    const offset = c.req.query('offset') ? parseInt(c.req.query('offset')!) : undefined;

    let agents = agentService.list({ serverId, status, groupId, limit, offset });

    // Filter by view_agent permission
    const isOwner = c.get('isOwner');
    const userId = c.get('userId');
    if (config.authMode !== 'none' && userId) {
      agents = roleService.filterVisibleAgents(config.serverId, userId, agents, isOwner);
    }

    const response: ApiResponse<Agent[]> = { success: true, data: agents };
    return c.json(response);
  });

  api.get('/agents/:id', (c) => {
    const agent = agentService.get(c.req.param('id'));
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'view_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);
    const response: ApiResponse<Agent> = { success: true, data: agent };
    return c.json(response);
  });

  api.post('/agents', async (c) => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json();
    const userId = c.get('userId');

    if (!body.name || !body.serverId) {
      return c.json({ success: false, error: 'Name and serverId are required' }, 400);
    }

    const agent = agentService.create(body, userId ?? undefined);

    // If OpenClaw runtime, spawn Gateway process
    if (agent.runtime === 'openclaw' && openclawManager) {
      try {
        const { port, pid } = await openclawManager.spawnAgent(agent.id);
        // Update agent with OpenClaw port/pid
        const updatedAgent = agentService.updateOpenClawInfo(agent.id, port, pid);
        if (updatedAgent) {
          eventBus?.emit('agent:change',updatedAgent, 'created');
          const response: ApiResponse<Agent> = { success: true, data: updatedAgent };
          return c.json(response, 201);
        }
      } catch (err) {
        // Failed to spawn OpenClaw Gateway - delete the agent and return error
        console.error(`[HTTP] Failed to spawn OpenClaw Gateway for agent ${agent.id}:`, err);
        agentService.delete(agent.id);
        return c.json({ success: false, error: `Failed to start OpenClaw Gateway: ${err}` }, 500);
      }
    }

    eventBus?.emit('agent:change',agent, 'created');

    const response: ApiResponse<Agent> = { success: true, data: agent };
    return c.json(response, 201);
  });

  api.patch('/agents/:id', async (c) => {
    const existing = agentService.get(c.req.param('id'));
    if (!existing) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, existing.id, 'manage_agent', existing.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json();
    const agent = agentService.update(c.req.param('id'), body);

    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }

    eventBus?.emit('agent:change',agent, 'updated');

    // If channel-level fields changed, also notify channel store so MemberSidebar etc. stay in sync
    if (body.name !== undefined || body.jobTitle !== undefined || body.categoryId !== undefined) {
      const channel = channelService.get(c.req.param('id'));
      if (channel) eventBus?.emit('channel:change',channel, 'updated');
    }

    const response: ApiResponse<Agent> = { success: true, data: agent };
    return c.json(response);
  });

  api.delete('/agents/:id', async (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'delete_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    // Stop the running loop (abort any in-flight API calls)
    if (agentRunner) {
      agentRunner.stop(agentId);
    }


    // Close all terminal sessions for this agent
    if (terminalManager) {
      const sessions = terminalManager.getSessionsForAgent(agentId);
      for (const session of sessions) {
        eventBus?.emit('instance:closed', agentId, session.id);
      }
      terminalManager.closeAllForAgent(agentId);
    }

    // If OpenClaw agent, stop the Gateway first
    if (agent.runtime === 'openclaw' && openclawManager) {
      try {
        await openclawManager.stopAgent(agentId);
      } catch (err) {
        console.error(`[HTTP] Error stopping OpenClaw Gateway for agent ${agentId}:`, err);
        // Continue with deletion even if Gateway stop fails
      }
    }

    // Clear conversation and runner state
    if (agentRunner) {
      agentRunner.clear(agentId);
    }

    const deleted = agentService.delete(agentId);
    if (!deleted) {
      return c.json({ success: false, error: 'Agent cannot be deleted' }, 403);
    }

    eventBus?.emit('agent:change',agent, 'deleted');

    return c.json({ success: true });
  });

  // Agent lifecycle operations
  api.post('/agents/:id/start', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    let prompt = body.prompt as string | undefined;
    const image = body.image as string | undefined;
    console.log(`[HTTP] Agent start - agentId: ${agentId}, prompt: ${prompt?.substring(0, 50)}, image present: ${!!image}, image length: ${image?.length || 0}`);

    // If an image was attached, save it and append the path to the prompt
    if (image && prompt) {
      try {
        const relativePath = saveImageForAgent(config, agentId, image);
        prompt = `${prompt}\n\n[attached-media:${relativePath}]`;
      } catch (err) {
        console.error(`[HTTP] Failed to save image for agent ${agentId}:`, err);
      }
    }

    // Get auth token to forward to API
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    console.log('[HTTP] Agent start - auth token:', authToken ? 'present' : 'none');

    const agent = resolveAgentCompat(agentId);
    if (!agent) {
      // Debug: Log all existing agents to help diagnose the issue
      const allAgents = agentService.list({});
      console.error(`[HTTP] Agent not found: ${agentId}`);
      console.error(`[HTTP] Database has ${allAgents.length} agents: ${allAgents.map(a => a.id).join(', ') || '(none)'}`);
      console.error(`[HTTP] Database path: ${config.databasePath}`);
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    const senderInfo = resolveSenderInfo(c, body);

    // If we have an agent runner and a prompt, actually run the agent
    if (agentRunner && prompt) {

      // Resolve the active job for this agent
      const channelJobs = jobService ? jobService.listByChannel(agentId) : [];
      const activeJobForRun = channelJobs.find(j => j.status !== 'completed') || channelJobs[0];

      // Route the chat message: workflow channels → OperatorService (M5+),
      // legacy channels → ToolLoopRunner. The Operator path requires the
      // user message to be persisted *before* startTurn (the per-channel
      // turn-lock row carries the userMessageId), so we persist here for
      // the Operator path. The legacy AgentRunner persists internally.
      const wfSvc = workflowSubsystem?.workflowSvc;
      const operatorAvailable = !!(operatorService && wfSvc?.getForAgent(agentId));
      let userMessageId = '';
      if (operatorAvailable) {
        const persisted = channelService.addConversationMessage(
          agentId,
          'user',
          prompt,
          senderInfo
            ? { senderId: senderInfo.senderId, senderName: senderInfo.senderName }
            : undefined,
        );
        userMessageId = persisted.id;
      }

      // Pipeline-backed idle agent: hand to the unified conversational
      // design-or-run surface (same helper as /queue-message tier-3) so an
      // explicit "run now" reaches run_workflow → runCloser → fireManual
      // → engine. Only when Operator is NOT handling this channel; if no
      // workflow-backed agent_entity resolves, fall through to the legacy
      // runner unchanged.
      if (!operatorAvailable) {
        const handled = await tryConversationalChatDispatch(deps, {
          channelId: agentId,
          message: prompt,
          userId: c.get('userId') ?? 'anonymous',
          userName: c.get('userName') ?? 'user',
          ...(authToken ? { authToken } : {}),
        });
        if (handled) {
          if (jobService) {
            const job = activeJobForRun;
            if (job && job.status !== 'working') {
              const updatedJob = jobService.updateStatus(job.id, 'working', { statusSummary: null });
              if (updatedJob) eventBus?.emit('job:change', updatedJob, 'updated');
            }
          }
          const updatedAgent = agentService.get(agentId);
          eventBus?.emit('agent:change', updatedAgent!, 'updated');
          const response: ApiResponse<Agent> = { success: true, data: updatedAgent! };
          return c.json(response);
        }
      }

      void routeChatMessage(
        {
          channelId: agentId,
          callerId: c.get('userId') ?? senderInfo?.senderId ?? 'anonymous',
          userMessageId,
          userInput: { text: prompt },
          legacy: {
            agentId,
            authToken,
            jobId: activeJobForRun?.id,
            senderInfo,
          },
        },
        {
          workflowService: wfSvc!,
          operatorService,
          legacyAgentRunner: agentRunner,
        },
      ).catch(err => {
        console.error(`[HTTP] Chat dispatch error:`, err);
      });

      // Mark linked job as working.
      // If the job was completed, a new user prompt re-opens it.
      if (jobService) {
        const job = activeJobForRun;
        if (job && job.status !== 'working') {
          const updatedJob = jobService.updateStatus(job.id, 'working', { statusSummary: null });
          if (updatedJob) eventBus?.emit('job:change', updatedJob, 'updated');
        }
      }

      // Return immediately with working status
      const updatedAgent = agentService.get(agentId);
      eventBus?.emit('agent:change',updatedAgent!, 'updated');
      const response: ApiResponse<Agent> = { success: true, data: updatedAgent! };
      return c.json(response);
    }

    // No agent runner but we have a prompt - save the message ourselves
    // This ensures user messages are persisted even without a running agent
    if (prompt) {
      agentService.addMessage(agentId, 'user', prompt, senderInfo);
    }

    activityMonitor?.onUserInput(agentId);
    const updatedAgent = agentService.start(agentId);
    eventBus?.emit('agent:change',updatedAgent!, 'updated');
    const response: ApiResponse<Agent> = { success: true, data: updatedAgent! };
    return c.json(response);
  });

  api.post('/agents/:id/stop', (c) => {
    const agentId = c.req.param('id');
    const existing = agentService.get(agentId);
    if (existing) {
      // Stopping is the safe direction: open on a teammate's browser job too (RoleService.hasAgentPermissionToStop).
      const denied = requireAgentPermission(c, existing.id, 'interact_agent', existing.categoryId, { stopping: true });
      if (denied) return c.json({ success: false, error: denied }, 403);
    }

    // IMPORTANT: Stop the running loop first (this aborts any ongoing AI generation)
    if (agentRunner) {
      agentRunner.stop(agentId);
    }

    // Cancel any in-flight workflow-engine run on this channel's jobs. Workspace
    // and task chat turns run as workflow runs (POST start/queue-message →
    // tryConversationalChatDispatch → engine), whose AbortController is owned by
    // the engine, NOT the ToolLoopRunner stopped above. Without this, Stop only
    // cosmetically idles the status while the run keeps stepping and re-emits
    // 'running' a few seconds later — the "Stop button doesn't stop" bug.
    // Mirrors the appendToActiveLoop bridge in the resume/queue-message routes.
    if (workflowSubsystem?.engine && jobService) {
      try {
        for (const job of jobService.listByChannel(agentId)) {
          workflowSubsystem.engine.cancelJob(job.id, c.get('userId') ?? null);
        }
      } catch (err) {
        console.error(`[HTTP] Agent stop — workflow cancelJob error:`, err);
      }
    }

    // Immediately flip status to 'idle' (and set the lock that suppresses any
    // late-arriving inference results from re-transitioning back to 'working').
    // Without this, the agent record's status stays 'working' for ~15s until
    // ActivityMonitor's stall threshold fires — making the Stop button feel
    // unresponsive: the "Agent is thinking..." indicator persists even though
    // the loop was aborted.
    activityMonitor?.forceIdle(agentId);

    // Then clear execution scaffolding (currentNode, activeModality, etc.)
    const agent = agentService.stop(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    eventBus?.emit('agent:change',agent, 'updated');
    const response: ApiResponse<Agent> = { success: true, data: agent };
    return c.json(response);
  });

  api.post('/agents/:id/reinitialize', async (c) => {
    const agentId = c.req.param('id');

    const agent = resolveAgentCompat(agentId);
    if (!agent) {
      const allAgents = agentService.list({});
      console.error(`[HTTP] Reinitialize: Agent not found: ${agentId}`);
      console.error(`[HTTP] Reinitialize: Database has ${allAgents.length} agents: ${allAgents.map(a => a.id).join(', ') || '(none)'}`);
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    console.log(`[HTTP] Reinitializing agent ${agentId}`);

    // 1. Stop the running loop (abort any in-flight API calls)
    if (agentRunner) {
      agentRunner.stop(agentId);
    }


    // 2. Close all terminal sessions for this agent (emit events so client removes tabs)
    if (terminalManager) {
      const sessions = terminalManager.getSessionsForAgent(agentId);
      for (const session of sessions) {
        eventBus?.emit('instance:closed', agentId, session.id);
      }
      terminalManager.closeAllForAgent(agentId);
    }

    // 3. Clear conversation and runner state
    if (agentRunner) {
      agentRunner.clear(agentId);
    }

    // 4. Reset agent status
    const updated = agentService.stop(agentId);
    if (updated) {
      eventBus?.emit('agent:change', updated, 'updated');
    }

    // 5. Re-open startup tools based on agent config (a private job: what it was created with — services/agentLaunch.ts)
    const launch = resolveAgentLaunch(agentId, { channelService, jobService, projectService: deps.projectService, jobPrivacy: deps.jobPrivacy });
    const startupTools = launch.agentConfig?.startupTools ?? ['terminal'];
    const agentPath = path.resolve(config.dataDir, 'sessions', agentId);

    for (const tool of startupTools) {
      if (tool === 'terminal' && terminalManager) {
        const cwd = launch.agentConfig?.startingFolder || agentPath;
        if (!fs.existsSync(cwd)) {
          fs.mkdirSync(cwd, { recursive: true });
        }
        const activeJob = jobService?.listByChannel(agentId)?.[0];
        // Fixed label `terminal_chat` — same convention as POST /jobs and
        // JobCreator: legacy chat-side terminals never collide with a
        // workflow Terminal node's default `terminal_1`.
        const sessionId = terminalManager.createSession(agentId, { cwd, jobId: activeJob?.id, label: CHAT_TERMINAL_LABEL, source: 'http:agent-reinitialize' });
        // Run starting command if configured
        const startCmd = plainStartCommand(launch);
        if (startCmd) {
          setTimeout(() => {
            const cmd = startCmd.replace(/\r?\n/g, '\r');
            terminalManager.write(sessionId, cmd + '\r');
          }, 500);
        }
        const session = terminalManager.getSession(sessionId);
        eventBus?.emit('instance:created', agentId, {
          instanceId: sessionId,
          modalityType: 'terminal',
          label: session?.label ?? 'terminal_unknown',
          state: { cwd: session?.cwd || agentPath },
        });
      }
    }

    console.log(`[HTTP] Agent ${agentId} reinitialized successfully (startup tools: ${startupTools.join(', ')})`);
    const resp: ApiResponse<Agent> = { success: true, data: updated || agent };
    return c.json(resp);
  });

  // Restart: reinitialize + rebuild the full original task message from the linked todo + start
  api.post('/agents/:id/restart', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));

    const agent = resolveAgentCompat(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    console.log(`[HTTP] Restarting agent ${agentId}`);

    // 1. Reinitialize (stop, clear, reset) — same as /reinitialize
    if (agentRunner) agentRunner.stop(agentId);


    if (terminalManager) {
      const sessions = terminalManager.getSessionsForAgent(agentId);
      for (const session of sessions) {
        eventBus?.emit('instance:closed', agentId, session.id);
      }
      terminalManager.closeAllForAgent(agentId);
    }
    if (agentRunner) agentRunner.clear(agentId);
    const updated = agentService.stop(agentId);
    if (updated) eventBus?.emit('agent:change', updated, 'updated');

    // Re-open startup tools (a private job: what it was created with — services/agentLaunch.ts)
    const launch = resolveAgentLaunch(agentId, { channelService, jobService, projectService: deps.projectService, jobPrivacy: deps.jobPrivacy });
    const startupTools = launch.agentConfig?.startupTools ?? ['terminal'];
    const agentPath = path.resolve(config.dataDir, 'sessions', agentId);
    for (const tool of startupTools) {
      if (tool === 'terminal' && terminalManager) {
        const cwd = launch.agentConfig?.startingFolder || agentPath;
        if (!fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });
        const activeJobRestart = jobService?.listByChannel(agentId)?.[0];
        const sessionId = terminalManager.createSession(agentId, { cwd, jobId: activeJobRestart?.id, label: CHAT_TERMINAL_LABEL, source: 'http:agent-restart' });
        const restartCmd = plainStartCommand(launch);
        if (restartCmd) {
          setTimeout(() => { const cmd = restartCmd.replace(/\r?\n/g, '\r'); terminalManager.write(sessionId, cmd + '\r'); }, 500);
        }
        const session = terminalManager.getSession(sessionId);
        eventBus?.emit('instance:created', agentId, {
          instanceId: sessionId,
          modalityType: 'terminal',
          label: session?.label ?? 'terminal_unknown',
          state: { cwd: session?.cwd || agentPath },
        });
      }
    }

    // 2. Build the full task message — reconstruct from the linked job/todo
    let content: string | null = null;

    // Find the job linked to this agent's channel
    const jobs = jobService?.listByChannel(agentId) ?? [];
    const activeJob = jobs.find(j => j.status !== 'completed' && (j.status as string) !== 'error') || jobs[0];

    // Reset the per-job workflow fork so any modifications the agent made via
    // modify_workflow tools during the prior run are discarded. Without this,
    // a restart would resume on a graph the agent had already altered, which
    // is not what "restart" implies. Returns null when there is no fork yet
    // (first dispatch on this job) — `routeChatMessage` will fork fresh below.
    let resetJobWorkflowResult: ReturnType<NonNullable<typeof workflowSubsystem>['workflowSvc']['resetJobWorkflow']> = null;
    if (activeJob && workflowSubsystem?.workflowSvc) {
      resetJobWorkflowResult = workflowSubsystem.workflowSvc.resetJobWorkflow(activeJob.id);
    }

    if (activeJob?.todoId && todoService) {
      const todo = await taskReadService?.get(activeJob.todoId, c.get('userId') ?? undefined) ?? null;
      if (todo) {
        content = taskExecutionContext
          ? await taskExecutionContext.buildTaskExecutionPrompt(todo, body.command)
          : `# Task: ${todo.title}\n\n**Task ID:** ${todo.id}`;
      }
    }

    // Fallback: use the stored objective if no todo found
    if (!content) {
      content = agent.objective || null;
    }

    // 3. Start the agent with the full message
    if (content && agentRunner) {
      const authHeader = c.req.header('Authorization');
      const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
      const senderInfo = resolveSenderInfo(c, body);

      const wfSvc = workflowSubsystem?.workflowSvc;
      const operatorAvailable = !!(operatorService && wfSvc?.getForAgent(agentId));
      let userMessageId = '';
      if (operatorAvailable) {
        const persisted = channelService.addConversationMessage(
          agentId,
          'user',
          content,
          senderInfo
            ? { senderId: senderInfo.senderId, senderName: senderInfo.senderName }
            : undefined,
        );
        userMessageId = persisted.id;
      }

      void routeChatMessage(
        {
          channelId: agentId,
          callerId: c.get('userId') ?? senderInfo?.senderId ?? 'anonymous',
          userMessageId,
          userInput: { text: content },
          legacy: {
            agentId,
            authToken,
            jobId: activeJob?.id,
            senderInfo,
          },
        },
        {
          workflowService: wfSvc!,
          operatorService,
          legacyAgentRunner: agentRunner,
        },
      ).catch(err => {
        console.error(`[HTTP] Agent restart dispatch error for ${agentId}:`, err);
      });
      // Mark job as working
      if (activeJob && jobService) {
        const updatedJob = jobService.updateStatus(activeJob.id, 'working', { statusSummary: null });
        if (updatedJob) eventBus?.emit('job:change', updatedJob, 'updated');
      }
    }

    return c.json({
      success: true,
      data: updated || agent,
      prompt: content,
      jobWorkflow: resetJobWorkflowResult,
    });
  });

  api.post('/agents/:id/resume', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    let message = body.message as string | undefined;
    const image = body.image as string | undefined;
    console.log(`[HTTP] Agent resume - agentId: ${agentId}, message: ${message?.substring(0, 50)}, image present: ${!!image}, image length: ${image?.length || 0}`);

    // If an image was attached, save it and append the path to the message
    if (image && message) {
      try {
        const relativePath = saveImageForAgent(config, agentId, image);
        message = `${message}\n\n[attached-media:${relativePath}]`;
      } catch (err) {
        console.error(`[HTTP] Failed to save image for agent ${agentId}:`, err);
      }
    }

    // Get auth token to forward to API
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    console.log('[HTTP] Agent resume - auth token:', authToken ? 'present' : 'none');

    const agent = resolveAgentCompat(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    const senderInfo = resolveSenderInfo(c, body);

    // If we have an agent runner and a message, continue the conversation
    if (agentRunner && message) {

      agentRunner.resume(agentId, message, authToken, senderInfo).catch(err => {
        console.error(`[HTTP] Agent resume error:`, err);
      });

      // Bridge to workflow active loop: when a workflow run on the agent's
      // job is suspended via `ask_user` (or modify_workflow's destructive-op
      // confirmation), the user's reply must wake that loop via
      // `appendToActiveLoop`. Without this, clicking a question card's
      // option button (which routes through this resume endpoint) silently
      // never reaches the suspended awaitNextUserMessage — the loop times
      // out 5 minutes later, the agent's ask_user tool returns an error,
      // and the workflow ends instead of continuing.
      //
      // The WS `chat:message` handler does the same bridge for typed
      // messages — this matches that path for clicked options + queued
      // messages.
      if (workflowSubsystem?.engine && jobService) {
        try {
          const jobsForAgent = jobService.listByChannel(agentId);
          for (const job of jobsForAgent) {
            if (workflowSubsystem.engine.appendToActiveLoop(job.id, message, c.get('userId') ?? null)) {
              break; // only one active loop per job; stop after first hit
            }
          }
        } catch (err) {
          console.error(`[HTTP] Agent resume — workflow appendToActiveLoop error:`, err);
        }
      }

      // Mark linked job as working.
      // If the job was completed, a new user reply re-opens it.
      if (jobService) {
        const channelJobs = jobService.listByChannel(agentId);
        const job = channelJobs.find(j => j.status !== 'completed') || channelJobs[0];
        if (job && job.status !== 'working') {
          const updatedJob = jobService.updateStatus(job.id, 'working', { statusSummary: null });
          if (updatedJob) eventBus?.emit('job:change', updatedJob, 'updated');
        }
      }

      const updatedAgent = agentService.get(agentId);
      eventBus?.emit('agent:change',updatedAgent!, 'updated');
      const response: ApiResponse<Agent> = { success: true, data: updatedAgent! };
      return c.json(response);
    }

    // No agent runner but we have a message - save the message ourselves
    // This ensures user messages are persisted even without a running agent
    if (message) {
      agentService.addMessage(agentId, 'user', message, senderInfo);
    }

    // No runner or no message - just return current state
    const updatedAgent = agentService.get(agentId);
    const response: ApiResponse<Agent> = { success: true, data: updatedAgent! };
    return c.json(response);
  });

  // Queue a message while agent is running
  // This persists the user message immediately so it won't be lost on refresh
  api.post('/agents/:id/queue-message', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    let message = body.message as string | undefined;
    const image = body.image as string | undefined;
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    console.log(`[HTTP] Agent queue-message - agentId: ${agentId}, message: ${message?.substring(0, 50)}, image present: ${!!image}, image length: ${image?.length || 0}`);

    // If an image was attached, save it and append the path to the message
    if (image && message) {
      try {
        const relativePath = saveImageForAgent(config, agentId, image);
        message = `${message}\n\n[attached-media:${relativePath}]`;
      } catch (err) {
        console.error(`[HTTP] Failed to save image for agent ${agentId}:`, err);
      }
    }

    const agent = resolveAgentCompat(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (!message) {
      return c.json({ success: false, error: 'Message is required' }, 400);
    }

    const senderInfo = resolveSenderInfo(c, body);

    // Save the user message to the database
    const savedMessage = agentService.addMessage(agentId, 'user', message, senderInfo);
    console.log(`[HTTP] Queued message for agent ${agentId}: ${message.substring(0, 50)}...`);

    // 1. Active legacy chat loop (ToolLoopRunner). When the agent is mid-
    //    execution in the legacy chat surface, queue the message so the
    //    next turn sees it. Returns true if a loop existed.
    let delivered = false;
    if (agentRunner && typeof (agentRunner as any).queueMessage === 'function') {
      const queued = (agentRunner as any).queueMessage(agentId, message, senderInfo);
      if (queued === true) delivered = true;
    }

    // 2. Active workflow run with a suspended `awaitNextUserMessage`
    //    (typically the agent called `ask_user` and is blocked on user
    //    input, or the destructive-op confirmation gate is waiting).
    //    appendToActiveLoop resolves the pending promise.
    if (!delivered && workflowSubsystem?.engine && jobService) {
      try {
        const jobsForAgent = jobService.listByChannel(agentId);
        for (const job of jobsForAgent) {
          if (workflowSubsystem.engine.appendToActiveLoop(job.id, message, c.get('userId') ?? null)) {
            delivered = true;
            break;
          }
        }
      } catch (err) {
        console.error(`[HTTP] Agent queue-message — workflow appendToActiveLoop error:`, err);
      }
    }

    // 3. No live loop: hand the message to the unified conversational
    //    design-or-run surface (shared with POST /agents/:id/start). The
    //    helper resolves the channel's workflow-backed agent_entity and
    //    binds the service-side "run it" capability. Without this, messages
    //    sent after a run completed are silently persisted and the agent
    //    never responds.
    if (!delivered) {
      delivered = await tryConversationalChatDispatch(deps, {
        channelId: agentId,
        message,
        userId: c.get('userId') ?? 'anonymous',
        userName: c.get('userName') ?? 'user',
        ...(authToken ? { authToken } : {}),
        // This route already persisted the row (savedMessage, returned in the
        // HTTP response) — without this the design loop persisted a duplicate
        // copy of every user turn.
        prePersistedUserMessageId: savedMessage.id,
      });
    }

    const response: ApiResponse<ChatMessage> = { success: true, data: savedMessage };
    return c.json(response, 201);
  });

  api.post('/agents/:id/heartbeat', (c) => {
    const agentId = c.req.param('id');
    const privateErr = requirePrivacy(c, agentId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const agent = agentService.heartbeat(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    eventBus?.emit('agent:change',agent, 'updated');
    const response: ApiResponse<Agent> = { success: true, data: agent };
    return c.json(response);
  });

  // =========================================================================
  // OpenClaw Agent Endpoints
  // =========================================================================

  // Get OpenClaw Control UI URL for an agent
  api.get('/agents/:id/openclaw-url', (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (agent.runtime !== 'openclaw') {
      return c.json({ success: false, error: 'Agent is not an OpenClaw agent' }, 400);
    }

    if (!openclawManager) {
      return c.json({ success: false, error: 'OpenClaw manager not available' }, 503);
    }

    const url = openclawManager.getControlUIUrl(agentId);
    if (!url) {
      return c.json({ success: false, error: 'OpenClaw Gateway not running' }, 503);
    }

    return c.json({ success: true, url });
  });

  // Get OpenClaw status for an agent
  api.get('/agents/:id/openclaw-status', (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (agent.runtime !== 'openclaw') {
      return c.json({ success: false, error: 'Agent is not an OpenClaw agent' }, 400);
    }

    if (!openclawManager) {
      return c.json({ success: false, error: 'OpenClaw manager not available' }, 503);
    }

    const status = openclawManager.getStatus(agentId);
    const info = openclawManager.getAgentInfo(agentId);

    return c.json({ success: true, status, info });
  });

  // Start OpenClaw Gateway for an agent (if not running)
  api.post('/agents/:id/openclaw-start', async (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (agent.runtime !== 'openclaw') {
      return c.json({ success: false, error: 'Agent is not an OpenClaw agent' }, 400);
    }

    if (!openclawManager) {
      return c.json({ success: false, error: 'OpenClaw manager not available' }, 503);
    }

    try {
      const { port, pid } = await openclawManager.spawnAgent(agentId);
      const updatedAgent = agentService.updateOpenClawInfo(agentId, port, pid);
      if (updatedAgent) {
        eventBus?.emit('agent:change',updatedAgent, 'updated');
      }
      return c.json({ success: true, port, pid });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Stop OpenClaw Gateway for an agent
  api.post('/agents/:id/openclaw-stop', async (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (agent.runtime !== 'openclaw') {
      return c.json({ success: false, error: 'Agent is not an OpenClaw agent' }, 400);
    }

    if (!openclawManager) {
      return c.json({ success: false, error: 'OpenClaw manager not available' }, 503);
    }

    try {
      await openclawManager.stopAgent(agentId);
      const updatedAgent = agentService.updateOpenClawInfo(agentId, null, null);
      if (updatedAgent) {
        eventBus?.emit('agent:change',updatedAgent, 'updated');
      }
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  return api;
}
