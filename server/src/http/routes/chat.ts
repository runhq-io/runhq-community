import { Hono, type Context } from 'hono';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { AGENT_CHAT_FEATURES, AGENT_CHAT_NAME_MAX, agentChatNameFromText, agentChatNameHoldsAllOf, contentDispositionAttachment, isAgentChatRoom } from '@runhq/server-protocol';
import type { Channel } from '@runhq/server-protocol';
import { generateChatChannelName } from '../../utils/generateChatChannelName.js';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers, jobPrivateResponse } from './deps.js';

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/**
 * Document attachments, by extension → served media type. Mirrored by the
 * client's `ACCEPTED_FILE_TYPES` (`client/src/components/chat/pendingAttachments.ts`)
 * — change both in the same commit. Deliberately no HTML, SVG or scripts:
 * everything here is served `Content-Disposition: attachment` with
 * `nosniff`, but a type the browser would render is still not worth it.
 */
const ALLOWED_FILE_MIMES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  log: 'text/plain',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  pdf: 'application/pdf',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** A stored filename's extension → how to serve it, or null when it is neither an image nor an allowed document. */
function servedTypeFor(filename: string): { mime: string; disposition: string } | null {
  const ext = path.extname(filename).toLowerCase().replace(/^\./, '');
  if (ALLOWED_IMAGE_MIMES[ext]) return { mime: ALLOWED_IMAGE_MIMES[ext], disposition: 'inline' };
  if (ALLOWED_FILE_MIMES[ext]) {
    // The stored name ends in the client's own (sanitised) name, so the
    // download keeps it.
    const original = filename.replace(/^file-\d+-[0-9a-f]+-/, '');
    return { mime: ALLOWED_FILE_MIMES[ext], disposition: contentDispositionAttachment(original) };
  }
  return null;
}

