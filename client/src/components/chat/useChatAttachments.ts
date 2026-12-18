/**
 * useChatAttachments — the pending attachments of ONE composer: images and
 * documents added by the paperclip, a paste or a drop, held as data URLs
 * until the message is sent, then uploaded to the room and turned into the
 * markers the message carries (`[chat-image:ref]`, `[chat-file:ref]`).
 *
 * Shared by the room composer (`ChatPanel`) and a new chat's composer
 * (`AssistantComposer`), so the two accept, reject, preview and upload the
 * same way — the accept/reject rules themselves are `pendingAttachments.ts`,
 * mirrored from the server. The hook owns the state and the handlers; the
 * tray that shows them is `AttachmentTray`.
 *
 * Uploading is a separate step from adding (`uploadAll(channelId)`) because
 * a NEW chat has no room until its first message creates one: the composer
 * gathers attachments first, then uploads them to the room it just made.
 *
 * The attachments are part of the composer's draft (`useDraft`, under the
 * host's `draftKey`): closing the chat dock unmounts the composer, and what
 * was attached but not sent is there again when it opens, and after a
 * reload. They are file contents, so the draft goes to IndexedDB, never
 * sessionStorage (`persist: 'files'`). Only files that have finished
 * reading are kept — a slot still loading has nothing to keep, and kept
 * empty it would hold Send disabled for good.
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  acceptFiles, attachmentKindFor, filesFrom,
  type AttachmentRejection, type PendingAttachment,
} from './pendingAttachments';
import { useFileDrop, type FileDrop } from '../../hooks/useFileDrop';
import { useDraft, type DraftKind } from '../../hooks/useComposerDraft';

function isPendingAttachment(value: unknown): value is PendingAttachment {
  if (!value || typeof value !== 'object') return false;
  const a = value as Record<string, unknown>;
  return typeof a.id === 'string' && typeof a.dataUrl === 'string' && a.dataUrl !== ''
    && typeof a.name === 'string' && typeof a.mimeType === 'string'
    && typeof a.size === 'number' && (a.kind === 'image' || a.kind === 'file');
}

const loaded = (list: PendingAttachment[]) => list.filter((a) => a.dataUrl !== '');

const CHAT_ATTACHMENTS_DRAFT: DraftKind<PendingAttachment[]> = {
  prefix: 'runhq:chatAttachments:',
  empty: [],
  isEmpty: (list) => loaded(list).length === 0,
  encode: (list) => JSON.stringify(loaded(list)),
  decode: (raw) => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.every(isPendingAttachment) ? parsed : null;
    } catch {
      return null;
    }
  },
  persist: 'files',
};

export interface ChatAttachmentsApi {
  attachments: PendingAttachment[];
  rejections: AttachmentRejection[];
  uploadError: string | null;
  isDraggingFiles: boolean;
  isUploading: boolean;
  /** True while any attachment's data URL is still being read — Send waits. */
  isLoadingAttachments: boolean;
  addFiles: (files: File[]) => void;
  removeAttachment: (id: string) => void;
  clear: () => void;
  dismissNotices: () => void;
  /** The composer's paste: files are taken, an ordinary text paste is left to the textarea. */
  onPaste: (e: React.ClipboardEvent) => void;
  /** The hidden `<input type="file">`'s change. */
  onFileSelect: (e: React.ChangeEvent<HTMLInputElement>) => void;
  /** The drop target's handlers — the whole panel, not just the input strip. */
  dropHandlers: FileDrop['dropHandlers'];
  /**
   * Upload every pending attachment to `channelId` and return the markers to
   * append to the message, in order. Throws (after recording `uploadError`
   * as the failing file's name) when one fails — nothing is dropped, the
   * caller keeps the message and the attachments for a retry.
   */
  uploadAll: (channelId: string) => Promise<string[]>;
}

