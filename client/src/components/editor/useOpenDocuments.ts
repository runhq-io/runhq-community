/**
 * useOpenDocuments — the open files of an EDITABLE workspace: their content,
 * their saved-vs-modified state, and saving them back.
 *
 * This is the piece the read-only review surfaces never needed. An editor has
 * to answer three questions the reviewer doesn't:
 *
 *  - is what I'm looking at different from what's on disk? (dirty)
 *  - what was on disk when I opened it? (so closing can warn, and a save can
 *    report what actually changed)
 *  - did my save land?
 *
 * Keeping that here rather than in the component means the "am I about to lose
 * work" question has one owner.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { readDocs, writeDocs } from './bufferStore';

export interface OpenDocument {
  /** Absolute path on the workspace server. */
  path: string;
  /** What the editor is showing. */
  content: string;
  /** What was last read from, or written to, disk. */
  saved: string;
  /**
   * `unreadable` is distinct from `error` on purpose: a file we never
   * successfully READ must never be editable. Treating a failed read as an
   * empty document meant a transient error turned into a blank writable pane,
   * and one save then truncated a real file to whatever was typed.
   */
  status: 'loading' | 'ready' | 'saving' | 'error' | 'unreadable' | 'binary';
  /** Present when the read or the write failed. */
  error?: string;
  /** Hash of `saved`, as the server reported it — the optimistic-concurrency token. */
  savedHash?: string;
}

/** Only a document that was actually read is safe to edit and save. */
export function isEditable(doc: OpenDocument | undefined): doc is OpenDocument {
  return !!doc && (doc.status === 'ready' || doc.status === 'saving' || doc.status === 'error');
}

export interface OpenDocumentsApi {
  docs: Map<string, OpenDocument>;
  /** Read a file into the set (no-op if already open). */
  open: (path: string) => void;
  /** Record an edit. */
  edit: (path: string, content: string) => void;
  /**
   * Write one file back. Resolves true when it landed.
   *
   * `force` drops the optimistic-concurrency expectation, i.e. "yes, I know
   * someone else changed this, overwrite it anyway" — without it a refused save
   * could never be retried, because the expectation never changes.
   */
  save: (path: string, opts?: { force?: boolean }) => Promise<boolean>;
  /** True when the last save was refused because the file changed underneath. */
  isStale: (path: string) => boolean;
  /** Forget a file. Its unsaved edits are discarded, so callers must confirm. */
  close: (path: string) => void;
  /** Re-read from disk, discarding edits. */
  revert: (path: string) => void;
  /** Paths with unsaved edits. */
  dirtyPaths: () => string[];
}

export function isDirty(doc: OpenDocument | undefined): boolean {
  return isEditable(doc) && doc.content !== doc.saved;
}

