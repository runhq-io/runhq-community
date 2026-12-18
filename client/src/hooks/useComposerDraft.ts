import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { getExpiring, setExpiring } from '../utils/expiringStorage';
import { readDraftFiles, resetDraftFileStore, writeDraftFiles } from '../utils/draftFileStore';

/**
 * What a composer holds before it is sent — its text, the pictures and files
 * attached to it — kept per `key` for the life of the browser tab.
 *
 * A composer's view is unmounted whenever its owner leaves the screen —
 * switching to another job mounts that job's chat in its place — so anything
 * held only in component state is gone when the person comes back. The draft
 * belongs to what the composer writes into (the key), not to one mount of it:
 * every change is written through, a mount under the same key reads it back,
 * and an emptied draft (a send, or everything removed) leaves nothing behind.
 *
 * sessionStorage, not memory: a reload keeps the draft too, and a second tab
 * is its own scope rather than two tabs writing over each other's words. The
 * entries age out (see `expiringStorage`) so the keys of jobs long gone do not
 * accumulate.
 *
 * sessionStorage has a quota (~5 MB per origin) that a couple of screenshots
 * can outgrow. A draft the store refuses is kept in this page's memory
 * instead, so leaving the job and coming back still finds it — only a reload
 * can lose it then. Memory holds only what storage refused, and is cleared the
 * moment storage takes the draft or the draft is emptied.
 *
 * A kind whose values are file contents (`persist: 'files'`) never goes to
 * sessionStorage at all: a few megabytes of base64 would take most of the
 * origin's quota and leave every other entry (other drafts, tab choices)
 * unwritable. Those go to IndexedDB (`draftFileStore`), scoped to the tab
 * the same way, and are mirrored in this page's memory so a remount reads
 * them synchronously. After a reload memory is empty: the first mount under a
 * key reads the stored copy back. Until it has, the mount writes only what the
 * person adds (newer than anything stored) — never its empty first render,
 * which would erase the files it is about to show, nor a value carried from
 * before the key was known, which the key's own stored files win over.
 *
 * A key may be null: the composer does not yet know what it writes into (no
 * server yet — before the first connect, or mid-switch). Nothing is stored
 * then; what is typed is held by the mount and becomes the draft of the first
 * key it is given, unless that key already has a draft of its own.
 */
export interface DraftKind<T> {
  /** The storage-key prefix; one per kind of thing a composer holds. */
  prefix: string;
  empty: T;
  isEmpty: (value: T) => boolean;
  encode: (value: T) => string;
  /** null for an entry that is not this kind's shape (stale or tampered). */
  decode: (raw: string) => T | null;
  /** 'tab' (default): sessionStorage. 'files': IndexedDB — for file contents. Both survive a reload. */
  persist?: 'tab' | 'files';
}

/**
 * Drafts held in memory, by full storage key: text sessionStorage refused,
 * and every 'files' draft of this page (the synchronous copy of IndexedDB).
 */
const unstored = new Map<string, unknown>();
/** 'files' keys whose stored copy this page has read back (or replaced): memory is their truth. */
const filesKnown = new Set<string>();
/** 'files' keys being read back from IndexedDB, so mounts share one read. */
const filesLoading = new Map<string, Promise<unknown>>();

/** Forget every draft held in memory — what a reload does. Tests start from it. */
export function clearMemoryDrafts(): void {
  unstored.clear();
  filesKnown.clear();
  filesLoading.clear();
  resetDraftFileStore();
}

function storage(kind: DraftKind<unknown>): Storage | null {
  if (kind.persist === 'files') return null;
  try {
    return window.sessionStorage;
  } catch {
    // Storage disabled: the draft lives in memory for this page.
    return null;
  }
}

export function readDraft<T>(kind: DraftKind<T>, key: string): T {
  const id = kind.prefix + key;
  if (unstored.has(id)) return unstored.get(id) as T;
  const s = storage(kind as DraftKind<unknown>);
  if (!s) return kind.empty;
  try {
    const raw = getExpiring(s, id);
    return raw === null ? kind.empty : kind.decode(raw) ?? kind.empty;
  } catch {
    return kind.empty;
  }
}

function isFilesKnown<T>(kind: DraftKind<T>, key: string): boolean {
  return kind.persist !== 'files' || filesKnown.has(kind.prefix + key);
}