/** `draftKey` names what the composer writes into (a room, a new chat's scope); null while unknown. */
export function useChatAttachments(draftKey: string | null): ChatAttachmentsApi {
  const [attachments, setAttachments] = useDraft(CHAT_ATTACHMENTS_DRAFT, draftKey);
  const [rejections, setRejections] = useState<AttachmentRejection[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  // Mirrors `attachments`. The accept/reject decision runs synchronously, long
  // before any FileReader resolves, so it cannot read a render-scoped closure:
  // two drops in the same tick would both see the same free budget and together
  // blow past MAX_ATTACHMENTS.
  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  // Follows the draft when it is read back under another key.
  useLayoutEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  const attachmentSeq = useRef(0);

  const commit = useCallback((next: PendingAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);

  const addFiles = useCallback((incoming: File[]) => {
    if (incoming.length === 0) return;
    const { accepted, rejected } = acceptFiles(attachmentsRef.current, incoming);
    if (rejected.length > 0) setRejections((prev) => [...prev, ...rejected]);
    if (accepted.length === 0) return;

    // Reserve every slot up front, then fill each data URL in as its read
    // finishes; Send stays disabled until they have all loaded.
    const reads = accepted.map((file) => ({
      file,
      entry: {
        id: `att-${Date.now()}-${attachmentSeq.current++}`,
        dataUrl: '',
        name: file.name,
        mimeType: file.type,
        size: file.size,
        kind: attachmentKindFor(file) ?? 'file',
      } satisfies PendingAttachment,
    }));
    commit([...attachmentsRef.current, ...reads.map((r) => r.entry)]);

    for (const { file, entry } of reads) {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        commit(attachmentsRef.current.map((a) => (a.id === entry.id ? { ...a, dataUrl } : a)));
      };
      reader.onerror = () => {
        commit(attachmentsRef.current.filter((a) => a.id !== entry.id));
        setRejections((prev) => [...prev, { name: file.name, reason: 'read' }]);
      };
      reader.readAsDataURL(file);
    }
  }, [commit]);

  const removeAttachment = useCallback((id: string) => {
    commit(attachmentsRef.current.filter((a) => a.id !== id));
  }, [commit]);

  const clear = useCallback(() => commit([]), [commit]);

  const dismissNotices = useCallback(() => {
    setRejections([]);
    setUploadError(null);
  }, []);

  const onPaste = useCallback((e: React.ClipboardEvent) => {
    const files = filesFrom(e.clipboardData);
    // No files means an ordinary text paste — leave it to the textarea.
    if (files.length === 0) return;
    e.preventDefault();
    addFiles(files);
  }, [addFiles]);

  const onFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    addFiles(Array.from(e.target.files ?? []));
    e.target.value = '';
  }, [addFiles]);

  const { isDraggingFiles, dropHandlers } = useFileDrop(addFiles);

  const uploadAll = useCallback(async (channelId: string): Promise<string[]> => {
    const pending = attachmentsRef.current;
    if (pending.length === 0) return [];
    setIsUploading(true);
    setUploadError(null);
    let failing: string | null = null;
    try {
      const markers: string[] = [];
      for (const attachment of pending) {
        failing = attachment.name;
        // serverApi's upload calls swallow their own errors and return null
        // (including on a 400), so "no ref" is the usual failure path — but
        // a throw (a stubbed transport, a future change) must name the file
        // just the same.
        const ref = attachment.kind === 'image'
          ? await window.server.chat.uploadChatImage(channelId, attachment.dataUrl)
          : await window.server.chat.uploadChatFile(channelId, attachment.dataUrl, attachment.name);
        if (!ref) throw new Error(`upload returned no reference for ${attachment.name}`);
        markers.push(attachment.kind === 'image' ? `[chat-image:${ref}]` : `[chat-file:${ref}]`);
      }
      return markers;
    } catch (err) {
      setUploadError(failing);
      throw err;
    } finally {
      setIsUploading(false);
    }
  }, []);

  return {
    attachments,
    rejections,
    uploadError,
    isDraggingFiles,
    isUploading,
    isLoadingAttachments: attachments.some((a) => !a.dataUrl),
    addFiles,
    removeAttachment,
    clear,
    dismissNotices,
    onPaste,
    onFileSelect,
    dropHandlers,
    uploadAll,
  };
}
