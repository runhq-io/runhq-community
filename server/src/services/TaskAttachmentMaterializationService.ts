import * as fs from 'fs';
import * as path from 'path';
import { eq } from 'drizzle-orm';
import type { CanonicalTaskAttachment, TodoAttachment } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { taskAttachmentMaterializations } from '../db/schema.js';
import { isUploadName, todoUploadDir, todoUploadPath } from './todoUploadPath.js';

type AttachmentLike = TodoAttachment | CanonicalTaskAttachment;

export class TaskAttachmentMaterializationService {
  constructor(
    private db: DrizzleDb,
    private dataDir: string,
  ) {}

  private getCanonicalAttachmentId(attachment: AttachmentLike): string | null {
    if (this.isTodoAttachment(attachment)) {
      return attachment.canonicalAttachmentId ?? null;
    }
    return attachment.id;
  }

  private isTodoAttachment(attachment: AttachmentLike): attachment is TodoAttachment {
    return 'filename' in attachment;
  }

  private getAttachmentFilename(attachment: AttachmentLike): string {
    if (this.isTodoAttachment(attachment) && attachment.filename) return attachment.filename;
    const storageKey = attachment.storageKey || '';
    return path.basename(storageKey) || 'attachment.bin';
  }

  private inferExtension(attachment: AttachmentLike): string {
    const name = attachment.originalName || this.getAttachmentFilename(attachment);
    const ext = path.extname(name);
    if (ext) return ext;
    if (attachment.mimeType.includes('/')) {
      return `.${attachment.mimeType.split('/')[1].replace(/[^a-z0-9]/gi, '') || 'bin'}`;
    }
    return '.bin';
  }

  private buildMaterializedFilename(canonicalAttachmentId: string, attachment: AttachmentLike): string {
    return `mat-${canonicalAttachmentId.slice(-12)}-${Date.now()}${this.inferExtension(attachment)}`;
  }

  private buildLocalAttachment(
    canonicalAttachmentId: string | null,
    attachment: AttachmentLike,
    filename: string,
  ): TodoAttachment {
    return {
      filename,
      mimeType: attachment.mimeType,
      originalName: attachment.originalName ?? undefined,
      storageProvider: 'workspace-local',
      storageKey: `todo/uploads/${filename}`,
      canonicalAttachmentId,
      url: null,
    };
  }

  /** Throws for anything but a bare file name — names come from requests and the database. */
  private localPath(filename: string): string {
    return todoUploadPath(this.dataDir, filename);
  }

  private fileExists(filename: string): boolean {
    return isUploadName(filename) && fs.existsSync(this.localPath(filename));
  }

  /**
   * The attachment's own name for a file materialized under the uploads
   * directory (`mat-<id>-<ts>.pdf` → `changes.pdf`), when on record. What a
   * coder's mirrored step names instead of the server's local file.
   */
  originalNameOfLocalFile(localFilename: string): string | null {
    const row = this.db
      .select({ originalName: taskAttachmentMaterializations.originalName })
      .from(taskAttachmentMaterializations)
      .where(eq(taskAttachmentMaterializations.localFilename, localFilename))
      .get();
    return row?.originalName ?? null;
  }

  getExistingLocalPath(attachment: AttachmentLike): string | null {
    const directFilename = this.getAttachmentFilename(attachment);
    if ((attachment.storageProvider ?? 'workspace-local') === 'workspace-local' && this.fileExists(directFilename)) {
      return this.localPath(directFilename);
    }

    const canonicalAttachmentId = this.getCanonicalAttachmentId(attachment);
    if (!canonicalAttachmentId) return null;
    const row = this.db
      .select()
      .from(taskAttachmentMaterializations)
      .where(eq(taskAttachmentMaterializations.canonicalAttachmentId, canonicalAttachmentId))
      .get();
    if (!row || row.status !== 'local_ready' || !this.fileExists(row.localFilename)) return null;
    return this.localPath(row.localFilename);
  }

