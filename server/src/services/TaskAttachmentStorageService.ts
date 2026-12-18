import * as fs from 'fs';
import * as path from 'path';
import type { CanonicalTaskAttachment, TodoAttachment } from '@runhq/server-protocol';
import type { Config } from '../config.js';
import type { AttachmentStore } from '../edition/contracts.js';
import { InvalidUploadNameError, isUploadName, todoUploadPath } from './todoUploadPath.js';

type AttachmentOwnerType = 'task' | 'comment' | 'activity';

type EnsureAttachmentOptions =
  | {
      mode: 'upload';
      preferRemote?: boolean;
    }
  | {
      mode: 'migration';
      ownerType: AttachmentOwnerType;
      ownerLegacyId: string;
      preferRemote?: boolean;
    };

type RemoteStoredAttachment = {
  storageProvider: 'workspace-local' | 'r2' | 's3';
  storageKey: string;
  mimeType: string;
  originalName?: string | null;
  url?: string | null;
};

/** The cloud's AttachmentStore: a public ticket's attachment bytes in object storage, through RunHQ's API. */
export class TaskAttachmentStorageService implements AttachmentStore {
  constructor(private config: Config) {}

  storeUpload(attachment: TodoAttachment, opts: { publish: boolean }): Promise<TodoAttachment> {
    return this.ensureStoredAttachment(attachment, { mode: 'upload', preferRemote: opts.publish });
  }

  private getLocalAttachmentPath(filename: string): string {
    return todoUploadPath(this.config.dataDir, filename);
  }

  private canProxyToBe(): boolean {
    return !!(this.config.cloudApiUrl && this.config.serverToken);
  }

