/**
 * LocalAttachmentStore — Community's ticket attachment bytes, on this server's
 * own disk. The cloud keeps a public ticket's attachments in object storage
 * (R2) and downloads them back on demand; Community has no object storage, so
 * the bytes never leave `<dataDir>`.
 *
 * Layout: the workspace's upload directory, `<dataDir>/todo/uploads/`
 * (services/todoUploadPath.ts), so every existing reader — the attachment
 * content route, the materializer, a job reading its brief — finds a
 * Community attachment exactly where it finds any other upload.
 *
 * Content-addressed: a stored file is named `sha256-<hex>.<ext>`, the SHA-256
 * of its bytes plus the extension it is served by (http/todoUploadTypes.ts).
 * The same bytes are stored once however many tickets attach them, a stored
 * file is never rewritten in place (written to a temporary file, then renamed
 * into its name), and its name is its integrity check: a file whose bytes no
 * longer hash to its name is refused rather than served.
 *
 * Safety: every path is built by todoUploadPath from a bare file name (never a
 * path); a symlink in the upload directory is never followed; directories are
 * 0700 and files 0600 — server-only, as the data dir's isolation mode makes
 * them anyway (services/principals/dataDirModes.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CanonicalTaskAttachment, TodoAttachment } from '@runhq/server-protocol';
import type { AttachmentStore } from '../../contracts.js';
import { storedUploadExtension } from '../../../http/todoUploadTypes.js';
import { InvalidUploadNameError, isUploadName, todoUploadDir, todoUploadPath } from '../../../services/todoUploadPath.js';

const STORAGE_KEY_PREFIX = 'todo/uploads/';
const CONTENT_ADDRESSED = /^sha256-([0-9a-f]{64})\.[a-z0-9]{1,16}$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** The attachment cannot be served from this server: missing, not a regular file, or not what its name says. */
export class LocalAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalAttachmentError';
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class LocalAttachmentStore implements AttachmentStore {
  constructor(private readonly dataDir: string) {}

  /** `<dataDir>/todo` and `<dataDir>/todo/uploads`, created or tightened to 0700. */
  private ensureDirs(): string {
    const uploads = todoUploadDir(this.dataDir);
    for (const dir of [path.dirname(uploads), uploads]) {
      fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) throw new LocalAttachmentError(`${dir} is not a directory`);
      if ((st.mode & 0o777) !== DIR_MODE) fs.chmodSync(dir, DIR_MODE);
    }
    return uploads;
  }

  /** The absolute path of a workspace-local storage key (`todo/uploads/<file name>`); throws for anything else. */
  pathOf(storageKey: string): string {
    if (!storageKey.startsWith(STORAGE_KEY_PREFIX)) {
      throw new LocalAttachmentError(`Not a workspace-local attachment key: ${JSON.stringify(storageKey).slice(0, 120)}`);
    }
    return todoUploadPath(this.dataDir, storageKey.slice(STORAGE_KEY_PREFIX.length));
  }

  /**
   * Store `bytes` and answer the attachment record naming them. Idempotent:
   * storing the same bytes (with the same extension) again writes nothing and
   * answers the same file.
   */
  async put(bytes: Uint8Array, meta: { mimeType: string; originalName?: string | null }): Promise<TodoAttachment> {
    const uploads = this.ensureDirs();
    const mimeType = meta.mimeType || 'application/octet-stream';
    const filename = `sha256-${sha256(bytes)}.${storedUploadExtension(mimeType, meta.originalName ?? undefined)}`;
    const target = todoUploadPath(this.dataDir, filename);

    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    const intact = existing?.isFile() === true && this.matchesName(target, filename);
    if (!intact) {
      // Absent, or something else holds the name (a symlink, a damaged copy): write the real bytes beside it and
      // rename them into place, which replaces whatever was there atomically.
      const temp = path.join(uploads, `.tmp-${randomBytes(12).toString('hex')}`);
      const fd = fs.openSync(temp, 'wx', FILE_MODE);
      try {
        fs.writeSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.renameSync(temp, target);
      } catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
    }
    return {
      filename,
      mimeType,
      ...(meta.originalName ? { originalName: meta.originalName } : {}),
      storageProvider: 'workspace-local',
      storageKey: `${STORAGE_KEY_PREFIX}${filename}`,
      url: null,
    };
  }

  /** Whether a content-addressed file's bytes still hash to its name (a non-content-addressed name always passes). */
  private matchesName(filePath: string, filename: string): boolean {
    const expected = CONTENT_ADDRESSED.exec(filename)?.[1];
    if (!expected) return true;
    return sha256(fs.readFileSync(filePath)) === expected;
  }

  /**
   * A file the upload route just wrote into the upload directory, as the
   * attachment record a ticket keeps: workspace-local, public ticket or not —
   * Community has no other storage.
   */
  async storeUpload(attachment: TodoAttachment, _opts: { publish: boolean }): Promise<TodoAttachment> {
    if (!isUploadName(attachment.filename)) throw new InvalidUploadNameError(attachment.filename);
    return {
      ...attachment,
      storageProvider: 'workspace-local',
      storageKey: `${STORAGE_KEY_PREFIX}${attachment.filename}`,
      url: null,
    };
  }

  /**
   * Community stores nothing remotely, so no attachment of its own is ever
   * demoted; one that names another storage is refused, as promotion refuses it.
   */
  async demoteCanonicalAttachment(
    attachment: CanonicalTaskAttachment,
    _local: Pick<TodoAttachment, 'filename' | 'mimeType' | 'originalName'>,
  ): Promise<TodoAttachment> {
    return this.promoteCanonicalAttachment(attachment);
  }

  /**
   * The canonical attachment's bytes, on this disk, as the workspace's local
   * attachment record. Community attachments are always workspace-local: the
   * bytes are already here, so this verifies them (present, a regular file,
   * owner-only, and — when content-addressed — intact) and answers where they are.
   */
  async promoteCanonicalAttachment(attachment: CanonicalTaskAttachment): Promise<TodoAttachment> {
    if (!attachment.id) throw new LocalAttachmentError('Canonical attachment id is required');
    if (attachment.storageProvider !== 'workspace-local') {
      throw new LocalAttachmentError(`This server keeps attachments on its own disk; ${attachment.storageProvider} attachments are not available here`);
    }
    const filePath = this.pathOf(attachment.storageKey);
    const filename = path.basename(filePath);
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st) throw new LocalAttachmentError(`Attachment file not found: ${filename}`);
    if (!st.isFile()) throw new LocalAttachmentError(`Attachment is not a regular file: ${filename}`);
    if (!this.matchesName(filePath, filename)) {
      throw new LocalAttachmentError(`Attachment ${filename} is damaged: its bytes no longer match its content hash`);
    }
    if ((st.mode & 0o777) !== FILE_MODE) fs.chmodSync(filePath, FILE_MODE);
    return {
      filename,
      mimeType: attachment.mimeType,
      ...(attachment.originalName ? { originalName: attachment.originalName } : {}),
      storageProvider: 'workspace-local',
      storageKey: attachment.storageKey,
      canonicalAttachmentId: attachment.id,
      url: null,
    };
  }
}