  async ensureMaterialized(attachment: AttachmentLike): Promise<TodoAttachment> {
    const canonicalAttachmentId = this.getCanonicalAttachmentId(attachment);
    const directFilename = this.getAttachmentFilename(attachment);

    if ((attachment.storageProvider ?? 'workspace-local') === 'workspace-local' && this.fileExists(directFilename)) {
      if (canonicalAttachmentId) {
        this.db
          .insert(taskAttachmentMaterializations)
          .values({
            canonicalAttachmentId,
            localFilename: directFilename,
            status: 'local_ready',
            sourceStorageKey: attachment.storageKey,
            mimeType: attachment.mimeType,
            originalName: attachment.originalName ?? null,
            lastError: null,
            lastMaterializedAt: Date.now(),
            updatedAt: Date.now(),
          })
          .onConflictDoUpdate({
            target: taskAttachmentMaterializations.canonicalAttachmentId,
            set: {
              localFilename: directFilename,
              status: 'local_ready',
              sourceStorageKey: attachment.storageKey,
              mimeType: attachment.mimeType,
              originalName: attachment.originalName ?? null,
              lastError: null,
              lastMaterializedAt: Date.now(),
              updatedAt: Date.now(),
            },
          })
          .run();
      }
      return this.buildLocalAttachment(canonicalAttachmentId, attachment, directFilename);
    }

    if (!canonicalAttachmentId) {
      throw new Error('Cannot materialize attachment without canonical attachment id');
    }

    const existing = this.db
      .select()
      .from(taskAttachmentMaterializations)
      .where(eq(taskAttachmentMaterializations.canonicalAttachmentId, canonicalAttachmentId))
      .get();

    if (existing?.status === 'local_ready' && this.fileExists(existing.localFilename)) {
      return this.buildLocalAttachment(canonicalAttachmentId, attachment, existing.localFilename);
    }

    const filename = existing?.localFilename || this.buildMaterializedFilename(canonicalAttachmentId, attachment);
    this.db
      .insert(taskAttachmentMaterializations)
      .values({
        canonicalAttachmentId,
        localFilename: filename,
        status: 'materializing',
        sourceStorageKey: attachment.storageKey,
        mimeType: attachment.mimeType,
        originalName: attachment.originalName ?? null,
        lastError: null,
        lastMaterializedAt: existing?.lastMaterializedAt ?? null,
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: taskAttachmentMaterializations.canonicalAttachmentId,
        set: {
          localFilename: filename,
          status: 'materializing',
          sourceStorageKey: attachment.storageKey,
          mimeType: attachment.mimeType,
          originalName: attachment.originalName ?? null,
          lastError: null,
          updatedAt: Date.now(),
        },
      })
      .run();

    try {
      if (!attachment.url) {
        throw new Error(`Attachment ${canonicalAttachmentId} is missing a download URL`);
      }

      const response = await fetch(attachment.url);
      if (!response.ok) {
        throw new Error(`Attachment download failed: HTTP ${response.status}`);
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      fs.mkdirSync(todoUploadDir(this.dataDir), { recursive: true });
      fs.writeFileSync(this.localPath(filename), buffer);

      this.db
        .update(taskAttachmentMaterializations)
        .set({
          localFilename: filename,
          status: 'local_ready',
          sourceStorageKey: attachment.storageKey,
          mimeType: attachment.mimeType,
          originalName: attachment.originalName ?? null,
          lastError: null,
          lastMaterializedAt: Date.now(),
          updatedAt: Date.now(),
        })
        .where(eq(taskAttachmentMaterializations.canonicalAttachmentId, canonicalAttachmentId))
        .run();

      return this.buildLocalAttachment(canonicalAttachmentId, attachment, filename);
    } catch (error) {
      this.db
        .update(taskAttachmentMaterializations)
        .set({
          status: 'failed',
          lastError: error instanceof Error ? error.message : String(error),
          updatedAt: Date.now(),
        })
        .where(eq(taskAttachmentMaterializations.canonicalAttachmentId, canonicalAttachmentId))
        .run();
      throw error;
    }
  }
}