  private async uploadViaBe(
    attachment: TodoAttachment,
    options: EnsureAttachmentOptions,
  ): Promise<RemoteStoredAttachment | null> {
    if (!this.canProxyToBe()) return null;

    const localPath = this.getLocalAttachmentPath(attachment.filename);
    if (!fs.existsSync(localPath)) {
      throw new Error(`Attachment file not found: ${localPath}`);
    }

    const formData = new FormData();
    const fileBuffer = fs.readFileSync(localPath);
    formData.append('file', new Blob([fileBuffer], { type: attachment.mimeType || 'application/octet-stream' }), attachment.originalName || attachment.filename);
    formData.append('filename', attachment.filename);
    formData.append('mimeType', attachment.mimeType || 'application/octet-stream');
    if (attachment.originalName) formData.append('originalName', attachment.originalName);
    if (options.mode === 'migration') {
      formData.append('mode', 'migration');
      formData.append('ownerType', options.ownerType);
      formData.append('ownerLegacyId', options.ownerLegacyId);
    } else {
      formData.append('mode', 'upload');
    }

    const response = await fetch(`${this.config.cloudApiUrl}/api/server/workspace-task-attachments/upload`, {
      method: 'POST',
      headers: {
        'X-Server-Token': this.config.serverToken!,
      },
      body: formData,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Attachment upload proxy failed: HTTP ${response.status} ${body}`);
    }

    const payload = await response.json() as { success: boolean; data: RemoteStoredAttachment };
    return payload.data;
  }

  async ensureStoredAttachment(
    attachment: TodoAttachment,
    options: EnsureAttachmentOptions,
  ): Promise<TodoAttachment> {
    if (!isUploadName(attachment.filename)) throw new InvalidUploadNameError(attachment.filename);
    const preferRemote = options.preferRemote ?? false;
    if (!preferRemote) {
      return {
        ...attachment,
        storageProvider: attachment.storageProvider ?? 'workspace-local',
        storageKey: attachment.storageKey ?? `todo/uploads/${attachment.filename}`,
      };
    }

    if (
      attachment.storageProvider
      && attachment.storageKey
      && attachment.storageProvider !== 'workspace-local'
    ) {
      return attachment;
    }

    try {
      const remoteAttachment = await this.uploadViaBe(attachment, options);
      if (remoteAttachment) {
        return {
          ...attachment,
          storageProvider: remoteAttachment.storageProvider,
          storageKey: remoteAttachment.storageKey,
          mimeType: remoteAttachment.mimeType,
          originalName: remoteAttachment.originalName ?? attachment.originalName,
          url: remoteAttachment.url ?? null,
        };
      }
    } catch (error) {
      console.warn('[TaskAttachmentStorage] BE upload proxy failed, falling back to workspace-local attachment metadata:', error);
    }

    return {
      ...attachment,
      storageProvider: 'workspace-local',
      storageKey: `todo/uploads/${attachment.filename}`,
    };
  }

  async promoteCanonicalAttachment(attachment: CanonicalTaskAttachment): Promise<TodoAttachment> {
    if (!attachment.id) {
      throw new Error('Canonical attachment id is required for promotion');
    }
    if (attachment.storageProvider !== 'workspace-local') {
      return {
        filename: path.basename(attachment.storageKey) || attachment.id,
        mimeType: attachment.mimeType,
        originalName: attachment.originalName ?? undefined,
        storageProvider: attachment.storageProvider,
        storageKey: attachment.storageKey,
        canonicalAttachmentId: attachment.id,
        url: attachment.url ?? null,
      };
    }
    if (!this.canProxyToBe()) {
      throw new Error('Cannot promote attachment without cloud API and server token');
    }

    const filename = path.basename(attachment.storageKey) || attachment.id;
    const localPath = this.getLocalAttachmentPath(filename);
    if (!fs.existsSync(localPath)) {
      throw new Error(`Attachment file not found: ${localPath}`);
    }

    const formData = new FormData();
    const fileBuffer = fs.readFileSync(localPath);
    formData.append('file', new Blob([fileBuffer], { type: attachment.mimeType || 'application/octet-stream' }), attachment.originalName || filename);
    formData.append('filename', filename);
    formData.append('mimeType', attachment.mimeType || 'application/octet-stream');
    formData.append('originalName', attachment.originalName || filename);
    formData.append('mode', 'upload');
    formData.append('promoteAttachmentId', attachment.id);

    const response = await fetch(`${this.config.cloudApiUrl}/api/server/workspace-task-attachments/upload`, {
      method: 'POST',
      headers: {
        'X-Server-Token': this.config.serverToken!,
      },
      body: formData,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Attachment promotion failed: HTTP ${response.status} ${body}`);
    }

    const payload = await response.json() as { success: boolean; data: RemoteStoredAttachment };
    return {
      filename,
      mimeType: payload.data.mimeType,
      originalName: payload.data.originalName ?? attachment.originalName ?? undefined,
      storageProvider: payload.data.storageProvider,
      storageKey: payload.data.storageKey,
      canonicalAttachmentId: attachment.id,
      url: payload.data.url ?? null,
    };
  }

  async demoteCanonicalAttachment(
    attachment: CanonicalTaskAttachment,
    localAttachment: Pick<TodoAttachment, 'filename' | 'mimeType' | 'originalName'>,
  ): Promise<TodoAttachment> {
    if (!attachment.id) {
      throw new Error('Canonical attachment id is required for demotion');
    }
    if (!this.canProxyToBe()) {
      throw new Error('Cannot demote attachment without cloud API and server token');
    }

    const response = await fetch(`${this.config.cloudApiUrl}/api/server/workspace-task-attachments/${attachment.id}/demote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Server-Token': this.config.serverToken!,
      },
      body: JSON.stringify({
        filename: localAttachment.filename,
        mimeType: localAttachment.mimeType || attachment.mimeType,
        originalName: localAttachment.originalName ?? attachment.originalName ?? null,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Attachment demotion failed: HTTP ${response.status} ${body}`);
    }

    const payload = await response.json() as { success: boolean; data: RemoteStoredAttachment };
    return {
      filename: localAttachment.filename,
      mimeType: localAttachment.mimeType || attachment.mimeType,
      originalName: localAttachment.originalName ?? attachment.originalName ?? undefined,
      storageProvider: 'workspace-local',
      storageKey: payload.data.storageKey,
      canonicalAttachmentId: attachment.id,
      url: null,
    };
  }
}