/** Read a 'files' draft back from IndexedDB into memory; resolves to it (empty if none). */
function loadFilesDraft<T>(kind: DraftKind<T>, key: string): Promise<T> {
  const id = kind.prefix + key;
  const inFlight = filesLoading.get(id);
  if (inFlight) return inFlight as Promise<T>;
  const load = readDraftFiles(id).then((raw) => {
    filesLoading.delete(id);
    // A write that landed meanwhile is newer than what was stored.
    if (filesKnown.has(id)) return readDraft(kind, key);
    filesKnown.add(id);
    const value = raw === null ? kind.empty : kind.decode(raw) ?? kind.empty;
    if (!kind.isEmpty(value)) unstored.set(id, value);
    return value;
  });
  filesLoading.set(id, load);
  return load;
}

export function writeDraft<T>(kind: DraftKind<T>, key: string, value: T): void {
  const id = kind.prefix + key;
  if (kind.persist === 'files') {
    filesKnown.add(id);
    if (kind.isEmpty(value)) unstored.delete(id);
    else unstored.set(id, value);
    void writeDraftFiles(id, kind.isEmpty(value) ? null : kind.encode(value));
    return;
  }
  const s = storage(kind as DraftKind<unknown>);
  if (kind.isEmpty(value)) {
    unstored.delete(id);
    try {
      s?.removeItem(id);
    } catch {
      // Nothing was readable from a store that cannot be written either.
    }
    return;
  }
  if (s && setExpiring(s, id, kind.encode(value))) {
    unstored.delete(id);
    return;
  }
  // Over quota or no store: an older entry under this key would be read
  // back instead of this one, so it goes, and the draft is held here.
  try {
    s?.removeItem(id);
  } catch {
    // As above.
  }
  unstored.set(id, value);
}

export function useDraft<T>(kind: DraftKind<T>, key: string | null): [T, Dispatch<SetStateAction<T>>] {
  // `carried`: the value was written while the key was unknown and taken to
  // this key because it had no draft — as far as memory knew. A 'files' draft
  // read back afterwards is that key's own, and wins over it.
  const [draft, setDraft] = useState(() => ({ key, value: key === null ? kind.empty : readDraft(kind, key), carried: false }));
  // The same mount can be pointed at another key; it shows that key's draft
  // from its first render there, never a frame of the previous one's. Going
  // from no key to a key, what was written meanwhile is that key's draft —
  // unless it has one already, which is not overwritten.
  let current = draft;
  if (draft.key !== key) {
    const stored = key === null ? kind.empty : readDraft(kind, key);
    const adopt = draft.key === null && key !== null && kind.isEmpty(stored);
    current = { key, value: adopt ? draft.value : stored, carried: adopt };
    setDraft(current);
  }

  const setValue = useCallback<Dispatch<SetStateAction<T>>>((next) => {
    setDraft((prev) => ({
      ...prev,
      value: typeof next === 'function' ? (next as (prev: T) => T)(prev.value) : next,
    }));
  }, []);

  // A 'files' draft this page has not read back yet (the first mount after a
  // reload): read it and show it, unless something was added meanwhile —
  // `loaded` re-runs the write once it has.
  const [loaded, setLoaded] = useState(0);
  const needsLoad = current.key !== null && !isFilesKnown(kind, current.key);
  useEffect(() => {
    if (!needsLoad || current.key === null) return;
    const key = current.key;
    let live = true;
    void loadFilesDraft(kind, key).then((stored) => {
      if (!live) return;
      setDraft((prev) => {
        if (prev.key !== key || kind.isEmpty(stored)) return prev;
        return kind.isEmpty(prev.value) || prev.carried ? { key, value: stored, carried: false } : prev;
      });
      setLoaded((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [needsLoad, kind, current.key]);

  useEffect(() => {
    if (current.key === null) return;
    if (!isFilesKnown(kind, current.key) && (kind.isEmpty(current.value) || current.carried)) return;
    writeDraft(kind, current.key, current.value);
  }, [kind, current.key, current.value, current.carried, loaded]);

  return [current.value, setValue];
}

const TEXT: DraftKind<string> = {
  prefix: 'runhq:composerDraft:',
  empty: '',
  isEmpty: (text) => text === '',
  encode: (text) => text,
  decode: (raw) => raw,
};

export function readComposerDraft(key: string): string {
  return readDraft(TEXT, key);
}

export function writeComposerDraft(key: string, text: string): void {
  writeDraft(TEXT, key, text);
}

/** The composer's unsent text. */
export function useComposerDraft(key: string | null): [string, Dispatch<SetStateAction<string>>] {
  return useDraft(TEXT, key);
}