/** A client-supplied name, reduced to what a filename can safely hold, keeping its extension. */
function safeFileName(name: string, ext: string): string {
  const base = path.basename(name, path.extname(name)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${base || 'file'}.${ext}`;
}

const CHANNEL_ID_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * `base`, or the first of `base-2`, `base-3`, … that no name in `taken`
 * already wears, within the channel-name length limit. Nothing stops two
 * channels sharing a name, but two chats about the same thing are worth
 * telling apart in a sidebar that shows nothing else about them.
 */
function uniqueChatName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const stem = base.slice(0, AGENT_CHAT_NAME_MAX - suffix.length).replace(/-+$/, '');
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function createChatRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { channelService, chatChannelService, roleService, eventBus, config, db } = deps;
  const { requireChannelPermission, requireServerPermission, requirePrivacy } = createPermissionHelpers(config, roleService);

  api.get('/chat/channels', (c) => {
    let channels = channelService.listChatChannels(config.serverId);

    // Filter by view_channel permission
    const isOwner = c.get('isOwner');
    const userId = c.get('userId');
    if (config.authMode !== 'none' && userId) {
      channels = roleService.filterVisibleChannels(config.serverId, userId, channels, isOwner);
    }

    return c.json({ success: true, data: channels });
  });

  /**
   * Start an AGENT CHAT: the room an "Agent Chat" becomes on its first
   * message — a project's, or the server's own (`projectId` null: the
   * Agent Chat under the Dashboard). Starting one is messaging, not channel
   * management — `send_messages` is enough, where `POST /chat/channels`
   * wants `manage_channel` — so the room is fixed in shape: a public chat
   * room with the `assistant` feature (the chat's agent answers every
   * message in it), named after what its first message is ABOUT.
   *
   * Naming is two steps, because a room cannot wait on a model to exist:
   * the room is created wearing a SEED (the message's first words — or
   * `chat` when it holds no word a channel name can keep — numbered within
   * its scope), and a rename follows over the socket with the name the
   * labeling model gives the conversation (`utils/generateChatChannelName`).
   * A message short enough to fit a channel name whole IS its own name and
   * is never sent to a model.
   *
   * The message itself is NOT posted here: the client sends it over the
   * socket as any message, which is what summons the chat's agent.
   */
  /**
   * The agent a chat runs on, from a request body. Absent or null is "no
   * choice" — the server's default agent, resolved per turn so the column
   * never pins a default that can change. Anything else must be one of the
   * server's agents (`AgentOptions.isSelectable`) — logged in or not: the
   * choice is the user's, and a turn on a logged-out CLI answers through the
   * API with a note rather than being refused here.
   */
  const readAssistantAgentId = (raw: unknown): { ok: true; value: string | null } | { ok: false } => {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string' || !deps.agentOptions?.isSelectable(raw)) return { ok: false };
    return { ok: true, value: raw };
  };

  api.post('/chat/agent-chats', async (c) => {
    const permErr = requireServerPermission(c, 'send_messages');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => ({}));
    const projectId = typeof body?.projectId === 'string' && body.projectId ? body.projectId : null;
    if (projectId && deps.projectService && !deps.projectService.get(projectId)) {
      return c.json({ success: false, error: 'Project not found' }, 404);
    }
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!message) return c.json({ success: false, error: 'A first message is required' }, 400);
    const agent = readAssistantAgentId(body?.assistantAgentId);
    if (!agent.ok) return c.json({ success: false, error: 'Unknown agent' }, 400);

    /**
     * The names the agent chats of a scope already wear — one sidebar's
     * worth — with the room being named itself left out of its own list.
     */
    const namesInScope = (scope: string | null, exceptId?: string) => new Set(
      channelService.list(config.serverId, { type: 'chat' })
        .filter((ch) => (ch.projectId ?? null) === scope && isAgentChatRoom(ch) && ch.id !== exceptId)
        .map((ch) => ch.name),
    );

    // The SEED: the message's own first words, or `chat` when it has none a
    // channel name can hold. It is what the room wears for the moment the
    // namer takes to answer — never the name it keeps, when the namer does.
    const seed = uniqueChatName(agentChatNameFromText(message) ?? 'chat', namesInScope(projectId));

    let channel: Channel;
    try {
      channel = channelService.create({
        name: seed,
        serverId: config.serverId,
        type: 'chat',
        enabledFeatures: [...AGENT_CHAT_FEATURES],
        isPrivate: false,
        ...(projectId ? { projectId } : {}),
        assistantAgentId: agent.value,
      }, c.get('userId') ?? undefined, c.get('userName') ?? undefined);
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed to start the chat' }, 400);
    }
    eventBus?.emit('channel:change', channel, 'created');
    const chatCh = channelService.getChatChannel(channel.id);
    if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'created');

    // The NAME: what the chat is about, asked of the labeling model and
    // pushed as a rename a beat after the room appears (`channel:updated`).
    // Skipped when the message fits a channel name whole — the seed is then
    // the message itself, and no namer can do better than that.
    //
    // Auth: the request's own bearer token. The cached
    // `agentRunner.getLatestAuthToken()` is the FIRST token in insertion
    // order — undefined on a server where no agent has ever run, dead once
    // that session expires. This request's token was just authenticated.
    if (!agentChatNameHoldsAllOf(message)) {
      const authHeader = c.req.header('Authorization');
      const authToken = authHeader?.startsWith('Bearer ')
        ? authHeader.slice(7)
        : deps.agentRunner?.getLatestAuthToken?.();
      const named = channel;
      generateChatChannelName(message, {
        model: deps.serverModel ?? null,
        anthropicApiKey: config.anthropicApiKey,
        authToken,
        proxyContext: {
          channelId: named.id,
          channelLabel: seed,
          ...(agent.value ? { agentId: agent.value } : {}),
        },
      }).then((generated) => {
        if (!generated || generated === seed) return;
        // Renamed by hand (or deleted) while the namer was out: a person's
        // choice outranks the model's, so the seed must still be in place.
        const current = channelService.get(named.id);
        if (!current || current.name !== seed) return;
        // Moved to another project while the namer was out: the name is
        // still the right one, and the sidebar it must be unique in is the
        // one the chat is in NOW.
        const taken = namesInScope(current.projectId ?? null, named.id);
        const updated = channelService.update(named.id, { name: uniqueChatName(generated, taken) });
        if (!updated) return;
        eventBus?.emit('channel:change', updated, 'updated');
        const updatedChat = channelService.getChatChannel(named.id);
        if (updatedChat) eventBus?.emit('chat-channel:change', updatedChat, 'updated');
      }).catch((err) => {
        console.warn(`[ChatName] Naming chat ${named.id} failed:`, err instanceof Error ? err.message : err);
      });
    }

    return c.json({ success: true, data: channel }, 201);
  });

  /**
   * Change what an agent chat is about: move it to a project (or to none:
   * server-wide) and/or change the agent it runs on — the sidebar's project
   * selector and agent menu, either field or both. The chat's starter may
   * change their own chat; anyone with `manage_channel` may change any. Only
   * agent chats: every other room is moved through `PATCH /chat/channels/:id`
   * (channel management).
   */
  api.patch('/chat/agent-chats/:channelId', async (c) => {
    const channelId = c.req.param('channelId');
    const channel = channelService.get(channelId);
    if (!channel || !isAgentChatRoom(channel)) return c.json({ success: false, error: 'Agent chat not found' }, 404);
    const privateErr = requirePrivacy(c, channelId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const userId = c.get('userId');
    const isStarter = !!userId && channel.createdBy === userId;
    if (!isStarter) {
      const permErr = requireServerPermission(c, 'manage_channel');
      if (permErr) return c.json({ success: false, error: permErr }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const hasProject = 'projectId' in body;
    const hasAgent = 'assistantAgentId' in body;
    if (!hasProject && !hasAgent) {
      return c.json({ success: false, error: 'projectId (a project id, or null) or assistantAgentId (an agent id, or null) is required' }, 400);
    }
    if (hasProject && body.projectId !== null && typeof body.projectId !== 'string') {
      return c.json({ success: false, error: 'projectId must be a project id, or null' }, 400);
    }
    const projectId: string | null = body.projectId || null;
    if (hasProject && projectId && deps.projectService && !deps.projectService.get(projectId)) {
      return c.json({ success: false, error: 'Project not found' }, 404);
    }
    const agent = hasAgent ? readAssistantAgentId(body.assistantAgentId) : null;
    if (agent && !agent.ok) return c.json({ success: false, error: 'Unknown agent' }, 400);
    const updated = channelService.update(channelId, {
      ...(hasProject ? { projectId, categoryId: projectId } : {}),
      ...(agent?.ok ? { assistantAgentId: agent.value } : {}),
    });
    if (!updated) return c.json({ success: false, error: 'Agent chat not found' }, 404);
    eventBus?.emit('channel:change', updated, 'updated');
    const chatCh = channelService.getChatChannel(channelId);
    if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'updated');
    return c.json({ success: true, data: updated });
  });

  api.post('/chat/channels', async (c) => {
    const permErr = requireServerPermission(c, 'manage_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();

    if (!body.name) {
      return c.json({ success: false, error: 'Channel name is required' }, 400);
    }

    try {
      const userId = c.get('userId');
      const userName = c.get('userName');
      // Route through the unified ChannelService so every persisted field
      // (`type`, `previewUrl`, `projectId`, `agentConfig`, `todoConfig`) is
      // honored. The legacy ChatChannelService.createChannel silently dropped
      // these — channels created with type='todo' would survive in client
      // memory but hydrate as 'chat' from the DB column on refresh.
      const channel = channelService.create({
        name: body.name,
        serverId: config.serverId,
        description: body.description,
        type: body.type,
        enabledFeatures: body.enabledFeatures,
        previewUrl: body.previewUrl,
        isPrivate: body.isPrivate,
        projectId: body.projectId,
        categoryId: body.categoryId,
        agentConfig: body.agentConfig,
        todoConfig: body.todoConfig,
        objective: body.objective,
      }, userId ?? undefined, userName ?? undefined);
      eventBus?.emit('channel:change', channel, 'created');
      const chatCh = channelService.getChatChannel(channel.id);
      if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'created');
      return c.json({ success: true, data: channel }, 201);
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed to create channel' }, 400);
    }
  });

  // Update channel (categoryId, sortOrder, name, description, previewUrl, enabledFeatures, agentConfig, todoConfig)
  api.patch('/chat/channels/:channelId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const channelId = c.req.param('channelId');
    // A private job's channel is its member's alone: its settings decide what runs in their browser session.
    const privateErr = requirePrivacy(c, channelId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const body = await c.req.json();
    try {
      const channel = channelService.update(channelId, body);
      if (!channel) return c.json({ success: false, error: 'Channel not found' }, 404);
      eventBus?.emit('channel:change', channel, 'updated');
      const chatCh = channelService.getChatChannel(channel.id);
      if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'updated');
      return c.json({ success: true, data: channel });
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed to update channel' }, 400);
    }
  });

  api.delete('/chat/channels/:channelId', (c) => {
    const permErr = requireServerPermission(c, 'manage_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const channelId = c.req.param('channelId');
    const privateErr = requirePrivacy(c, channelId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const channel = chatChannelService.getChannel(channelId);
    if (!channel) {
      return c.json({ success: false, error: 'Channel not found' }, 404);
    }
    chatChannelService.deleteChannel(channelId);
    eventBus?.emit('chat-channel:change',channel, 'deleted');
    return c.json({ success: true });
  });

  api.get('/chat/channels/:channelId/messages', (c) => {
    const channelId = c.req.param('channelId');
    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const before = c.req.query('before') ? new Date(c.req.query('before')!) : undefined;
    const limit = c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined;
    const messages = chatChannelService.getMessages(channelId, { before, limit });
    return c.json({ success: true, data: messages });
  });

  // Channel visibility toggle
  api.patch('/chat/channels/:channelId/visibility', async (c) => {
    const permErr = requireServerPermission(c, 'manage_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const channelId = c.req.param('channelId');
    const privateErr = requirePrivacy(c, channelId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const body = await c.req.json();
    const { isPrivate } = body as { isPrivate: boolean };
    // Update via raw SQL since ChatChannelService doesn't have an update method
    const channel = chatChannelService.getChannel(channelId);
    if (!channel) return c.json({ success: false, error: 'Channel not found' }, 404);
    const { eq } = await import('drizzle-orm');
    const { chatChannels } = await import('../../db/schema.js');
    db.update(chatChannels).set({ isPrivate: isPrivate ?? false }).where(eq(chatChannels.id, channelId)).run();
    const updated = chatChannelService.getChannel(channelId);
    eventBus?.emit('chat-channel:change',updated!, 'updated');
    return c.json({ success: true, data: updated });
  });

  // Channel permission overrides
  api.get('/chat/channels/:channelId/permissions', (c) => {
    const channelId = c.req.param('channelId');
    const privateErr = requirePrivacy(c, channelId, 'read');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const overrides = roleService.getChannelOverrides(channelId);
    return c.json({ success: true, data: overrides });
  });

  api.put('/chat/channels/:channelId/permissions/:roleId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const channelId = c.req.param('channelId');
    const privateErr = requirePrivacy(c, channelId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const roleId = c.req.param('roleId');
    const body = await c.req.json();
    const { allow, deny } = body as { allow?: Record<string, boolean>; deny?: Record<string, boolean> };
    try {
      const override = roleService.setChannelOverride(channelId, { roleId, allow, deny });
      return c.json({ success: true, data: override });
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed' }, 400);
    }
  });

  api.delete('/chat/channels/:channelId/permissions/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const channelId = c.req.param('channelId');
    const privateErr = requirePrivacy(c, channelId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const roleId = c.req.param('roleId');
    roleService.removeChannelOverride(channelId, roleId);
    return c.json({ success: true });
  });

  // Purge messages by a specific user (used by ban with message deletion).
  // This deletes server-wide, so a category-scoped channel admin must NOT be
  // able to wipe history outside their channels — require administrator.
  api.post('/chat/purge-user-messages', async (c) => {
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const { userId, since } = body as { userId: string; since?: string };
    if (!userId) return c.json({ success: false, error: 'userId is required' }, 400);
    const sinceDate = since ? new Date(since) : undefined;
    // A private browser job's chat is its member's alone: nobody else's purge reaches into it (requirePrivacy).
    const deleted = chatChannelService.deleteMessagesByUser(userId, sinceDate, (channelId) => requirePrivacy(c, channelId, 'act') === null);
    return c.json({ success: true, deleted });
  });

  // =========================================================================
  // Chat Image Uploads
  // =========================================================================

  /**
   * Upload an attachment to a room: an IMAGE (`imageData`, a data URL — the
   * original contract) or a DOCUMENT (`fileData` + `name`, the extension
   * deciding the type against `ALLOWED_FILE_MIMES`). Both land in the
   * channel's upload directory and come back as `channelId/filename` for a
   * `[chat-image:…]` / `[chat-file:…]` marker.
   */
  api.post('/chat/upload', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { imageData, fileData, name, channelId } = body as { imageData?: string; fileData?: string; name?: string; channelId?: string };

    if (typeof fileData === 'string' && fileData) {
      return uploadDocument(c, channelId, fileData, typeof name === 'string' ? name : '');
    }
    if (!imageData || typeof imageData !== 'string') {
      return c.json({ success: false, error: 'imageData or fileData is required' }, 400);
    }
    if (!channelId || typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId)) {
      return c.json({ success: false, error: 'channelId is required' }, 400);
    }

    // Verify the channel exists
    const channel = chatChannelService.getChannel(channelId);
    if (!channel) {
      return c.json({ success: false, error: 'Channel not found' }, 404);
    }

    // Require send_messages permission on the target channel
    const denied = requireChannelPermission(c, channelId, 'send_messages');
    if (denied) return c.json({ success: false, error: denied }, 403);

    // Strict data URL header parse — only allow whitelisted image subtypes
    const headerMatch = imageData.match(/^data:image\/([\w+.-]+);base64,/);
    if (!headerMatch) {
      return c.json({ success: false, error: 'Invalid image data URL' }, 400);
    }
    const subtype = headerMatch[1].toLowerCase();
    const mime = ALLOWED_IMAGE_MIMES[subtype];
    if (!mime) {
      return c.json({ success: false, error: `Unsupported image type: ${subtype}` }, 400);
    }
    const ext = subtype === 'jpeg' ? 'jpg' : subtype;

    const base64 = imageData.slice(headerMatch[0].length);
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length === 0) {
      return c.json({ success: false, error: 'Empty image' }, 400);
    }
    if (buffer.length > MAX_UPLOAD_BYTES) {
      return c.json({ success: false, error: 'Image too large (max 10MB)' }, 400);
    }

    const random = crypto.randomBytes(8).toString('hex');
    const filename = `img-${Date.now()}-${random}.${ext}`;

    const channelDir = path.join(config.dataDir, 'chat', 'uploads', channelId);
    fs.mkdirSync(channelDir, { recursive: true });
    fs.writeFileSync(path.join(channelDir, filename), buffer);

    return c.json({ success: true, data: { channelId, filename } });
  });

  function uploadDocument(c: Context<{ Variables: Variables }>, channelId: string | undefined, fileData: string, name: string) {
    if (!channelId || typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId)) {
      return c.json({ success: false, error: 'channelId is required' }, 400);
    }
    if (!chatChannelService.getChannel(channelId)) {
      return c.json({ success: false, error: 'Channel not found' }, 404);
    }
    const denied = requireChannelPermission(c, channelId, 'send_messages');
    if (denied) return c.json({ success: false, error: denied }, 403);

    // The type is the EXTENSION's, never the data URL's media type: browsers
    // report '' or a guess for many documents, and the allowlist is by ext.
    const ext = path.extname(name).toLowerCase().replace(/^\./, '');
    if (!ext || !ALLOWED_FILE_MIMES[ext]) {
      return c.json({ success: false, error: `Unsupported file type: ${ext || 'none'}` }, 400);
    }
    const headerMatch = fileData.match(/^data:[\w.+/-]*;base64,/);
    if (!headerMatch) return c.json({ success: false, error: 'Invalid file data URL' }, 400);
    const buffer = Buffer.from(fileData.slice(headerMatch[0].length), 'base64');
    if (buffer.length === 0) return c.json({ success: false, error: 'Empty file' }, 400);
    if (buffer.length > MAX_UPLOAD_BYTES) return c.json({ success: false, error: 'File too large (max 10MB)' }, 400);

    const random = crypto.randomBytes(8).toString('hex');
    const filename = `file-${Date.now()}-${random}-${safeFileName(name, ext)}`;
    const channelDir = path.join(config.dataDir, 'chat', 'uploads', channelId);
    fs.mkdirSync(channelDir, { recursive: true });
    fs.writeFileSync(path.join(channelDir, filename), buffer);
    return c.json({ success: true, data: { channelId, filename } });
  }

  // Per-channel upload retrieval — requires view_channel permission
  api.get('/chat/uploads/:channelId/:filename', (c) => {
    const channelId = c.req.param('channelId');
    const filename = c.req.param('filename');

    if (!CHANNEL_ID_RE.test(channelId)) {
      return c.json({ success: false, error: 'Invalid channelId' }, 400);
    }
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      return c.json({ success: false, error: 'Invalid filename' }, 400);
    }

    const denied = requireChannelPermission(c, channelId, 'view_channel');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const filePath = path.join(config.dataDir, 'chat', 'uploads', channelId, filename);
    if (!fs.existsSync(filePath)) {
      return c.json({ success: false, error: 'File not found' }, 404);
    }

    const served = servedTypeFor(filename);
    if (!served) {
      return c.json({ success: false, error: 'Unsupported file type' }, 400);
    }

    const buffer = fs.readFileSync(filePath);
    return new Response(buffer, {
      headers: {
        'Content-Type': served.mime,
        'Content-Length': String(buffer.length),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': served.disposition,
      },
    });
  });

  // Legacy flat-path retrieval — keeps existing chat-image markers rendering
  // for messages uploaded before per-channel scoping. Auth still required
  // (mounted on /api). Restricted to whitelisted image MIMEs only.
  api.get('/chat/uploads/:filename', (c) => {
    const filename = c.req.param('filename');

    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      return c.json({ success: false, error: 'Invalid filename' }, 400);
    }

    const filePath = path.join(config.dataDir, 'chat', 'uploads', filename);
    if (!fs.existsSync(filePath)) {
      return c.json({ success: false, error: 'File not found' }, 404);
    }

    const extKey = path.extname(filename).toLowerCase().replace(/^\./, '');
    const mime = ALLOWED_IMAGE_MIMES[extKey];
    if (!mime) {
      return c.json({ success: false, error: 'Unsupported file type' }, 400);
    }

    const buffer = fs.readFileSync(filePath);
    return new Response(buffer, {
      headers: {
        'Content-Type': mime,
        'Content-Length': String(buffer.length),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      },
    });
  });

  return api;
}
