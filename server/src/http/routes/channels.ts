import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers, resolveSenderInfo, jobPrivateResponse } from './deps.js';

export function createChannelRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { channelService, openclawManager, agentRunner, eventBus, config, roleService, terminalManager, jobService, channelTeardownService, workflowSubsystem } = deps;
  const { requireServerPermission, requireChannelPermission, requirePrivacy } = createPermissionHelpers(config, roleService);

  // The channels this member may see — the same filter `/api/init` applies (view_channel, and a private browser job's
  // channel only for its member, or the team when shared: RoleService applies JobPrivacy). A request with no member
  // (a job token) sees none.
  api.get('/channels', (c) => {
    const projectId = c.req.query('tankId') || undefined;
    const type = c.req.query('type') || undefined;
    const userId = c.get('userId');
    if (config.authMode !== 'none' && !userId) return c.json({ success: false, error: 'Permission denied' }, 403);
    let channels = channelService.list(config.serverId, { projectId, type });
    if (config.authMode !== 'none' && userId) {
      channels = roleService.filterVisibleUnifiedChannels(config.serverId, userId, channels, c.get('isOwner'));
    }
    channels = channels.filter((ch) => requirePrivacy(c, ch.id, 'read') === null);
    return c.json({ success: true, data: channels });
  });

  api.get('/channels/:id', (c) => {
    const id = c.req.param('id');
    const privateErr = requirePrivacy(c, id, 'read');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const denied = requireChannelPermission(c, id, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const channel = channelService.get(id);
    if (!channel) return c.json({ success: false, error: 'Channel not found' }, 404);
    return c.json({ success: true, data: channel });
  });

  api.post('/channels', async (c) => {
    const denied = requireServerPermission(c, 'manage_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json();
    const userId = c.get('userId');
    const userName = c.get('userName');
    if (!body.name || !body.serverId) {
      return c.json({ success: false, error: 'Name and serverId are required' }, 400);
    }
    const channel = channelService.create(body, userId ?? undefined, userName ?? undefined);

    // If agent feature + openclaw runtime, spawn Gateway
    if (channel.enabledFeatures.includes('agent') && channel.agentConfig?.runtime === 'openclaw' && openclawManager) {
      try {
        const { port, pid } = await openclawManager.spawnAgent(channel.id);
        channelService.updateOpenClawInfo(channel.id, port, pid);
        const updated = channelService.get(channel.id)!;
        eventBus?.emit('channel:change',updated, 'created');
        return c.json({ success: true, data: updated }, 201);
      } catch (err) {
        channelService.delete(channel.id);
        return c.json({ success: false, error: `Failed to start OpenClaw: ${err}` }, 500);
      }
    }

    eventBus?.emit('channel:change',channel, 'created');

    // Also broadcast as legacy chat channel event for backward compat
    const chatCh = channelService.getChatChannel(channel.id);
    if (chatCh) eventBus?.emit('chat-channel:change',chatCh, 'created');

    return c.json({ success: true, data: channel }, 201);
  });

  api.post('/channels/:id/clone', async (c) => {
    const sourceId = c.req.param('id');
    const denied = requireServerPermission(c, 'manage_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);
    // A clone carries the source's settings and prompt: a private job's channel is its member's to copy.
    const privateErr = requirePrivacy(c, sourceId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);

    const source = channelService.get(sourceId);
    if (!source) return c.json({ success: false, error: 'Channel not found' }, 404);

    const body = await c.req.json().catch(() => ({}));
    const overrides = typeof body?.name === 'string' && body.name.trim() ? { name: body.name } : undefined;
    const userId = c.get('userId');
    const userName = c.get('userName');

    const channel = channelService.clone(sourceId, overrides, userId ?? undefined, userName ?? undefined);
    if (!channel) return c.json({ success: false, error: 'Failed to clone channel' }, 500);

    eventBus?.emit('channel:change', channel, 'created');

    const chatCh = channelService.getChatChannel(channel.id);
    if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'created');

    return c.json({ success: true, data: channel }, 201);
  });

  api.patch('/channels/:id', async (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'manage_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json();
    const channel = channelService.update(channelId, body);
    if (!channel) return c.json({ success: false, error: 'Channel not found' }, 404);
    eventBus?.emit('channel:change',channel, 'updated');

    // Backward compat
    const chatCh = channelService.getChatChannel(channel.id);
    if (chatCh) eventBus?.emit('chat-channel:change',chatCh, 'updated');

    return c.json({ success: true, data: channel });
  });

  api.delete('/channels/:id', async (c) => {
    const id = c.req.param('id');
    const denied = requireChannelPermission(c, id, 'manage_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const channel = channelService.get(id);
    if (!channel) return c.json({ success: false, error: 'Channel not found' }, 404);

    // All runtime resource cleanup (tool loop, terminals, MCP,
    // OpenClaw, in-memory caches) lives in ChannelTeardownService — the
    // same path job-close uses, so the two cannot drift.
    const report = channelTeardownService
      ? await channelTeardownService.teardown(id, channel)
      : null;

    const deleted = channelService.delete(id);
    if (!deleted) return c.json({ success: false, error: 'Channel cannot be deleted' }, 403);
    eventBus?.emit('channel:change', channel, 'deleted');

    if (report && report.failures > 0) {
      return c.json({ success: true, warnings: report.steps.filter(s => !s.ok) }, 207);
    }
    return c.json({ success: true });
  });

  // Agent execution endpoints for unified channels
  api.post('/channels/:id/agent/start', async (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'send_messages');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json().catch(() => ({}));
    const prompt = body.prompt as string | undefined;
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

    const channel = channelService.get(channelId);
    if (!channel) return c.json({ success: false, error: 'Channel not found' }, 404);
    if (!channel.enabledFeatures.includes('agent')) return c.json({ success: false, error: 'Channel does not have agent feature' }, 400);

    const senderInfo = resolveSenderInfo(c, body);

    if (agentRunner && prompt) {
      // Resolve active job for this channel
      const channelJobs = jobService ? jobService.listByChannel(channelId) : [];
      const activeJobForChannel = channelJobs.find(j => j.status !== 'completed') || channelJobs[0];

      // Chat is no longer a workflow trigger (manual kind removed). Workflows
      // run via job-started / cron / webhook only — chat goes straight to the
      // agent runner.
      agentRunner.run(channelId, prompt, authToken, senderInfo, { jobId: activeJobForChannel?.id }).catch(err => {
        console.error(`[HTTP] Channel agent run error:`, err);
      });
      // Re-open completed jobs when fresh user input starts work again.
      if (jobService && activeJobForChannel && activeJobForChannel.status !== 'working') {
        const updatedJob = jobService.updateStatus(activeJobForChannel.id, 'working', { statusSummary: null });
        if (updatedJob) eventBus?.emit('job:change', updatedJob, 'updated');
      }
      channelService.updateRuntime(channelId, { status: 'working' });
      const updated = channelService.get(channelId);
      if (updated) eventBus?.emit('channel:change',updated, 'updated');
      return c.json({ success: true, data: updated });
    }

    if (prompt) {
      channelService.addConversationMessage(channelId, 'user', prompt, senderInfo);
    }

    channelService.updateRuntime(channelId, { status: 'working' });
    const updated = channelService.get(channelId);
    if (updated) eventBus?.emit('channel:change',updated, 'updated');
    return c.json({ success: true, data: updated });
  });

  api.post('/channels/:id/agent/stop', (c) => {
    const channelId = c.req.param('id');
    // Stopping is the safe direction: open on a teammate's browser job too (RoleService.hasPermissionToStop).
    const denied = requireChannelPermission(c, channelId, 'send_messages', { stopping: true });
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (agentRunner) agentRunner.stop(channelId);
    channelService.updateRuntime(channelId, { status: 'idle', currentNode: null, currentNodeType: null, activeModality: null });
    const updated = channelService.get(channelId);
    if (updated) eventBus?.emit('channel:change',updated, 'updated');
    return c.json({ success: true, data: updated });
  });


  api.post('/channels/:id/agent/resume', async (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'send_messages');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json().catch(() => ({}));
    const message = body.message as string | undefined;
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    const senderInfo = resolveSenderInfo(c, body);

    if (agentRunner && message) {
      const channelJobs = jobService ? jobService.listByChannel(channelId) : [];
      const activeJobForChannel = channelJobs.find(j => j.status !== 'completed') || channelJobs[0];
      agentRunner.resume(channelId, message, authToken, senderInfo).catch(err => {
        console.error(`[HTTP] Channel agent resume error:`, err);
      });
      // Re-open completed jobs when the user continues work in chat.
      if (jobService && activeJobForChannel && activeJobForChannel.status !== 'working') {
        const updatedJob = jobService.updateStatus(activeJobForChannel.id, 'working', { statusSummary: null });
        if (updatedJob) eventBus?.emit('job:change', updatedJob, 'updated');
      }
      channelService.updateRuntime(channelId, { status: 'working' });
      const updated = channelService.get(channelId);
      if (updated) eventBus?.emit('channel:change',updated, 'updated');
      return c.json({ success: true, data: updated });
    }

    if (message) {
      channelService.addConversationMessage(channelId, 'user', message, senderInfo);
    }

    channelService.updateRuntime(channelId, { status: 'working' });
    const updated = channelService.get(channelId);
    if (updated) eventBus?.emit('channel:change',updated, 'updated');
    return c.json({ success: true, data: updated });
  });

  api.get('/channels/:id/agent/messages', (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const msgs = channelService.getConversationMessages(channelId);
    return c.json({ success: true, data: msgs });
  });

  api.post('/channels/:id/agent/messages', async (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'send_messages');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const body = await c.req.json();
    const { role, content, metadata } = body;
    if (!role || !content) return c.json({ success: false, error: 'role and content required' }, 400);
    // System-role messages bypass model guardrails; clients are not allowed to
    // forge them. Only the agent runner (server-internal) writes 'system' rows.
    if (role !== 'user' && role !== 'assistant') {
      return c.json({ success: false, error: `role must be 'user' or 'assistant'` }, 400);
    }
    const msg = channelService.addConversationMessage(channelId, role, content, metadata);
    return c.json({ success: true, data: msg }, 201);
  });

  api.get('/channels/:id/agents', (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const agents = channelService.getAgentsInChannel(channelId).filter((a) => requirePrivacy(c, a.id, 'read') === null);
    return c.json({ success: true, data: agents });
  });

  api.get('/channels/:id/chat/messages', (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const before = c.req.query('before');
    const limit = c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined;
    const msgs = channelService.getChatMessages(channelId, {
      before: before ? new Date(before) : undefined,
      limit,
    });
    return c.json({ success: true, data: msgs });
  });

  return api;
}
