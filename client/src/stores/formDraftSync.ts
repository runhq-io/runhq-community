/**
 * Unsent New Job / New Task forms, kept per (workspace, user, kind) so a
 * reload, a closed tab or a dropped connection never costs the person what
 * they typed.
 *
 * Two copies, on purpose:
 *
 *  - localStorage, written synchronously on every change. It is what a reload
 *    reads back before the first paint, and it is the copy that survives the
 *    workspace server being unreachable — a save that never reached the
 *    server is still here, marked unsynced, and is sent when the connection
 *    returns (reconnect, the browser coming back online, or the form's next
 *    mount).
 *  - The workspace server's row (`/api/me/form-drafts/:kind`), which survives
 *    the browser: another device, a cleared cache.
 *
 * They reconcile by `updatedAt`, the time of the write: the later one wins on
 * both sides (the server applies the same rule atomically, so two tabs racing
 * cannot interleave). Clearing a draft — it was sent, or the person discarded
 * it — is a write too: a `draft: null` tombstone, so a clear made offline
 * still beats the older draft the server holds once it lands.
 *
 * Each kind holds at most one draft per person; the form only ever composes
 * one thing. The draft's shape belongs to the form (see `jobDraft.ts` /
 * `todoDraft.ts`); this module stores it as an opaque string.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormDraftKind, FormDraftRecord } from '@runhq/server-protocol';
import { FORM_DRAFT_KINDS } from '@runhq/server-protocol';
import { useAuthStore, useConnectionStore } from '@runhq/ui';
import { getFormDraft, putFormDraft } from '../api/formDrafts';

const PREFIX = 'runhq:formDraft:';

/** Typing settles into one server write rather than one per keystroke. */
export const FORM_DRAFT_PUSH_DEBOUNCE_MS = 500;

interface LocalEntry extends FormDraftRecord {
  /** Whether the server is known to hold this exact write. */
  synced: boolean;
}

interface Scope {
  serverId: string;
  userId: string;
}

function currentScope(): Scope | null {
  const serverId =
    useConnectionStore.getState().serverId ??
    ((window as any).server?.connection?.serverUrl as string | undefined) ??
    null;
  if (!serverId) return null;
  // The same stable id the workspace server falls back to when it boots
  // without sign-in.
  const userId = useAuthStore.getState().user?.id ?? 'local';
  return { serverId, userId };
}

const sameScope = (a: Scope | null, b: Scope | null) =>
  !!a && !!b && a.serverId === b.serverId && a.userId === b.userId;

const storageKey = (scope: Scope, kind: FormDraftKind) =>
  `${PREFIX}${scope.serverId}:${scope.userId}:${kind}`;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readLocal(scope: Scope, kind: FormDraftKind): LocalEntry | null {
  const raw = storage()?.getItem(storageKey(scope, kind));
  if (!raw) return null;
  try {
    const entry = JSON.parse(raw) as Partial<LocalEntry>;
    if (typeof entry.updatedAt !== 'number') return null;
    if (entry.draft !== null && typeof entry.draft !== 'string') return null;
    return { draft: entry.draft, updatedAt: entry.updatedAt, synced: entry.synced === true };
  } catch {
    return null;
  }
}

function writeLocal(scope: Scope, kind: FormDraftKind, entry: LocalEntry): void {
  try {
    storage()?.setItem(storageKey(scope, kind), JSON.stringify(entry));
  } catch {
    // Quota or a disabled store: the server copy is still written.
  }
}

// ---------------------------------------------------------------------------
// Adopting a later write made elsewhere
// ---------------------------------------------------------------------------

type RemoteListener = (scope: Scope, kind: FormDraftKind, record: FormDraftRecord) => void;
const remoteListeners = new Set<RemoteListener>();

/** The server holds a later write than this browser: it becomes the local copy. */
function adopt(scope: Scope, kind: FormDraftKind, record: FormDraftRecord): void {
  writeLocal(scope, kind, { ...record, synced: true });
  for (const listener of remoteListeners) listener(scope, kind, record);
}

// ---------------------------------------------------------------------------
// Pushing to the server
// ---------------------------------------------------------------------------

const timers = new Map<string, ReturnType<typeof setTimeout>>();

