import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { TodoAttachment } from '@runhq/server-protocol';

/** Uploads one file; resolves `null` (or throws) when it could not be stored. */
export type AttachmentUploader = (
  file: File,
  onProgress: (pct: number) => void,
) => Promise<TodoAttachment | null>;

/** A picked file that has not landed yet — queued, or uploading now. */
export interface PendingUpload {
  /** Stable for the life of the upload; key tiles and `cancel` by it. */
  id: string;
  file: File;
  /** 0–100 once its upload starts; 0 while it waits its turn. */
  progress: number;
  /** False while it waits behind the file ahead of it. */
  started: boolean;
}

export interface AttachmentUploads {
  attachments: TodoAttachment[];
  setAttachments: Dispatch<SetStateAction<TodoAttachment[]>>;
  /** Queue files (a multi-select, a paste) for upload. */
  enqueue: (files: File[]) => void;
  /** Every file picked but not landed yet, in upload order. */
  pending: PendingUpload[];
  /** Drop a pending file: skipped if still queued, discarded if mid-upload. */
  cancel: (id: string) => void;
  /** True while any queued file has not finished — submitting now would drop it. */
  uploading: boolean;
  /** Names of the files that could not be uploaded since the queue last went idle. */
  failed: string[];
}

let nextPendingId = 0;

/**
 * The attachment list of a create-todo / create-job composer, fed by file
 * picks and pastes.
 *
 * Every enqueued batch joins ONE serial queue: files upload one at a time in
 * the order they were picked, a paste during a running batch waits its turn
 * instead of racing it, and `uploading` stays true until the queue drains.
 * Each file is listed in `pending` the moment it is picked (so the composer
 * can show it at once, with its own progress) and moves to `attachments` as
 * it lands, so removals made mid-batch are kept. A file that fails is named
 * in `failed` rather than silently dropped, and the rest of the batch carries
 * on. Unmounting abandons whatever is still queued.
 */
export function useAttachmentUploads(
  upload: AttachmentUploader,
  /** Files that already landed — a restored draft's — to open with. */
  initialAttachments: TodoAttachment[] = [],
): AttachmentUploads {
  const [attachments, setAttachments] = useState<TodoAttachment[]>(initialAttachments);
  const [pending, setPending] = useState<PendingUpload[]>([]);
  const [failed, setFailed] = useState<string[]>([]);

  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const queue = useRef<Promise<void>>(Promise.resolve());
  const queued = useRef(0);
  const cancelled = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const enqueue = useCallback((files: File[]) => {
    if (files.length === 0) return;
    const update = (id: string, patch: Partial<PendingUpload>) =>
      setPending((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    // A new pick after the queue went idle starts a fresh failure report.
    if (queued.current === 0) setFailed([]);
    queued.current += files.length;
    const items: PendingUpload[] = files.map((file) => ({
      id: `pending-${++nextPendingId}`,
      file,
      progress: 0,
      started: false,
    }));
    setPending((prev) => [...prev, ...items]);

    queue.current = queue.current.then(async () => {
      for (const item of items) {
        if (!alive.current) return;
        let attachment: TodoAttachment | null = null;
        if (!cancelled.current.has(item.id)) {
          update(item.id, { started: true });
          try {
            attachment = await uploadRef.current(item.file, (progress) => {
              if (alive.current) update(item.id, { progress });
            });
          } catch (error) {
            console.warn('[useAttachmentUploads] upload failed', item.file.name, error);
          }
          if (!alive.current) return;
        }
        if (cancelled.current.delete(item.id)) {
          // Removed by the user — whatever the upload produced is not wanted.
        } else if (attachment) {
          const landed = attachment;
          setAttachments((prev) => [...prev, landed]);
        } else {
          setFailed((prev) => [...prev, item.file.name]);
        }
        queued.current -= 1;
        setPending((prev) => prev.filter((p) => p.id !== item.id));
      }
    });
  }, []);

  const cancel = useCallback((id: string) => {
    cancelled.current.add(id);
    setPending((prev) => prev.filter((p) => p.id !== id));
  }, []);

  return {
    attachments,
    setAttachments,
    enqueue,
    pending,
    cancel,
    uploading: pending.length > 0,
    failed,
  };
}
