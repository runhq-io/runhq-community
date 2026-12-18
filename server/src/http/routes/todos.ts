import { Hono } from 'hono';
import { privateTaskRefusal, visibleTaskActivity } from '../../services/taskPrivacy.js';
import { ONLY_ITS_MEMBER } from '../../services/privacy/JobPrivacy.js';
import type { Context } from 'hono';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { RouteDeps, Variables } from './deps.js';
import type { AttachmentStore } from '../../edition/contracts.js';
import { createPermissionHelpers, resolveSenderInfo } from './deps.js';
import { messageJob, isJobMessageRefusal } from './jobMessage.js';
import type {
  ActivityLogEntry,
  ActivityType,
  CanonicalTask,
  CanonicalTaskActivityEntry,
  CanonicalTaskAttachment,
  CanonicalTaskAttachmentInput,
  CanonicalTaskComment,
  Todo,
  TodoAttachment,
} from '@runhq/server-protocol';
import { isTerminalStatus, isStatusRegression, todoStatusLabel, STATUS_REGRESSION_CODE, workOriginOf } from '@runhq/server-protocol';
import { TaskAttachmentMaterializationService } from '../../services/TaskAttachmentMaterializationService.js';
import type { TodoService } from '../../services/CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import { suggestAgentForTodo } from '../../services/suggestAgentForTodo.js';
import { resolveDefaultJobAgent } from '../../services/defaultJobAgent.js';
import { generateTitleFromDescription } from '../../utils/generateTitleFromDescription.js';
import { isPublishChange, canonicalVisibilityUpdate, effectiveVisibility } from './todoPublish.js';
import { servedUploadType, storedUploadExtension } from '../todoUploadTypes.js';
import { isUploadName, todoUploadDir, todoUploadPath } from '../../services/todoUploadPath.js';
import { projectTicketList } from '../../services/projectTicketList.js';

