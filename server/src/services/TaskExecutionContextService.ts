import * as path from 'path';
import type {
  ActivityLogEntry,
  CanonicalTask,
  CanonicalTaskAttachment,
  CanonicalTaskComment,
  Todo,
  TodoAttachment,
  TodoSourceType,
} from '@runhq/server-protocol';
import { isUntrustedTodoSource, parseTicketCategory, todoSourceTypeOf, workOriginOf } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import type { TaskStore } from '../edition/contracts.js';
import { TaskAttachmentMaterializationService } from './TaskAttachmentMaterializationService.js';
import { todoUploadPath } from './todoUploadPath.js';

type PromptComment = Pick<ActivityLogEntry, 'content' | 'createdAt' | 'createdByName' | 'attachments'>;

/**
 * An absolute, timezone-explicit timestamp (`2026-11-21 14:03 UTC`) for the
 * coder prompt. Absolute because the prompt is persisted and re-read when a
 * job resumes days later (a relative "2 days ago" would rot); UTC because the
 * workspace's locale/timezone is arbitrary. Null for a missing/invalid time.
 */
export function formatPromptTimestamp(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export class TaskExecutionContextService {
  private readonly materializer: TaskAttachmentMaterializationService;

  constructor(
    private readonly canonicalTaskApi: TaskStore,
    db: DrizzleDb,
    private dataDir: string,
  ) {
    this.materializer = new TaskAttachmentMaterializationService(db, dataDir);
  }

  private canonicalAttachmentToTodoAttachment(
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

  private mergeAttachments(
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
      this.canonicalAttachmentToTodoAttachment(
        attachment,
        localByKey.get(attachment.storageKey) ?? localByKey.get(path.basename(attachment.storageKey)),
      ),
    );
  }

  /**
   * The canonical source may only make a todo LESS trusted: an untrusted
   * canonical wins, a trusted one keeps what the workspace recorded, so a
   * todo it knows to be a widget's is never laundered to native.
   */
  private mergeSourceType(local: Todo['sourceType'], canonical: TodoSourceType): Todo['sourceType'] {
    return isUntrustedTodoSource(canonical) ? canonical : local;
  }

  private mergeTodoWithCanonicalTask(todo: Todo, canonicalTask: CanonicalTask): Todo {
    return {
      ...todo,
      canonicalTaskId: canonicalTask.id,
      canonicalTaskSyncedAt: Date.parse(canonicalTask.updatedAt),
      visibility: canonicalTask.visibility,
      channelId: canonicalTask.workspaceChannelId ?? todo.channelId,
      projectId: canonicalTask.workspaceProjectId ?? todo.projectId,
      title: canonicalTask.title,
      description: canonicalTask.description ?? null,
      status: canonicalTask.status,
      upvotes: canonicalTask.upvoteCount,
      upvotedByMe: canonicalTask.upvotedByMe ?? todo.upvotedByMe ?? false,
      commentsDisabled: canonicalTask.commentsDisabled,
      type: canonicalTask.type,
      schedule: canonicalTask.schedule ?? null,
      scheduledAt: canonicalTask.scheduledAt ?? null,
      timezone: canonicalTask.timezone ?? null,
      completedAt: canonicalTask.completedAt ? Date.parse(canonicalTask.completedAt) : null,
      isArchived: !!canonicalTask.archivedAt,
      isDeleted: !!canonicalTask.deletedAt,
      updatedAt: Date.parse(canonicalTask.updatedAt),
      attachments: this.mergeAttachments(todo.attachments, canonicalTask.attachments),
      sourceType: this.mergeSourceType(todo.sourceType, todoSourceTypeOf(canonicalTask.sourceType)),
      origin: workOriginOf(canonicalTask.origin),
      category: parseTicketCategory(canonicalTask.category),
      // Reporter attribution is authoritative on the canonical task (the BE
      // resolves the widget submitter's display name at creation). Carry it so
      // the seeded task card / coder prompt shows a fresh, correct submitter.
      createdBy: canonicalTask.createdById ?? todo.createdBy,
      createdByName: canonicalTask.createdByName ?? todo.createdByName,
      createdByType: canonicalTask.createdByType ?? todo.createdByType,
      // When the ticket was filed — authoritative on the canonical task (the
      // local row's createdAt is when this workspace first synced it).
      createdAt: Date.parse(canonicalTask.createdAt) || todo.createdAt,
    };
  }

  private mapCanonicalComments(comments: CanonicalTaskComment[]): PromptComment[] {
    return comments.map((comment) => ({
      content: comment.content,
      createdAt: Date.parse(comment.createdAt),
      createdByName: comment.createdByName ?? null,
      attachments: (comment.attachments ?? []).map((attachment) => this.canonicalAttachmentToTodoAttachment(attachment)),
    }));
  }

  private async loadContext(todo: Todo): Promise<{ task: Todo; comments: PromptComment[] }> {
    if (!todo.canonicalTaskId) {
      return { task: todo, comments: [] };
    }

    try {
      const [canonicalTask, canonicalComments] = await Promise.all([
        this.canonicalTaskApi.getTask(todo.canonicalTaskId),
        this.canonicalTaskApi.listComments(todo.canonicalTaskId),
      ]);

      return {
        task: canonicalTask ? this.mergeTodoWithCanonicalTask(todo, canonicalTask) : todo,
        comments: this.mapCanonicalComments(canonicalComments),
      };
    } catch (error) {
      console.warn(`[TaskExecutionContext] Failed to load canonical context for ${todo.canonicalTaskId}:`, error);
      return { task: todo, comments: [] };
    }
  }

  private async renderAttachmentLines(
    attachments: TodoAttachment[] | null | undefined,
    prefix: string,
  ): Promise<string[]> {
    const lines: string[] = [];
    for (const attachment of attachments ?? []) {
      try {
        const materialized = await this.materializer.ensureMaterialized(attachment);
        lines.push(`${prefix}${todoUploadPath(this.dataDir, materialized.filename)}`);
      } catch (error) {
        const label = attachment.originalName || attachment.filename || attachment.storageKey || 'attachment';
        lines.push(`${prefix}[attachment unavailable locally: ${label}]`);
      }
    }
    return lines;
  }

  async buildTaskDetailsBlock(todo: Todo): Promise<string> {
    const { task, comments } = await this.loadContext(todo);
    let content = `# Task: ${task.title}\n\n**Task ID:** ${task.id}`;
    // Attribute the submitter. Widget tickets carry the reporter's display name
    // on createdByName (name → email, resolved by the BE at creation); native
    // tickets carry the authoring member's name. Surfacing it here is what lets
    // a team member (or the coder) reading the Agent tab see WHO submitted —
    // the widget chat shows it, but this seeded card previously did not.
    const reporter = task.createdByName?.trim();
    if (reporter) content += `\n\n**Reported by:** ${reporter}`;
    // When it was filed, so the coder can judge staleness: a ticket reported
    // weeks ago may already be fixed or overtaken by later work.
    const created = formatPromptTimestamp(task.createdAt);
    if (created) content += `\n\n**Created:** ${created}`;
    if (task.description) content += `\n\n## Description\n${task.description}`;

    const taskAttachmentLines = await this.renderAttachmentLines(task.attachments, '- ');
    if (taskAttachmentLines.length > 0) {
      content += `\n\n## Attachments`;
      for (const line of taskAttachmentLines) content += `\n${line}`;
    }

    if (comments.length > 0) {
      content += `\n\n## Comments`;
      for (const comment of comments) {
        const author = comment.createdByName || 'Anonymous';
        const date = formatPromptTimestamp(comment.createdAt);
        content += `\n- **${author}**${date ? ` (${date})` : ''}: ${comment.content ?? ''}`;
        const commentAttachmentLines = await this.renderAttachmentLines(comment.attachments, '  - ');
        for (const line of commentAttachmentLines) content += `\n${line}`;
      }
    }

    return content;
  }

  async buildTaskExecutionPrompt(todo: Todo, command?: string): Promise<string> {
    let content = await this.buildTaskDetailsBlock(todo);
    if (command) {
      content += `\n\n## Command\n${command}`;
    }
    return content;
  }
}