export function useOpenDocuments(
  readFile: (
    path: string,
  ) => Promise<{ success: boolean; content?: string; isBinary?: boolean; hash?: string; error?: string }>,
  writeFile: (
    path: string,
    content: string,
    expectedHash?: string,
  ) => Promise<{ success: boolean; error?: string; code?: string; hash?: string }>,
  /**
   * Which files these buffers belong to — see `bufferKey`. Buffers are kept in a
   * module-level store under this key, so unmounting the pane — a project
   * switch, a navigation, a reconnect — does not discard unsaved work.
   */
  bufferKey: string,
): OpenDocumentsApi {
  // Seeded from the store, so a remount picks up exactly what was left behind.
  const [docs, setDocs] = useState<Map<string, OpenDocument>>(() => readDocs(bufferKey));
  // Reads/writes are keyed by path and racy against each other; the latest
  // edit always wins over an in-flight read of the same file.
  const docsRef = useRef(docs);
  docsRef.current = docs;

  // Every change to the document set is mirrored into the module-level store,
  // so the pane can be unmounted at any moment without losing anything.
  useEffect(() => {
    writeDocs(bufferKey, docs);
  }, [bufferKey, docs]);

  /**
   * Which incarnation of each path's in-flight work is current.
   *
   * A read or a write is a promise that outlives the thing that started it: the
   * file can be closed, reverted, or closed and reopened before the reply lands.
   * Applying a reply blindly then resurrects a document the user closed, or
   * stamps one incarnation's content, baseline or error onto the next one. So
   * every operation takes a stamp, anything that supersedes it bumps the stamp,
   * and a reply that is no longer current is dropped.
   */
  const stamps = useRef(new Map<string, number>());
  const claim = useCallback((path: string) => {
    const next = (stamps.current.get(path) ?? 0) + 1;
    stamps.current.set(path, next);
    return next;
  }, []);
  const isCurrent = useCallback(
    (path: string, stamp: number) => stamps.current.get(path) === stamp,
    [],
  );

  const read = useCallback(
    (path: string) => {
      const stamp = claim(path);
      setDocs((prev) =>
        new Map(prev).set(path, { path, content: '', saved: '', status: 'loading' }),
      );
      readFile(path)
        .then((res) => {
          if (!isCurrent(path, stamp)) return;
          setDocs((prev) => {
            const next = new Map(prev);
            if (!res.success) {
              // NOT an empty editable document — see the `unreadable` note above.
              next.set(path, {
                path,
                content: '',
                saved: '',
                status: 'unreadable',
                error: res.error || 'Could not read this file',
              });
              return next;
            }
            if (res.isBinary) {
              // Editing a UTF-8 decode of a binary and saving it back rewrites
              // the file as mojibake and destroys it.
              next.set(path, { path, content: '', saved: '', status: 'binary' });
              return next;
            }
            const onDisk = res.content ?? '';
            next.set(path, { path, content: onDisk, saved: onDisk, status: 'ready', savedHash: res.hash });
            return next;
          });
        })
        .catch((err: unknown) => {
          if (!isCurrent(path, stamp)) return;
          setDocs((prev) =>
            new Map(prev).set(path, {
              path,
              content: '',
              saved: '',
              status: 'unreadable',
              error: err instanceof Error ? err.message : 'Could not read this file',
            }),
          );
        });
    },
    [readFile, claim, isCurrent],
  );

  /**
   * A buffer seeded from a previous pane can be minutes old, and the agents
   * write to these same files. Showing it as the file's current content without
   * asking disk is a lie, so every seeded buffer holding no unsaved work is
   * re-read on mount. Ones with unsaved work are left exactly as they are —
   * that work is the whole reason the store exists, and re-reading would
   * destroy it. A buffer left mid-read is not dirty, so it is picked up here
   * too, which is what stops it spinning forever.
   */
  const seeded = useRef(docs);
  useEffect(() => {
    for (const doc of seeded.current.values()) {
      if (!isDirty(doc)) read(doc.path);
    }
    // Mount only: later changes are this pane's own doing and already truthful.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = useCallback(
    (path: string) => {
      if (docsRef.current.has(path)) return;
      read(path);
    },
    [read],
  );

  const edit = useCallback(
    (path: string, content: string) => {
      const doc = docsRef.current.get(path);
      // An unread or binary document cannot be edited — there is nothing on
      // screen that corresponds to what is on disk.
      if (!isEditable(doc)) return;
      setDocs((prev) => {
        const current = prev.get(path);
        if (!isEditable(current)) return prev;
        return new Map(prev).set(path, { ...current, content, error: undefined });
      });
    },
    [],
  );

  // Paths whose last save was refused as stale. Not part of OpenDocument
  // because it is about the last ATTEMPT, not the document.
  const [stalePaths, setStalePaths] = useState<Set<string>>(new Set());

  const save = useCallback(
    async (path: string, opts?: { force?: boolean }): Promise<boolean> => {
      const doc = docsRef.current.get(path);
      // Saving a document we never read would write our placeholder over the
      // real file.
      if (!isEditable(doc)) return false;
      // The exact text being written — captured now, so an edit landing mid
      // save can't make us record content that was never sent.
      const written = doc.content;
      const stamp = claim(path);
      setDocs((prev) => {
        const current = prev.get(path);
        return current ? new Map(prev).set(path, { ...current, status: 'saving' }) : prev;
      });
      try {
        const res = await writeFile(path, written, opts?.force ? undefined : doc.savedHash);
        // Closed, reverted, or superseded by a newer save while this one was in
        // flight: its outcome belongs to a document that is no longer there.
        if (!isCurrent(path, stamp)) return !!res.success;
        setDocs((prev) => {
          const current = prev.get(path);
          if (!current) return prev;
          const stale = res.code === 'stale_write';
          setStalePaths((paths) => {
            const next = new Set(paths);
            if (stale) next.add(path);
            else next.delete(path);
            return next;
          });
          return new Map(prev).set(path, {
            ...current,
            status: res.success ? 'ready' : 'error',
            // Only what actually reached disk becomes the baseline. Anything
            // typed while the write was in flight stays dirty, which is the
            // truth.
            saved: res.success ? written : current.saved,
            savedHash: res.success ? res.hash : current.savedHash,
            error: res.success
              ? undefined
              : stale
                ? 'This file changed on disk since you opened it — an agent or another editor wrote to it.'
                : res.error || 'Could not save this file',
          });
        });
        return !!res.success;
      } catch (err) {
        if (!isCurrent(path, stamp)) return false;
        setDocs((prev) => {
          const current = prev.get(path);
          if (!current) return prev;
          return new Map(prev).set(path, {
            ...current,
            status: 'error',
            error: err instanceof Error ? err.message : 'Could not save this file',
          });
        });
        return false;
      }
    },
    [writeFile, claim, isCurrent],
  );

  const close = useCallback(
    (path: string) => {
      // Bumping the stamp abandons any read or write still in flight for this
      // path, so it cannot bring the closed document back.
      claim(path);
      setDocs((prev) => {
        if (!prev.has(path)) return prev;
        const next = new Map(prev);
        next.delete(path);
        return next;
      });
    },
    [claim],
  );

  const revert = useCallback(
    (path: string) => {
      setStalePaths((paths) => {
        if (!paths.has(path)) return paths;
        const next = new Set(paths);
        next.delete(path);
        return next;
      });
      read(path);
    },
    [read],
  );

  const isStale = useCallback((path: string) => stalePaths.has(path), [stalePaths]);

  const dirtyPaths = useCallback(
    () => [...docsRef.current.values()].filter(isDirty).map((d) => d.path),
    [],
  );

  return { docs, open, edit, save, close, revert, dirtyPaths, isStale };
}