export function createTodoRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, todoService, canonicalTaskApi, agentEntityService, agentRunner, serverModel, eventBus, jobService, channelService, projectService, serverSettingsService } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission, requireJobPermission } = createPermissionHelpers(config, roleService);
  const NO_ATTACHMENT_STORE = 'This server keeps no ticket attachments';
  /** The edition's attachment store; a server composed without one refuses to keep attachments rather than lose them. */
  const attachmentStorage = (): AttachmentStore => {
    if (!deps.attachmentStore) throw new Error(NO_ATTACHMENT_STORE);
    return deps.attachmentStore;
  };
  const attachmentMaterializer = new TaskAttachmentMaterializationService(deps.db, config.dataDir);
  // One read service per server: its BE snapshot is shared with /api/init.
  const taskReadService = deps.taskReadService ?? (todoService
    ? new WorkspaceTaskReadService(config, canonicalTaskApi, todoService, jobService, eventBus)
    : null);

  /**
   * The project a task belongs to, from the first of these that names one:
   * an explicit `projectId`, the task's own recorded project, its channel's
   * project. Task channels are owned by a project, and every client creation
   * path sends only `channelId`, so without the channel fallback a task is
   * born with no project on the cloud — and the deploy promotion sweep, which
   * lists the cloud's tasks BY PROJECT, never sees it (a merged ticket then
   * stays "merged" through every deploy that ships it).
   *
   * Empty strings are "unset" here, never a project id: the local execution
   * state stores a missing project as `''` (NOT NULL column), and `?? null`
   * would forward that to the cloud as a real value.
   */
  function resolveTaskProjectId(...candidates: Array<string | null | undefined>): string | null {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate !== '') return candidate;
    }
    return null;
  }

  function channelProjectId(channelId: string | null | undefined): string | null {
    if (!channelId) return null;
    return channelService.get(channelId)?.projectId ?? null;
  }

  function canonicalAttachmentToTodoAttachment(
    attachment: CanonicalTaskAttachment,
    localAttachment?: TodoAttachment | null,
  ): TodoAttachment {
    const fallbackFilename = path.basename(attachment.storageKey) || attachment.id;
    return {
      filename: localAttachment?.filename ?? fallbackFilename,
      mimeType: attachment.mimeType,
      originalName: attachment.originalName ?? localAttachment?.originalName ?? undefined,
      storageProvider: attachment.storageProvider,
      storageKey: attachment.storageKey,
      canonicalAttachmentId: attachment.id,
      url: attachment.url ?? null,
    };
  }

  function mergeTodoAttachments(
    localAttachments: TodoAttachment[] | null | undefined,
    canonicalAttachments: CanonicalTaskAttachment[] | null | undefined,
  ): TodoAttachment[] | null {
    if (!canonicalAttachments?.length) return localAttachments ?? null;
    const localByKey = new Map<string, TodoAttachment>();
    for (const attachment of localAttachments ?? []) {
      const key = attachment.storageKey ?? attachment.filename;
      localByKey.set(key, attachment);
    }
    return canonicalAttachments.map((attachment) =>
      canonicalAttachmentToTodoAttachment(
        attachment,
        localByKey.get(attachment.storageKey) ?? localByKey.get(path.basename(attachment.storageKey)),
      ),
    );
  }

  /**
   * A request's attachments name files this workspace stored (`POST /todos/upload`
   * hands back the name) — a bare file name, never a path.
   */
  function invalidAttachments(attachments: unknown): string | null {
    if (attachments === undefined || attachments === null) return null;
    if (!Array.isArray(attachments)) return 'attachments must be a list';
    return attachments.every((attachment) => isUploadName(attachment?.filename))
      ? null
      : 'Invalid attachment file name';
  }

  async function normalizeCanonicalTaskAttachments(
    attachments: TodoAttachment[] | null | undefined,
    visibility: 'public' | 'private',
  ): Promise<{ localAttachments: TodoAttachment[]; canonicalAttachments: CanonicalTaskAttachmentInput[] }> {
    const sourceAttachments = attachments ?? [];
    const publish = visibility === 'public';
    const localAttachments = await Promise.all(sourceAttachments.map((attachment) =>
      attachmentStorage().storeUpload(attachment, { publish }),
    ));

    return {
      localAttachments,
      canonicalAttachments: localAttachments.map((attachment) => ({
        storageProvider: attachment.storageProvider ?? 'workspace-local',
        storageKey: attachment.storageKey ?? `todo/uploads/${attachment.filename}`,
        mimeType: attachment.mimeType,
        originalName: attachment.originalName ?? null,
      })),
    };
  }

  function toActivityEntryFromCanonicalComment(comment: CanonicalTaskComment): ActivityLogEntry {
    return {
      id: comment.id,
      todoId: comment.taskId,
      type: 'comment',
      content: comment.content,
      attachments: (comment.attachments ?? []).map((attachment) => canonicalAttachmentToTodoAttachment(attachment)),
      createdBy: comment.createdById ?? null,
      createdByName: comment.createdByName ?? null,
      createdAt: Date.parse(comment.createdAt),
    };
  }

  function toActivityEntryFromCanonicalActivity(entry: CanonicalTaskActivityEntry): ActivityLogEntry {
    return {
      id: entry.id,
      todoId: entry.taskId,
      type: entry.type,
      content: entry.content ?? null,
      metadata: entry.metadata ?? null,
      attachments: (entry.attachments ?? []).map((attachment) => canonicalAttachmentToTodoAttachment(attachment)),
      createdBy: entry.createdById ?? null,
      createdByName: entry.createdByName ?? null,
      createdAt: Date.parse(entry.createdAt),
    };
  }

  async function listCanonicalFeed(todo: Todo): Promise<ActivityLogEntry[]> {
    const [comments, activity] = await Promise.all([
      canonicalTaskApi.listComments(todo.canonicalTaskId!),
      canonicalTaskApi.listActivity(todo.canonicalTaskId!),
    ]);
    return toActivityFeed(comments, activity);
  }

  /** A task's comments and activity as one feed, oldest first. */
  function toActivityFeed(comments: CanonicalTaskComment[], activity: CanonicalTaskActivityEntry[]): ActivityLogEntry[] {
    return [
      ...comments.map((comment) => toActivityEntryFromCanonicalComment(comment)),
      ...activity.map((entry) => toActivityEntryFromCanonicalActivity(entry)),
    ].sort((a, b) => a.createdAt - b.createdAt);
  }

  async function getTodoForRead(todoId: string, userId?: string): Promise<Todo | null> {
    if (!taskReadService) return null;
    return taskReadService.get(todoId, userId);
  }

  /**
   * A task a private (browser) job works is read by that job's coder while it drives its member's own browser: its
   * text, its comments and their attachments are instructions to it. While the job is private (shared or not), only
   * its member may change the task's content or write on it — anyone else would be steering their browser. Null when
   * `userId` may; the refusal otherwise. Every route that edits a task's content or comments asks this first.
   */
  function privateJobEditRefusal(todo: Todo, userId: string | null | undefined): { error: string; code: 'job_private' } | null {
    return privateTaskRefusal(deps.jobPrivacy, jobService, todo, userId);
  }

  async function getTodoForMutation(
    todoId: string,
    userId?: string,
  ): Promise<{ todo: Todo | null; executionState: ReturnType<TodoService['getCanonicalTaskExecutionState']> }> {
    if (!todoService) return { todo: null, executionState: null };
    const todo = await getTodoForRead(todoId, userId);
    if (!todo) return { todo: null, executionState: null };
    const executionState = todo.canonicalTaskId
      ? todoService.getCanonicalTaskExecutionState(todo.id) ?? todoService.getCanonicalTaskExecutionState(todo.canonicalTaskId)
      : null;
    return { todo, executionState };
  }

  async function promoteCanonicalTaskAttachments(taskId: string): Promise<void> {
    const [task, comments, activity] = await Promise.all([
      canonicalTaskApi.getTask(taskId),
      canonicalTaskApi.listComments(taskId),
      canonicalTaskApi.listActivity(taskId),
    ]);

    const attachments = [
      ...(task?.attachments ?? []),
      ...comments.flatMap((comment) => comment.attachments ?? []),
      ...activity.flatMap((entry) => entry.attachments ?? []),
    ].filter((attachment): attachment is CanonicalTaskAttachment =>
      attachment.storageProvider === 'workspace-local' && !!attachment.id,
    );

    for (const attachment of attachments) {
      await attachmentStorage().promoteCanonicalAttachment(attachment);
    }
  }

  async function demoteCanonicalTaskAttachments(todo: Todo): Promise<void> {
    if (!todo.canonicalTaskId) return;

    const [task, comments, activity] = await Promise.all([
      canonicalTaskApi.getTask(todo.canonicalTaskId),
      canonicalTaskApi.listComments(todo.canonicalTaskId),
      canonicalTaskApi.listActivity(todo.canonicalTaskId),
    ]);

    const demoteAttachments = async (canonicalAttachments: CanonicalTaskAttachment[] | null | undefined) => {
      for (const attachment of canonicalAttachments ?? []) {
        if (attachment.storageProvider === 'workspace-local' || !attachment.id) continue;
        const localAttachment = await attachmentMaterializer.ensureMaterialized(attachment);
        await attachmentStorage().demoteCanonicalAttachment(attachment, {
          filename: localAttachment.filename,
          mimeType: localAttachment.mimeType || attachment.mimeType,
          originalName: localAttachment.originalName ?? undefined,
        });
      }
    };

    await demoteAttachments(task?.attachments);
    for (const comment of comments) await demoteAttachments(comment.attachments);
    for (const entry of activity) await demoteAttachments(entry.attachments);
  }

  api.get('/todos', async (c) => {
    if (!taskReadService) return c.json({ success: false, error: 'Task service not available' }, 503);
    const channelId = c.req.query('channelId');
    const projectId = c.req.query('tankId');
    const userId = c.get('userId') ?? undefined;
    const includeArchived = c.req.query('includeArchived') === 'true';
    const filters = channelId ? { channelId, includeArchived, userId }
      : projectId ? { projectId, includeArchived, userId }
      : { serverId: c.req.query('serverId') || config.serverId, includeArchived, userId };
    // A page of list-shaped rows, newest first — the continuation of the lean
    // init: `q` searches title + body server-side (rows carry no body),
    // `settled=1` pages the done-or-beyond todos the init did not carry.
    // `{ data, total }`: `total` is the size of the whole match, for "load more".
    const limitRaw = c.req.query('limit');
    if (limitRaw !== undefined || c.req.query('q') !== undefined) {
      const limit = Math.min(Math.max(parseInt(limitRaw ?? '100', 10) || 100, 1), 500);
      const offset = Math.max(parseInt(c.req.query('offset') ?? '0', 10) || 0, 0);
      const page = await taskReadService.listPage(filters, { q: c.req.query('q'), settledOnly: c.req.query('settled') === '1', archivedOnly: c.req.query('archived') === '1', limit, offset });
      return c.json({ success: true, data: page.todos, total: page.total });
    }
    // `shape=lean`: the same window the lean init carries for this scope —
    // list-shaped rows of the active todos and the recently settled ones. The
    // web client's refresh on opening a todo tab; older rows are paged in.
    if (c.req.query('shape') === 'lean') {
      const { todos } = await taskReadService.listForHydration(filters);
      return c.json({ success: true, data: todos });
    }
    // The UI's list: served from the last BE answer and refreshed behind it
    // (see WorkspaceTaskReadService.listForClients); a local edit invalidates.
    const todos = await taskReadService.listForClients(filters);
    return c.json({ success: true, data: todos });
  });

  // --- File uploads (must be before /:id routes) ---

  const MAX_UPLOAD_SIZE = 50 * 1024 * 1024; // 50 MB

  api.post('/todos/upload', async (c) => {
    if (config.authMode !== 'none' && !c.get('userId')) {
      return c.json({ success: false, error: 'Permission denied' }, 403);
    }

    if (!deps.attachmentStore) return c.json({ success: false, error: NO_ATTACHMENT_STORE }, 503);

    const contentType = (c.req.header('content-type') || c.req.header('Content-Type') || '').toLowerCase();
    const uploadDir = todoUploadDir(config.dataDir);
    fs.mkdirSync(uploadDir, { recursive: true });

    let mimeType: string;
    let buffer: Buffer;
    let originalName: string | undefined;

    const isMultipart = contentType.includes('multipart') || contentType.includes('form-data');

    if (isMultipart) {
      const formData = await c.req.raw.formData();
      const file = formData.get('file');
      if (!file || !(file instanceof globalThis.File)) {
        return c.json({ success: false, error: 'file field is required' }, 400);
      }
      if (file.size > MAX_UPLOAD_SIZE) {
        return c.json({ success: false, error: `File too large (max ${MAX_UPLOAD_SIZE / 1024 / 1024} MB)` }, 400);
      }
      mimeType = file.type || 'application/octet-stream';
      const formOrigName = formData.get('originalName');
      originalName = (typeof formOrigName === 'string' ? formOrigName : file.name) || undefined;
      buffer = Buffer.from(await file.arrayBuffer());
    } else {
      let body: any;
      try { body = await c.req.json(); } catch (e) {
        return c.json({ success: false, error: `Invalid request body (content-type: ${contentType})` }, 400);
      }
      const dataUrl = body.fileData || body.imageData;
      originalName = (body as any).originalName as string | undefined;

      if (!dataUrl || typeof dataUrl !== 'string') {
        return c.json({ success: false, error: 'fileData is required' }, 400);
      }
      const dataUrlMatch = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
      if (!dataUrlMatch) {
        return c.json({ success: false, error: 'Invalid data URL format' }, 400);
      }
      mimeType = dataUrlMatch[1];
      buffer = Buffer.from(dataUrlMatch[2], 'base64');
      if (buffer.length > MAX_UPLOAD_SIZE) {
        return c.json({ success: false, error: `File too large (max ${MAX_UPLOAD_SIZE / 1024 / 1024} MB)` }, 400);
      }
    }

    // Any type is accepted; how it is served back is todoUploadTypes' call.
    const ext = storedUploadExtension(mimeType, originalName);
    const prefix = mimeType.startsWith('image/') ? 'img' : 'file';
    const random = crypto.randomBytes(12).toString('hex');
    const filename = `${prefix}-${Date.now()}-${random}.${ext}`;
    fs.writeFileSync(path.join(uploadDir, filename), buffer);
    const storedAttachment = await attachmentStorage().storeUpload(
      { filename, mimeType, ...(originalName ? { originalName } : {}) },
      { publish: false },
    );

    return c.json({ success: true, data: storedAttachment });
  });

  api.get('/todos/uploads-path', (c) => {
    const uploadsPath = todoUploadDir(config.dataDir);
    return c.json({ success: true, data: { path: uploadsPath } });
  });

  api.get('/todos/:id', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const userId = c.get('userId') ?? undefined;
    let todo = await getTodoForRead(c.req.param('id'), userId);
    if (!todo) return c.json({ success: false, error: 'Todo not found' }, 404);
    return c.json({ success: true, data: todo });
  });

  api.post('/todos', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const body = await c.req.json();
    // Normalize: trim whitespace from title/description, treat whitespace-only as empty
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    const attachmentsError = invalidAttachments(body.attachments);
    if (attachmentsError) return c.json({ success: false, error: attachmentsError }, 400);
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!title && !description && !hasAttachments) {
      console.warn('[Todos] POST /todos 400: title, description, or attachments required. Body keys:', Object.keys(body));
      return c.json({ success: false, error: 'title, description, or attachments required' }, 400);
    }
    if (!body.channelId && !body.tankId && !body.projectId) {
      console.warn('[Todos] POST /todos 400: channelId or projectId required. Body keys:', Object.keys(body));
      return c.json({ success: false, error: 'channelId or projectId is required' }, 400);
    }
    // Write back normalized values
    body.title = title;
    body.description = description || undefined;
    // A task filed against a PROJECT (no channel named) belongs on that
    // project's ticket list, which only this workspace knows for certain —
    // the client files by project rather than by a channel it may not hold
    // (see projectTicketList). Without a list the task would exist but appear
    // on no list, so a project without one gets it back.
    if (!body.channelId) {
      const projectId = resolveTaskProjectId(body.projectId, body.tankId);
      const ticketList = projectId
        ? projectTicketList({
            serverId: config.serverId,
            channelService,
            projectExists: (id) => !!projectService?.get(id),
            eventBus,
          }, projectId)
        : null;
      if (ticketList) body.channelId = ticketList.id;
    }
    // Auto-generate title from description if not provided.
    //
    // Auth: prefer the request's own bearer token. The cached
    // `agentRunner.getLatestAuthToken()` returns the FIRST token in
    // insertion order — on servers where no agent has ever run, that's
    // undefined; on servers where the first cached session has expired,
    // it's a dead token. Either case makes the BE proxy 401, the LLM call
    // fails, and we fall back to the first-5-words word-slice. The current
    // request always has a fresh token (the user just authenticated to
    // make this call), so use it directly.
    if (!title && description) {
      const wordCount = description.split(/\s+/).filter(Boolean).length;
      const authHeader = c.req.header('Authorization');
      const authToken = authHeader?.startsWith('Bearer ')
        ? authHeader.slice(7)
        : agentRunner?.getLatestAuthToken?.();
      body.title = wordCount > 6
        ? await generateTitleFromDescription(description, {
            model: serverModel ?? null,
            anthropicApiKey: config.anthropicApiKey,
            authToken,
          })
        : description;
    }
    const userId = c.get('userId') ?? undefined;
    const userName = c.get('userName') ?? undefined;
    let requestedVisibility: 'public' | 'private';
    if (body.visibility === 'public' || body.visibility === 'private') {
      requestedVisibility = body.visibility;
    } else {
      const channel = body.channelId ? channelService.get(body.channelId) : null;
      requestedVisibility = channel?.todoConfig?.defaultVisibility ?? 'private';
    }
    const workspaceProjectId = resolveTaskProjectId(body.projectId, channelProjectId(body.channelId));
    const normalizedAttachments = await normalizeCanonicalTaskAttachments(body.attachments, requestedVisibility);
    body.attachments = normalizedAttachments.localAttachments;
    const canonicalTask = await canonicalTaskApi.createTask({
      workspaceProjectId,
      workspaceChannelId: body.channelId ?? null,
      title: body.title,
      description: body.description ?? null,
      status: 'pending',
      visibility: requestedVisibility,
      isPublished: true,
      sourceType: body.sourceType === 'widget' ? 'widget' : 'workspace',
      // The tool filing the task for the person, when one is: the jobs
      // started for it inherit it (POST /jobs) and show as system jobs.
      origin: workOriginOf(body.origin),
      createdByType: userId ? 'member' : 'system',
      createdById: userId ?? null,
      createdByName: userName ?? null,
      commentsDisabled: !!body.commentsDisabled,
      useWorktree: !!body.useWorktree,
      // A task is always a plain task now. `scheduled` / `delayed` were a
      // second, weaker scheduler that ran on this box's own tick and so never
      // fired while the workspace was suspended; recurring work is an agent
      // chat automation, held in the cloud, which wakes the machine to
      // deliver it. An older client still sending the field gets a regular
      // task rather than a row nothing will ever fire.
      type: 'regular',
      schedule: null,
      scheduledAt: null,
      timezone: null,
      attachments: normalizedAttachments.canonicalAttachments,
    });
    const executionState = todoService.ensureCanonicalTaskExecutionState(canonicalTask);
    let todo = taskReadService ? await taskReadService.get(executionState.todoId, userId) : null;
    if (!todo) return c.json({ success: false, error: 'Failed to create todo' }, 500);
    eventBus?.emit('todo:change', todo, 'created');
    try {
      const entry = await canonicalTaskApi.addActivity(canonicalTask.id, {
        type: 'task_created',
        createdByType: userId ? 'member' : 'system',
        createdById: userId ?? null,
        createdByName: userName ?? null,
      });
      eventBus?.emit('activity:created', toActivityEntryFromCanonicalActivity(entry));
    } catch (error) {
      console.warn(`[Todos] Failed to record canonical task_created for ${canonicalTask.id}:`, error);
    }
    return c.json({ success: true, data: todo }, 201);
  });

  api.patch('/todos/:id', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const userId = c.get('userId');
    const userName = c.get('userName');
    const { todo: existing } = await getTodoForMutation(c.req.param('id'), userId ?? undefined);
    if (!existing) return c.json({ success: false, error: 'Todo not found' }, 404);
    const privateRefusal = privateJobEditRefusal(existing, userId);
    if (privateRefusal) return c.json({ success: false, ...privateRefusal }, 403);
    const isCreator = userId && existing.createdBy === userId;
    if (!isCreator) {
      const permErr = requireServerPermission(c, 'manage_todos');
      if (permErr) return c.json({ success: false, error: permErr }, 403);
    }
    const body = await c.req.json();
    const existingSnap = { visibility: (existing.visibility ?? 'private') as 'public' | 'private', isPublished: existing.isPublished ?? true };
    // Publishing/unpublishing is admin-only — creators do NOT bypass this.
    if (isPublishChange(body, existingSnap)) {
      const pubPermErr = requireServerPermission(c, 'manage_todos');
      if (pubPermErr) return c.json({ success: false, error: pubPermErr }, 403);
    }
    const attachmentsError = invalidAttachments(body.attachments);
    if (attachmentsError) return c.json({ success: false, error: attachmentsError }, 400);
    const targetVisibility = effectiveVisibility(body, existingSnap);
    const normalizedAttachments = body.attachments !== undefined
      ? await normalizeCanonicalTaskAttachments(body.attachments, targetVisibility)
      : null;
    if (normalizedAttachments) body.attachments = normalizedAttachments.localAttachments;

    if (!existing.canonicalTaskId) return c.json({ success: false, error: 'Task not linked to canonical record' }, 404);
    if (existing.visibility !== 'public' && targetVisibility === 'public') {
      await promoteCanonicalTaskAttachments(existing.canonicalTaskId);
    }
    if (existing.visibility === 'public' && targetVisibility !== 'public') {
      await demoteCanonicalTaskAttachments(existing);
    }
    const projectIdForUpdate = resolveTaskProjectId(
      body.projectId,
      existing.projectId,
      channelProjectId(body.channelId ?? existing.channelId),
    );
    const projectForUpdate = projectIdForUpdate && projectService ? projectService.get(projectIdForUpdate) : null;
    const projectNameForUpdate = projectForUpdate?.name ?? null;

    // A status write that would throw away a shipping fact (PR merged, deploy N
    // succeeded) is allowed — the user may genuinely decide a shipped task is
    // only "Done" after all — but it is a one-way door: no later deploy can put
    // the shipped status back. So it is never performed on an unconfirmed
    // request. Callers that mean it re-send with `confirmStatusRegression`,
    // which is what the client's confirmation prompt does; everyone else gets a
    // 409 naming exactly what would be lost, rather than a silent overwrite (the
    // original bug) or a silently dropped click.
    const requestedStatus = body.status;
    const deployEnvironments = projectForUpdate?.deployConfig?.environments ?? [];
    const effectiveStatus = requestedStatus ?? existing.status;
    if (requestedStatus !== undefined && isStatusRegression(existing.status, requestedStatus, deployEnvironments)) {
      if (body.confirmStatusRegression !== true) {
        const fromLabel = todoStatusLabel(existing.status, deployEnvironments);
        const toLabel = todoStatusLabel(requestedStatus, deployEnvironments);
        return c.json({
          success: false,
          code: STATUS_REGRESSION_CODE,
          error: `This task is already ${fromLabel}. Moving it to ${toLabel} discards that, and no future deploy will restore it.`,
          data: { from: existing.status, to: requestedStatus, fromLabel, toLabel },
        }, 409);
      }
      console.warn(
        `[Todos] Confirmed status regression for ${existing.id}: ${existing.status} → ${requestedStatus} ` +
        `(user ${userId ?? 'unknown'}); the shipped status is not recoverable from a later deploy`,
      );
    }

    await canonicalTaskApi.updateTask(existing.canonicalTaskId, {
      workspaceProjectId: projectIdForUpdate,
      workspaceProjectName: projectNameForUpdate,
      workspaceChannelId: body.channelId ?? existing.channelId ?? null,
      title: body.title ?? existing.title,
      description: body.description ?? existing.description ?? null,
      status: effectiveStatus,
      visibility: canonicalVisibilityUpdate(body, existingSnap),
      isPublished: body.isPublished,
      commentsDisabled: body.commentsDisabled ?? existing.commentsDisabled ?? false,
      // See the create path: task scheduling is retired, so an update never
      // ARMS one — the body cannot set these any more. What a legacy row
      // already carries is passed through untouched: those rows are carried
      // over to chat automations on boot (`migrateScheduledTodos`), and that
      // migration is the only thing allowed to clear them. Resetting them
      // here would quietly destroy a schedule the migration had deliberately
      // left in place for an operator to look at.
      type: existing.type,
      schedule: existing.schedule ?? null,
      scheduledAt: existing.scheduledAt ?? null,
      timezone: existing.timezone ?? null,
      attachments: normalizedAttachments?.canonicalAttachments,
      archivedAt: body.isArchived === true ? new Date().toISOString() : (body.isArchived === false ? null : undefined),
      deletedAt: body.isDeleted === true ? new Date().toISOString() : (body.isDeleted === false ? null : undefined),
      completedAt: requestedStatus
        ? (isTerminalStatus(effectiveStatus) ? new Date().toISOString() : null)
        : undefined,
      ...(body.moderationStatus !== undefined && { moderationStatus: body.moderationStatus }),
      // Reject signal: a moderator rejecting a ticket sends `status:'cancelled'`
      // with `rejected:true`. Forwarding this to the BE stamps `rejected_at`,
      // which fires the down-voter reward + up-voter vote-hold economics. A plain
      // cancel (no `rejected`) stays an author withdrawal — no reward.
      ...(body.rejected !== undefined && { rejected: body.rejected }),
      // Notification recipient tracking: when a user PATCHes a task, they
      // become the "last interactor". If they later mark it done themselves,
      // the BE-side self-suppression skips notifying them. If the agent
      // later flips it to needs_review/done, the BE notifies this user.
      ...(userId ? { last_interactor_user_id: userId } : {}),
      // Tell the BE this PATCH was initiated by a user, not the agent loop.
      // Without this the BE server-token route defaults to actor=agent and
      // self-suppression never triggers — the user gets a notification for
      // their own mark-as-done action.
      ...(userId ? { actingUserId: userId } : {}),
    });
    if (body.isPinned !== undefined) {
      todoService.updateCanonicalTaskExecutionState(existing.id, { isPinned: body.isPinned } as any);
    }
    const todo = await getTodoForRead(existing.id, userId ?? undefined);
    if (!todo) return c.json({ success: false, error: 'Todo not found' }, 404);
    eventBus?.emit('todo:change', todo, 'updated', {
      oldStatus: body.status !== undefined && existing.status !== todo.status ? existing.status : undefined,
    });
    // Log activity for status changes, archive, delete
    const activityEvents: Array<{ type: string; metadata?: Record<string, unknown> }> = [];
    if (effectiveStatus !== existing.status) {
      activityEvents.push({ type: 'status_change', metadata: { from: existing.status, to: effectiveStatus } });
    }
    if (body.isArchived !== undefined && body.isArchived !== existing.isArchived) {
      activityEvents.push({ type: body.isArchived ? 'task_archived' : 'task_unarchived' });
    }
    if (isPublishChange(body, existingSnap)) {
      activityEvents.push({ type: body.isPublished ? 'task_published' : 'task_unpublished' });
    }
    if (body.isDeleted !== undefined && body.isDeleted && !existing.isDeleted) {
      activityEvents.push({ type: 'task_deleted' });
    }
    for (const event of activityEvents) {
      try {
        const entry = await canonicalTaskApi.addActivity(todo.canonicalTaskId!, {
          type: event.type,
          metadata: event.metadata,
          createdByType: userId ? 'member' : 'system',
          createdById: userId ?? null,
          createdByName: userName ?? null,
        });
        eventBus?.emit('activity:created', toActivityEntryFromCanonicalActivity(entry));
      } catch (error) {
        console.warn(`[Todos] Failed to record canonical ${event.type} for ${todo.canonicalTaskId}:`, error);
      }
    }
    return c.json({ success: true, data: todo });
  });

  api.delete('/todos/:id', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const userId = c.get('userId');
    const { todo } = await getTodoForMutation(c.req.param('id'), userId ?? undefined);
    if (!todo || !todo.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    const privateRefusal = privateJobEditRefusal(todo, userId);
    if (privateRefusal) return c.json({ success: false, ...privateRefusal }, 403);
    const isCreator = userId && todo.createdBy === userId;
    if (!isCreator) {
      const permErr = requireServerPermission(c, 'manage_todos');
      if (permErr) return c.json({ success: false, error: permErr }, 403);
    }
    await canonicalTaskApi.updateTask(todo.canonicalTaskId, {
      deletedAt: new Date().toISOString(),
    });
    todoService.deleteCanonicalTaskExecutionState(todo.id);
    eventBus?.emit('todo:change', todo, 'deleted');
    return c.json({ success: true });
  });

  api.post('/todos/:id/upvote', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Authentication required' }, 401);
    const { todo } = await getTodoForMutation(c.req.param('id'), userId);
    if (!todo || !todo.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    if (todo.upvotedByMe) {
      await canonicalTaskApi.removeUpvote(todo.canonicalTaskId, { voterId: userId, voterType: 'member' });
    } else {
      await canonicalTaskApi.addUpvote(todo.canonicalTaskId, { voterId: userId, voterType: 'member' });
    }
    const updatedTodo = await getTodoForRead(todo.id, userId);
    if (!updatedTodo) return c.json({ success: false, error: 'Todo not found' }, 404);
    eventBus?.emit('todo:change', updatedTodo, 'upvoted');
    return c.json({ success: true, data: updatedTodo });
  });

  // --- Comments ---

  // Returns the canonical activity feed for each todo (status changes, comments,
  // agent assignments, etc.). Despite the legacy 'batch-comments' alias below,
  // this returns full ActivityLogEntry[], not just comment entries.
  async function handleBatchActivity(c: Context<{ Variables: Variables }>) {
    const body = await c.req.json();
    const todoIds = body.todoIds;
    if (!Array.isArray(todoIds) || todoIds.length === 0) return c.json({ success: false, error: 'todoIds required' }, 400);
    if (todoIds.length > 500) return c.json({ success: false, error: 'Max 500 todos per batch' }, 400);
    if (!todoIds.every((id: unknown) => typeof id === 'string')) return c.json({ success: false, error: 'todoIds must be strings' }, 400);
    const userId = c.get('userId') ?? undefined;
    // ONE cloud request for the whole batch (WorkspaceTaskReadService.getFeeds).
    // Reading each task, then its comments and activity, one task at a time sent
    // ~12 cloud queries per task for up to 500 tasks at once, enough to overload
    // the cloud API.
    const feeds = taskReadService ? await taskReadService.getFeeds(todoIds, userId) : new Map();
    const result: Record<string, ActivityLogEntry[]> = {};
    for (const todoId of todoIds as string[]) {
      const feed = feeds.get(todoId);
      result[todoId] = feed?.todo.canonicalTaskId
        ? visibleTaskActivity(deps.jobPrivacy, feed.todo.id, toActivityFeed(feed.comments, feed.activity), c.get('userId'))
        : [];
    }
    return c.json({ success: true, data: result });
  }

  api.post('/todos/batch-activity', handleBatchActivity);

  // Deprecated alias — same handler, kept for older client builds in flight.
  // Remove once no client calls /api/todos/batch-comments anymore.
  api.post('/todos/batch-comments', handleBatchActivity);

  api.get('/todos/:id/comments', async (c) => {
    const userId = c.get('userId') ?? undefined;
    const todo = await getTodoForRead(c.req.param('id'), userId);
    if (!todo || !todo.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    const comments = visibleTaskActivity(deps.jobPrivacy, todo.id, await listCanonicalFeed(todo), c.get('userId'));
    return c.json({ success: true, data: comments });
  });

  /**
   * The bytes of one of a task's attachments (on the task or on a comment the
   * caller may read), served from this workspace's origin.
   *
   * A stored attachment's `url` is a presigned object-storage link: an <img>
   * or a new tab loads it fine, but the bucket sends no CORS headers, so the
   * app cannot READ it — `fetch()` from the client app's origin is refused, and "Copy
   * image" failed on every widget-reported screenshot. This route hands the
   * page the same bytes from an origin it may read, through the materialized
   * local copy (fetched once from the presigned link, server-side, where CORS
   * does not apply — the same copy the coder reads).
   */
  api.get('/todos/:id/attachments/:attachmentId/content', async (c) => {
    const userId = c.get('userId') ?? undefined;
    const todo = await getTodoForRead(c.req.param('id'), userId);
    if (!todo) return c.json({ success: false, error: 'Todo not found' }, 404);
    const attachmentId = c.req.param('attachmentId');
    const isIt = (attachment: TodoAttachment) => attachment.canonicalAttachmentId === attachmentId;
    let attachment = todo.attachments?.find(isIt);
    if (!attachment && todo.canonicalTaskId) {
      const feed = visibleTaskActivity(deps.jobPrivacy, todo.id, await listCanonicalFeed(todo), userId);
      attachment = feed.flatMap((entry) => entry.attachments ?? []).find(isIt);
    }
    if (!attachment) return c.json({ success: false, error: 'Attachment not found' }, 404);

    let local: TodoAttachment;
    try {
      local = await attachmentMaterializer.ensureMaterialized(attachment);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[todos] attachment ${attachmentId} of ${todo.id} could not be fetched from storage: ${reason}`);
      return c.json({ success: false, error: `Attachment could not be fetched from storage: ${reason}` }, 502);
    }
    const filePath = attachmentMaterializer.getExistingLocalPath(local);
    if (!filePath) return c.json({ success: false, error: 'Attachment not available' }, 502);
    const served = servedUploadType(local.filename);
    const body = await fs.promises.readFile(filePath);
    return new Response(body, {
      headers: {
        'Content-Type': served.contentType,
        'Content-Length': String(body.length),
        'Cache-Control': 'private, max-age=3600',
        ...served.headers,
      },
    });
  });

  /**
   * Record a person's comment on a task: validate, store its attachments,
   * write it to the canonical task and announce it. Shared by the plain comment
   * route and the continue route, which also hands the comment to the task's
   * job. Returns the entry plus the attachments as stored on this workspace.
   */
  async function postComment(
    c: Context<{ Variables: Variables }>,
    todo: Todo,
    body: { content?: unknown; attachments?: unknown },
  ): Promise<{ entry: ActivityLogEntry; attachments: TodoAttachment[] } | { error: string; status: 400 | 403 | 404 }> {
    if (!todo.canonicalTaskId) return { error: 'Todo not found', status: 404 };
    if (todo.commentsDisabled) return { error: 'Comments are disabled for this task', status: 403 };
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    const attachmentsError = invalidAttachments(body.attachments);
    if (attachmentsError) return { error: attachmentsError, status: 400 };
    const attachments = Array.isArray(body.attachments) ? body.attachments as TodoAttachment[] : [];
    if (!content && attachments.length === 0) return { error: 'content or attachments required', status: 400 };
    const userId = c.get('userId') ?? undefined;
    const userName = c.get('userName') ?? undefined;
    const normalizedAttachments = await normalizeCanonicalTaskAttachments(
      attachments,
      todo.visibility === 'public' ? 'public' : 'private',
    );
    const comment = await canonicalTaskApi.addComment(todo.canonicalTaskId, {
      content,
      createdByType: userId ? 'member' : 'system',
      createdById: userId ?? null,
      createdByName: userName ?? null,
      attachments: normalizedAttachments.canonicalAttachments,
    });
    const entry = toActivityEntryFromCanonicalComment(comment);
    eventBus?.emit('activity:created', entry);
    return { entry, attachments: normalizedAttachments.localAttachments };
  }

  api.post('/todos/:id/comments', async (c) => {
    const userId = c.get('userId') ?? undefined;
    const { todo } = await getTodoForMutation(c.req.param('id'), userId);
    if (!todo || !todo.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    const privateRefusal = privateJobEditRefusal(todo, userId);
    if (privateRefusal) return c.json({ success: false, ...privateRefusal }, 403);
    const posted = await postComment(c, todo, await c.req.json());
    if ('error' in posted) return c.json({ success: false, error: posted.error }, posted.status);
    return c.json({ success: true, data: posted.entry }, 201);
  });

  /**
   * Write on a task and have its job carry on from it.
   *
   * A task and the job that works it are one piece of work: the comment is
   * recorded on the task like any other (the reporter and the team see it in
   * the activity), and the same words go to the job's coder, which resumes its
   * session — `--resume` of the job's own conversation, the worktree and branch
   * it left — even when the job closed and was archived after a deploy. A
   * resumed round that then does real work moves a shipped task back to
   * In progress (see resumedRoundTicketSync).
   *
   * Refused up front (nothing recorded) when the task has no job or the caller
   * may not drive jobs; a job that cannot be driven right now still keeps the
   * comment, and `job.dispatched: false` says nothing is working on it.
   */
  api.post('/todos/:id/continue', async (c) => {
    const userId = c.get('userId') ?? undefined;
    const { todo } = await getTodoForMutation(c.req.param('id'), userId);
    if (!todo || !todo.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    const jobId = todo.jobId ?? null;
    const continued = jobId ? jobService?.get(jobId) : null;
    if (!jobId || !continued) {
      return c.json({ success: false, error: 'This task has no job to continue' }, 409);
    }
    // Driving the job: its own people whatever their roles, else `manage_jobs` (requireJobPermission).
    const permErr = requireJobPermission(c, continued, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    // Refused before the comment is recorded: the comment alone would be an instruction the job reads.
    const privateRefusal = privateJobEditRefusal(todo, userId);
    if (privateRefusal) return c.json({ success: false, ...privateRefusal }, 403);

    const body = await c.req.json();
    const posted = await postComment(c, todo, body);
    if ('error' in posted) return c.json({ success: false, error: posted.error }, posted.status);

    const sender = resolveSenderInfo(c, body);
    const outcome = await messageJob(deps, {
      jobId,
      instruction: await jobInstructionFromComment(posted.entry.content ?? '', posted.attachments),
      reopenSummary: 'Reopened by a comment on its task',
      logTag: 'task-comment',
      sender: { senderId: sender?.senderId ?? 'system', senderName: sender?.senderName ?? 'RunHQ' },
      actingUserId: userId ?? null,
    });
    const job = isJobMessageRefusal(outcome)
      ? { jobId, dispatched: false, error: outcome.error }
      : outcome;
    return c.json({ success: true, data: { comment: posted.entry, job } }, 201);
  });

  /**
   * The coder reads files, not chat thumbnails: a comment's images are handed
   * over as paths on this workspace, the way a job's starting prompt lists the
   * task's own attachments (TaskExecutionContextService).
   */
  async function jobInstructionFromComment(content: string, attachments: TodoAttachment[]): Promise<string> {
    const lines: string[] = [];
    for (const attachment of attachments) {
      try {
        const materialized = await attachmentMaterializer.ensureMaterialized(attachment);
        lines.push(`- ${todoUploadPath(config.dataDir, materialized.filename)}`);
      } catch {
        lines.push(`- [attachment unavailable locally: ${attachment.originalName || attachment.filename}]`);
      }
    }
    if (lines.length === 0) return content;
    return [content, `Attached:\n${lines.join('\n')}`].filter(Boolean).join('\n\n');
  }

  api.delete('/todos/:id/comments/:commentId', async (c) => {
    const isOwner = c.get('isOwner');
    const userId = c.get('userId') ?? undefined;
    const todo = await getTodoForRead(c.req.param('id'), userId);
    if (!todo || !todo.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    const privateRefusal = privateJobEditRefusal(todo, userId);
    if (privateRefusal) return c.json({ success: false, ...privateRefusal }, 403);

    const comments = await canonicalTaskApi.listComments(todo.canonicalTaskId);
    const comment = comments.find((entry) => entry.id === c.req.param('commentId'));
    if (!comment) return c.json({ success: false, error: 'Comment not found' }, 404);
    const isCreator = !!userId && comment.createdById === userId;
    if (!isOwner && !isCreator) {
      const permErr = requireServerPermission(c, 'manage_todos');
      if (permErr) return c.json({ success: false, error: permErr }, 403);
    }
    await canonicalTaskApi.deleteComment(todo.canonicalTaskId, comment.id);
    eventBus?.emit('activity:deleted', comment.id, todo.id);
    return c.json({ success: true });
  });

  api.post('/todos/generate-title', async (c) => {
    const body = await c.req.json();
    const description = body.description?.trim();
    if (!description) return c.json({ success: false, error: 'description is required' }, 400);
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : agentRunner?.getLatestAuthToken?.();
    const title = await generateTitleFromDescription(description, {
      model: serverModel ?? null,
      anthropicApiKey: config.anthropicApiKey,
      authToken,
    });
    return c.json({ success: true, data: { title } });
  });

  api.post('/todos/reorder', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_todos');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!Array.isArray(body.todoIds)) return c.json({ success: false, error: 'todoIds array required' }, 400);
    const resolvedIds: string[] = [];
    for (const todoId of body.todoIds) {
      const { todo } = await getTodoForMutation(todoId);
      if (todo) resolvedIds.push(todo.id);
    }
    todoService.reorder(resolvedIds);
    return c.json({ success: true });
  });

  // --- Activity Log (server-wide feed; `projectId` narrows to one project's tasks) ---

  api.get('/activity-log', async (c) => {
    const projectId = c.req.query('projectId') || undefined;
    const userId = c.req.query('userId') || undefined;
    const type = c.req.query('type') || undefined;
    const limit = parseInt(c.req.query('limit') || '20', 10);
    const offset = parseInt(c.req.query('offset') || '0', 10);
    const excludeAgents = c.req.query('excludeAgents') === 'true';
    const data = await canonicalTaskApi.listServerActivity({ projectId, userId, type, excludeAgents, limit, offset });
    // Translate BE's canonicalTaskId to the workspace-local todoId so client
    // navigation (?todo=<id>) resolves against local exec-state rows.
    const entries: ActivityLogEntry[] = data.entries.map((entry) => {
      const execState = todoService?.getCanonicalTaskExecutionStateByCanonicalTaskId(entry.canonicalTaskId);
      return {
        id: entry.id,
        todoId: execState?.todoId ?? entry.canonicalTaskId,
        type: entry.type as ActivityType,
        content: entry.content,
        metadata: entry.metadata,
        attachments: null,
        createdBy: entry.createdBy,
        createdByName: entry.createdByName,
        createdAt: entry.createdAt,
        todoTitle: entry.todoTitle ?? undefined,
        todoChannelId: entry.todoChannelId ?? undefined,
        todoProjectId: entry.todoProjectId ?? undefined,
      };
    });
    // What a private job posted on its task is the job's: dropped for anyone who may not read it (services/taskPrivacy.ts).
    const viewer = c.get('userId');
    const visible = entries.filter((entry) => visibleTaskActivity(deps.jobPrivacy, entry.todoId, [entry], viewer).length > 0);
    return c.json({ success: true, data: { entries: visible, total: data.total, limit: data.limit, offset: data.offset } });
  });

  api.get('/activity-log/member-stats', async (c) => {
    const startDate = c.req.query('startDate') ? parseInt(c.req.query('startDate')!, 10) : undefined;
    const endDate = c.req.query('endDate') ? parseInt(c.req.query('endDate')!, 10) : undefined;
    const projectId = c.req.query('projectId') || undefined;
    const members = await canonicalTaskApi.getServerMemberStats(startDate, endDate, projectId);
    return c.json({ success: true, data: members });
  });

  api.get('/activity-log/member-activity', async (c) => {
    const startDate = parseInt(c.req.query('startDate') || '0', 10);
    const endDate = parseInt(c.req.query('endDate') || String(Date.now()), 10);
    const granularity = (c.req.query('granularity') || 'day') as 'day' | 'week' | 'month';
    if (!['day', 'week', 'month'].includes(granularity)) {
      return c.json({ success: false, error: 'Invalid granularity. Must be day, week, or month.' }, 400);
    }
    const projectId = c.req.query('projectId') || undefined;
    const data = await canonicalTaskApi.getServerMemberActivity(startDate, endDate, granularity, projectId);
    return c.json({ success: true, data });
  });

  // Who committed how much, per period — the Members report's Commits view.
  api.get('/activity-log/member-commits', async (c) => {
    if (!deps.memberCommitActivityService) return c.json({ success: false, error: 'Commit activity not available' }, 503);
    const startDate = parseInt(c.req.query('startDate') || '0', 10);
    const endDate = parseInt(c.req.query('endDate') || String(Date.now()), 10);
    const granularity = (c.req.query('granularity') || 'day') as 'day' | 'week' | 'month';
    if (!['day', 'week', 'month'].includes(granularity)) {
      return c.json({ success: false, error: 'Invalid granularity. Must be day, week, or month.' }, 400);
    }
    const projectId = c.req.query('projectId') || undefined;
    const data = await deps.memberCommitActivityService.activity(startDate, endDate, granularity, projectId);
    return c.json({ success: true, data });
  });

  // --- AI-based assignment suggestion ---

  api.post('/todos/:id/suggest-assignment', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);

    const userId = c.get('userId') ?? undefined;
    const todo = await getTodoForRead(c.req.param('id'), userId);
    if (!todo) return c.json({ success: false, error: 'Todo not found' }, 404);

    // With a job agent set, that agent is the only candidate — the suggestion
    // still shapes the command and the isolated-branch choice, never the agent.
    const jobAgent = resolveDefaultJobAgent(serverSettingsService, agentEntityService, config.serverId);
    const agents = jobAgent ? [jobAgent] : agentEntityService.list(config.serverId);
    if (agents.length === 0) return c.json({ success: true, data: { agentId: null, command: '' } });

    const comments = todo.canonicalTaskId ? await listCanonicalFeed(todo) : [];
    const result = await suggestAgentForTodo(todo, agents, comments, {
      apiEndpoint: config.apiUrl || config.cloudApiUrl || undefined,
      getAuthToken: () => agentRunner?.getLatestAuthToken?.(),
      serverModel: serverModel ?? null,
      worktreeSuggestionEnabled: serverSettingsService.getDefaultTaskUseWorktree(config.serverId),
      coderKindOf: (agentId) => deps.workflowSubsystem?.workflowSvc.coderKindForAgent(agentId) ?? null,
    });

    return c.json({ success: true, data: result });
  });

  api.post('/todos/:id/assign', async (c) => {
    if (!todoService) return c.json({ success: false, error: 'Todo service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_todos');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!body.agentId) return c.json({ success: false, error: 'agentId is required' }, 400);
    const userId = c.get('userId') ?? undefined;
    const userName = c.get('userName') ?? undefined;
    const { todo: existing } = await getTodoForMutation(c.req.param('id'), userId);
    if (!existing || !existing.canonicalTaskId) return c.json({ success: false, error: 'Todo not found' }, 404);
    const privateRefusal = privateJobEditRefusal(existing, userId);
    if (privateRefusal) return c.json({ success: false, ...privateRefusal }, 403);
    // Handing a task to a job is instructing that job (its coder reads the task): a browser job's is its member's.
    const assignedJobId: unknown = body.jobId ?? body.sessionId;
    if (typeof assignedJobId === 'string' && assignedJobId && deps.jobPrivacy && !deps.jobPrivacy.canAct(userId, assignedJobId, 'message')) {
      return c.json({ success: false, error: ONLY_ITS_MEMBER, code: 'job_private' }, 403);
    }
    const updatedState = todoService.assignCanonicalTask(existing.id, body.agentId, body.jobId ?? body.sessionId);
    if (!updatedState) return c.json({ success: false, error: 'Todo not found' }, 404);
    const todo = await getTodoForRead(existing.id, userId);
    if (!todo) return c.json({ success: false, error: 'Todo not found' }, 404);
    eventBus?.emit('todo:change', todo, 'updated');
    // Log agent assignment activity
    const agent = agentEntityService?.get(body.agentId);
    try {
      const entry = await canonicalTaskApi.addActivity(todo.canonicalTaskId!, {
        type: 'agent_assigned',
        metadata: { agentId: body.agentId, agentName: agent?.name || body.agentId },
        createdByType: userId ? 'member' : 'system',
        createdById: userId ?? null,
        createdByName: userName ?? null,
      });
      eventBus?.emit('activity:created', toActivityEntryFromCanonicalActivity(entry));
    } catch (error) {
      console.warn(`[Todos] Failed to record canonical agent_assigned for ${todo.canonicalTaskId}:`, error);
    }
    return c.json({ success: true, data: todo });
  });

  return api;
}