async function push(scope: Scope, kind: FormDraftKind, keepalive = false): Promise<void> {
  const key = storageKey(scope, kind);
  const timer = timers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(key);
  }
  const entry = readLocal(scope, kind);
  if (!entry || entry.synced) return;
  // The server takes WHO from the connection's token, so a write is only ever
  // sent over the connection it belongs to. Another workspace's (or person's)
  // entry waits for its own.
  if (!sameScope(currentScope(), scope)) return;
  let stored: FormDraftRecord | undefined;
  try {
    stored = await putFormDraft(kind, { draft: entry.draft, updatedAt: entry.updatedAt }, { keepalive });
  } catch {
    // Unreachable or refused: the entry stays unsynced and is retried on
    // reconnect, on the browser coming back online, or on the form's next mount.
    return;
  }
  if (!stored) return;
  const now = readLocal(scope, kind);
  // A later local write already replaced what was sent; its own push follows.
  if (!now || now.updatedAt !== entry.updatedAt) return;
  if (stored.updatedAt === entry.updatedAt) writeLocal(scope, kind, { ...now, synced: true });
  else adopt(scope, kind, stored);
}

function schedulePush(scope: Scope, kind: FormDraftKind, delayMs: number): void {
  const key = storageKey(scope, kind);
  const existing = timers.get(key);
  if (existing !== undefined) clearTimeout(existing);
  if (delayMs <= 0) {
    timers.delete(key);
    void push(scope, kind);
    return;
  }
  timers.set(key, setTimeout(() => {
    timers.delete(key);
    void push(scope, kind);
  }, delayMs));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** This person's local copy of `kind`'s draft in the connected workspace. */
export function readFormDraft(kind: FormDraftKind): string | null {
  const scope = currentScope();
  return scope ? readLocal(scope, kind)?.draft ?? null : null;
}

/**
 * Record `draft` (or `null`: the form is empty, sent, or discarded) as the
 * latest write. Lands in localStorage now; reaches the server after the
 * typing settles, or at once with `immediate`.
 */
export function writeFormDraft(kind: FormDraftKind, draft: string | null, opts: { immediate?: boolean } = {}): void {
  const scope = currentScope();
  if (!scope) return;
  const prev = readLocal(scope, kind);
  if (prev && prev.draft === draft) {
    if (!prev.synced && opts.immediate) schedulePush(scope, kind, 0);
    return;
  }
  // Strictly after the previous write even if the clock stepped back, so a
  // clear always outranks the draft it clears.
  const updatedAt = Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1);
  writeLocal(scope, kind, { draft, updatedAt, synced: false });
  schedulePush(scope, kind, opts.immediate ? 0 : FORM_DRAFT_PUSH_DEBOUNCE_MS);
}

/** The form was sent or discarded: nothing of it should come back. */
export function clearFormDraft(kind: FormDraftKind): void {
  writeFormDraft(kind, null, { immediate: true });
}

/**
 * Send every write of the connected workspace that the server does not hold
 * yet. `keepalive` lets the requests outlive a page that is going away.
 */
export async function flushFormDrafts(opts: { keepalive?: boolean } = {}): Promise<void> {
  const scope = currentScope();
  if (!scope) return;
  await Promise.all(FORM_DRAFT_KINDS.map((kind) => push(scope, kind, opts.keepalive)));
}

/**
 * Reconcile this browser's copy with the server's: adopt a later server
 * write, or send a later local one.
 */
export async function hydrateFormDraft(kind: FormDraftKind): Promise<void> {
  const scope = currentScope();
  if (!scope) return;
  let remote: FormDraftRecord | null | undefined;
  try {
    remote = await getFormDraft(kind);
  } catch {
    return;
  }
  if (remote === undefined || !sameScope(currentScope(), scope)) return;
  const local = readLocal(scope, kind);
  if (remote && (!local || remote.updatedAt > local.updatedAt)) {
    adopt(scope, kind, remote);
    return;
  }
  if (!local || local.synced) return;
  if (remote && remote.updatedAt === local.updatedAt && remote.draft === local.draft) {
    writeLocal(scope, kind, { ...local, synced: true });
    return;
  }
  await push(scope, kind);
}

/**
 * Keeps unsynced drafts moving: sends them when the workspace connection
 * comes (back) up or the browser comes back online, and hurries pending
 * writes out when the page is hidden or unloaded. Mount once, in the shell.
 */
