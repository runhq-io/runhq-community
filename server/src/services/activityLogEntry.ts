/**
 * activityLogEntry — the one mapping from a BE-persisted ticket activity row
 * (`CanonicalTaskActivityEntry`) to the wire shape the client's ticket log
 * consumes (`ActivityLogEntry`). Shared by every workspace-side writer that
 * pushes a freshly written row live over `activity:created` (deploy
 * promotions, GitHub follow-ups), so the live push and a later refetch can't
 * disagree on shape.
 */
import type { ActivityLogEntry, CanonicalTaskActivityEntry } from '@runhq/server-protocol';

export function toActivityLogEntry(entry: CanonicalTaskActivityEntry): ActivityLogEntry {
  return {
    id: entry.id,
    todoId: entry.taskId,
    type: entry.type,
    content: entry.content ?? null,
    metadata: entry.metadata ?? null,
    attachments: (entry.attachments ?? []).map((a) => ({
      filename: a.originalName ?? a.id,
      mimeType: a.mimeType,
      originalName: a.originalName ?? undefined,
      storageProvider: a.storageProvider,
      storageKey: a.storageKey,
      canonicalAttachmentId: a.id,
      url: a.url ?? null,
    })),
    createdBy: entry.createdById ?? null,
    createdByName: entry.createdByName ?? null,
    createdAt: Date.parse(entry.createdAt),
  };
}