export function useFormDraftSync(): void {
  const connected = useConnectionStore((s) => s.connected);
  useEffect(() => {
    if (connected) void flushFormDrafts();
  }, [connected]);

  useEffect(() => {
    const onOnline = () => { void flushFormDrafts(); };
    const onLeave = () => { void flushFormDrafts({ keepalive: true }); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') onLeave(); };
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', onLeave);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}

export interface FormDraftBinding<T> {
  /** The draft to open the form with, read synchronously at mount. */
  initial: T | null;
  /**
   * Record the form's current state (`null` when it holds nothing worth
   * keeping). Call it from an effect on the form's state: the first call only
   * records the state the form opened with, so opening a form never counts
   * as writing to it.
   */
  save: (value: T | null) => void;
  /**
   * The form was sent or discarded. A no-op unless the stored draft is this
   * form's — it opened on it, or the person edited — so sending a form that
   * opened on something else (pre-filled text, another project) never wipes
   * the draft it did not show.
   */
  clear: () => void;
}

/** The mounted form of each kind, so a parent's Discard reaches its draft. */
const mountedClears = new Map<FormDraftKind, () => void>();

/**
 * The person discarded the open form of `kind` (the confirm lives in its
 * parent). Clears the draft only if that form owns it — see `clear`.
 */
export function discardFormDraft(kind: FormDraftKind): void {
  mountedClears.get(kind)?.();
}

/**
 * Bind one form to its draft.
 *
 * - `restore: false` opens the form empty (it was opened pre-filled with
 *   something else) without touching the stored draft until the person edits.
 * - `accepts` says whether a stored draft is this form's to show (e.g. it was
 *   written in the same project). One it does not accept is left alone until
 *   the person types here — one draft per kind, so typing replaces it.
 * - While the form is untouched, a later write the server turns out to hold
 *   (typed on another device) is handed to `onRemote` to show instead; it
 *   returns the value the form now holds, exactly as it will next report it
 *   to `save`, so showing it is not mistaken for an edit. Once the person
 *   types, what is on screen wins.
 */
export function useFormDraft<T>(
  kind: FormDraftKind,
  opts: {
    parse: (raw: unknown) => T | null;
    restore?: boolean;
    accepts?: (value: T) => boolean;
    onRemote?: (value: T | null) => T | null;
  },
): FormDraftBinding<T> {
  const restore = opts.restore ?? true;
  const parseRef = useRef(opts.parse);
  parseRef.current = opts.parse;
  const acceptsRef = useRef(opts.accepts);
  acceptsRef.current = opts.accepts;
  const onRemoteRef = useRef(opts.onRemote);
  onRemoteRef.current = opts.onRemote;

  const [initial] = useState<T | null>(() => {
    if (!restore) return null;
    const value = parseDraft(readFormDraft(kind), opts.parse);
    return value !== null && (!opts.accepts || opts.accepts(value)) ? value : null;
  });
  // The serialized state last seen from the form; `undefined` until the
  // form reports the state it opened with.
  const baseline = useRef<string | null | undefined>(undefined);
  /** The person has edited this form. */
  const touched = useRef(false);
  /** The stored draft is this form's: it opened on it, adopted it, or wrote it. */
  const owns = useRef(initial !== null);

  const save = useCallback((value: T | null) => {
    const serialized = value === null ? null : JSON.stringify(value);
    if (baseline.current === undefined) {
      baseline.current = serialized;
      return;
    }
    if (serialized === baseline.current) return;
    baseline.current = serialized;
    touched.current = true;
    owns.current = true;
    writeFormDraft(kind, serialized);
  }, [kind]);

  const clear = useCallback(() => {
    if (!owns.current) return;
    touched.current = true;
    clearFormDraft(kind);
  }, [kind]);

  useEffect(() => {
    mountedClears.set(kind, clear);
    return () => {
      if (mountedClears.get(kind) === clear) mountedClears.delete(kind);
    };
  }, [kind, clear]);

  useEffect(() => {
    if (!restore) return;
    const listener: RemoteListener = (scope, k, record) => {
      if (k !== kind || touched.current || !sameScope(scope, currentScope())) return;
      const onRemote = onRemoteRef.current;
      if (!onRemote) return;
      const value = parseDraft(record.draft, parseRef.current);
      // A draft this form does not show is not this form's to adopt; nor is
      // a clear of one it never showed.
      if (value === null ? !owns.current : acceptsRef.current && !acceptsRef.current(value)) return;
      const shown = onRemote(value);
      baseline.current = shown === null ? null : JSON.stringify(shown);
      owns.current = value !== null;
    };
    remoteListeners.add(listener);
    return () => { remoteListeners.delete(listener); };
  }, [kind, restore]);

  const connected = useConnectionStore((s) => s.connected);
  useEffect(() => {
    if (connected) void hydrateFormDraft(kind);
  }, [kind, connected]);

  // Leaving the form sends what is still waiting on the debounce.
  useEffect(() => () => {
    const scope = currentScope();
    if (scope) void push(scope, kind);
  }, [kind]);

  return { initial, save, clear };
}

function parseDraft<T>(raw: string | null, parse: (raw: unknown) => T | null): T | null {
  if (raw === null) return null;
  try {
    return parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Test seam: drop pending pushes and listeners. */
export function resetFormDraftSyncForTest(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  remoteListeners.clear();
  mountedClears.clear();
}
