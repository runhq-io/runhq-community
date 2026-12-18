/**
 * Attaching a surface to a coder conversation: the replay, then the live
 * stream — read newest first.
 *
 * A long job's replay is megabytes, and drawing all of it before anything
 * shows meant waiting for the whole conversation to see its last message.
 * So the server is asked for the newest page (`connect` with `paged`), the
 * surface draws it at once, and the pages before it are fetched in the
 * background (`history`) and folded in above, oldest last.
 *
 * Folding a page in REBUILDS the state rather than patching it: every event
 * the surface holds is kept, in the order the server numbered them, and the
 * state is the reducer run over `earlier pages ++ connect replay`, then the
 * connect's identity, then everything live since. That is exactly the
 * sequence a single full replay would have produced, so once the last page
 * lands the conversation is the one an unpaged read draws — a tool call and
 * its result split across two pages meet again, and nothing the reducer
 * tracks besides turns (open questions, background work, settings) can
 * disagree with the paged-in history.
 *
 * Before the replay. What a session holds is itself bounded: a resumed
 * conversation is seeded with only its newest part, and a long run's ring
 * drops its oldest events. Both say so (`state.trimmed`), and the rest is
 * still in the coder's own transcript. So once the replay is all folded in,
 * a trimmed conversation can be read further back — on request
 * (`loadOlder`), when the reader reaches the top — from that transcript
 * (`archive`), anchored on the oldest main-thread message held (or, when the
 * ring holds only subagent turns, read through the last one it dropped).
 * Those pages fold in the same way, and once the transcript's start is
 * reached nothing is trimmed.
 *
 * The outline. What is not read yet still belongs in the surface's list of
 * the person's messages (the jump rail): a conversation is not only what has
 * been scrolled to. So once the replay is in, a surface that lists them
 * (`onOutline`) is sent the outline of everything before it — a few KB read
 * off the same transcript, never the conversation itself — and told, as pages
 * fold in, which of its entries are still not drawn. Going to one of those
 * (`loadThrough`) reads the pages down to it.
 *
 * Shared by the web viewport and the mobile pane, which attach identically.
 */
import { isFiledMainMessage, type ClaudeArchiveCursor, type ConversationOutlineEntry } from '@runhq/server-protocol';
import { createClaudeEventGate } from './eventGate';
import { initialClaudeState, reduceClaudeEvent, type ClaudeRenderState, type ClaudeStreamEvent } from './reducer';

export interface ClaudeReplayConnectResult {
  success: boolean;
  events?: ClaudeStreamEvent[];
  /** A paged read: more is held before `events`, from this sequence back. */
  earlier?: number | null;
  authRequired?: boolean;
  exited?: boolean;
  claudeSessionId?: string;
  cwd?: string;
  resumed?: boolean;
  kind?: ClaudeRenderState['kind'];
  coder?: ClaudeRenderState['coder'];
  terminalId?: string | null;
  settings?: ClaudeRenderState['settings'] | null;
  /** What the live process can do about its past (rewind, fork, side questions). */
  capabilities?: ClaudeRenderState['capabilities'];
  error?: string;
}

export interface ClaudeReplayHistoryResult {
  success: boolean;
  events?: ClaudeStreamEvent[];
  earlier?: number | null;
  error?: string;
}

/** Where a read of the transcript ends — see the protocol's {@link ClaudeArchiveCursor}. */
export type { ClaudeArchiveCursor };

export interface ClaudeReplayArchiveResult {
  success: boolean;
  events?: ClaudeStreamEvent[];
  /** More is on file before `events`: the next read's `before`. Null at the conversation's start. */
  earlier?: number | null;
  /** There is no transcript to read further back from (or it does not hold the anchor). */
  unavailable?: boolean;
  error?: string;
}

export interface ClaudeReplayOutlineResult {
  success: boolean;
  /** The person's messages before the cursor, oldest first. */
  entries?: ConversationOutlineEntry[];
  /** There is no transcript to read it from (or it does not hold the cursor). */
  unavailable?: boolean;
  error?: string;
}

export type { ConversationOutlineEntry };

/** The slice of `window.server.claudeCode` an attach uses. */
export interface ClaudeReplaySource {
  onEvent(callback: (data: { instanceId: string; event: ClaudeStreamEvent }) => void): (() => void) | void;
  connect(instanceId: string, options?: { paged?: boolean }): Promise<ClaudeReplayConnectResult>;
  /** Absent on an older client build: the replay is then read whole. */
  history?(instanceId: string, before: number): Promise<ClaudeReplayHistoryResult>;
  /** Absent on an older client build: a trimmed conversation then stays trimmed. */
  archive?(instanceId: string, cursor: ClaudeArchiveCursor): Promise<ClaudeReplayArchiveResult>;
  /** Absent on an older client build: the rail then lists only what is drawn. */
  outline?(instanceId: string, cursor: ClaudeArchiveCursor): Promise<ClaudeReplayOutlineResult>;
}

/** Where the history before what is drawn stands. */
export interface ClaudeEarlierHistory {
  /** History before what is drawn is being read: the replay's own pages, or a requested page of the transcript. */
  pending: boolean;
  /** The last read of it failed; {@link ClaudeReplayAttachment.retryEarlier} tries again. */
  error: string | null;
  /**
   * More of the conversation is on file than the replay held — read it with
   * {@link ClaudeReplayAttachment.loadOlder}. False once the start is drawn,
   * or when there is no file to read it from (the state then stays `trimmed`).
   */
  older: boolean;
}

export interface ClaudeReplayHandlers {
  /**
   * The conversation to draw. `cause` says why it changed: the replay landed,
   * a live event arrived, or earlier history was folded in above what is on
   * screen (which a surface can render at low priority, and should keep the
   * reader's place across).
   */
  onState(state: ClaudeRenderState, cause: 'replay' | 'live' | 'earlier'): void;
  /** The replay could not be read. Nothing more will arrive on this attachment. */
  onError(message: string): void;
  /** Each live event once applied — for surfaces reacting to e.g. a turn's `result`. */
  onLiveEvent?(event: ClaudeStreamEvent): void;
  onEarlier?(history: ClaudeEarlierHistory): void;
  /**
   * The person's messages from before what is drawn, oldest first — the
   * conversation's outline, less what has since been read in. Empty when
   * everything is drawn. Only a surface that lists them asks for it.
   */
  onOutline?(entries: ConversationOutlineEntry[]): void;
}

export interface ClaudeReplayAttachment {
  detach(): void;
  /** Read the remaining earlier history again after a failed read. */
  retryEarlier(): void;
  /** Read the next page of the conversation from before the replay, when there is one ({@link ClaudeEarlierHistory.older}). */
  loadOlder(): void;
  /**
   * Read the conversation back until the outline entry at `offset` is drawn
   * ({@link ConversationOutlineEntry.offset}). Resolves true once it is, false
   * when a read failed or the attachment was let go.
   */
  loadThrough(offset: number): Promise<boolean>;
}

/** The connect's account of the session, laid over what the replay itself said. */
function withConnectInfo(state: ClaudeRenderState, res: ClaudeReplayConnectResult): ClaudeRenderState {
  return {
    ...state,
    claudeSessionId: res.claudeSessionId ?? state.claudeSessionId,
    cwd: res.cwd ?? state.cwd,
    resumed: res.resumed ?? state.resumed,
    kind: res.kind ?? state.kind,
    coder: res.coder ?? state.coder,
    terminalId: res.terminalId ?? state.terminalId,
    settings: res.settings ?? state.settings,
    capabilities: res.capabilities ?? state.capabilities,
    authRequired: state.authRequired || !!res.authRequired,
    exited: state.exited || !!res.exited,
  };
}

/**
 * Where a read further back than `events` (a trimmed replay) ends: just
 * before the oldest main-thread message they hold. A ring that dropped its
 * oldest events while subagents filled it may hold none — its trim marker
 * then names the last one it dropped, and the read ends just after that.
 */
function archiveCursorFor(events: ClaudeStreamEvent[]): ClaudeArchiveCursor | null {
  const oldest = events.find(isFiledMainMessage);
  if (oldest) return { anchor: oldest.uuid };
  const marker = events.find((event) => event.type === 'runhq:trimmed');
  const through = marker?.filedThrough;
  return typeof through === 'string' && through ? { through } : null;
}

/**
 * The preview of a reply still streaming (its token deltas), and what ends
 * it — the server's own rule for its ring (see `isStreamPreviewEvent` in the
 * server's transcriptRecords): once the reply is filed, a replay draws the
 * same screen with or without its preview.
 */
function isStreamPreview(event: ClaudeStreamEvent): boolean {
  return event.type === 'stream_event' || (event.type === 'system' && event.subtype === 'thinking_tokens');
}
function endsStreamPreview(event: ClaudeStreamEvent): boolean {
  return event.type === 'assistant' || event.type === 'result' || event.type === 'runhq:exited';
}

/**
 * Subscribe to `instanceId`'s live stream, read its replay, and keep `handlers`
 * told of the conversation until `detach()`. With `paged`, the replay is read
 * newest page first and the rest follows in the background.
 */
export function attachClaudeReplay(
  source: ClaudeReplaySource,
  instanceId: string,
  handlers: ClaudeReplayHandlers,
  options: { paged: boolean },
): ClaudeReplayAttachment {
  let detached = false;
  // Subscribing before the replay means an event emitted during the round
  // trip arrives twice — live AND inside the replay. The gate applies each
  // sequence once; without it a user turn (whose live echo has no uuid)
  // renders as two turns. Earlier pages are older than anything it has seen
  // and never pass through it.
  const gate = createClaudeEventGate();

  // The events are held only while earlier history can still arrive: that is
  // all they are for (a rebuild), and a pane left open on a busy job would
  // otherwise keep every full tool output it was sent. Streamed deltas are
  // let go as soon as their reply is filed, even then.
  /** Everything read as history: the transcript's pages, the replay's earlier pages, then the connect's replay. */
  let replayed: ClaudeStreamEvent[] = [];
  /** Everything since: the live window buffered during the connect, then the stream. */
  let live: ClaudeStreamEvent[] = [];
  let connectInfo: ClaudeReplayConnectResult | null = null;
  let state: ClaudeRenderState = initialClaudeState;
  /** Where the next earlier page of the replay starts; null when there is none to read. */
  let earlier: number | null = null;
  /** Where the next read of the transcript ends; null when there is none to read (yet, or any more). */
  let archive: ClaudeArchiveCursor | null = null;
  /** The transcript has been read to its start: nothing before what is drawn is missing. */
  let archiveComplete = false;
  let ready = false;
  const pending: ClaudeStreamEvent[] = [];

  const holding = () => earlier !== null || archive !== null;
  const hold = (event: ClaudeStreamEvent) => {
    if (endsStreamPreview(event) && live.some(isStreamPreview)) live = live.filter((e) => !isStreamPreview(e));
    live.push(event);
  };
  const release = () => {
    replayed = [];
    live = [];
  };

  const rebuild = (): ClaudeRenderState => {
    const rebuilt = live.reduce(reduceClaudeEvent, withConnectInfo(replayed.reduce(reduceClaudeEvent, initialClaudeState), connectInfo!));
    // The replay's own trim markers still say it was cut; the transcript's
    // pages have since put back everything it was cut from.
    return archiveComplete ? { ...rebuilt, trimmed: false } : rebuilt;
  };

  const unsubscribe = source.onEvent((data) => {
    if (detached || data.instanceId !== instanceId) return;
    if (!ready) {
      // Applying these before the replay would render the tail of a
      // conversation with no head, and out of order.
      pending.push(data.event);
      return;
    }
    if (!gate.accept(data.event)) return;
    if (holding()) hold(data.event);
    state = reduceClaudeEvent(state, data.event);
    handlers.onState(state, 'live');
    handlers.onLiveEvent?.(data.event);
  });

  // Reported on change only: a surface redraws on every report, and with a
  // long conversation on screen that is not free.
  let reported: ClaudeEarlierHistory | null = null;
  const reportEarlier = (history: Omit<ClaudeEarlierHistory, 'older'>) => {
    const next = { ...history, older: archive !== null };
    if (reported && reported.pending === next.pending && reported.error === next.error && reported.older === next.older) return;
    reported = next;
    handlers.onEarlier?.(next);
  };

  /** The outline's entries not drawn yet; null until it has been read. */
  let outline: ConversationOutlineEntry[] | null = null;
  let reportedOutline = false;
  /**
   * Tell the surface which outline entries are still not drawn: those before
   * where the next read ends. A page read back from offset X holds every
   * entry at X or after; nothing to read means everything is drawn.
   */
  const reportOutline = () => {
    if (!outline || !handlers.onOutline) return;
    const cursor = archive;
    const undrawn = cursor === null ? [] : 'before' in cursor ? outline.filter((entry) => entry.offset < cursor.before) : outline;
    if (undrawn.length === outline.length && reportedOutline) return;
    outline = undrawn;
    reportedOutline = true;
    handlers.onOutline(undrawn);
  };
  const readOutline = async (cursor: ClaudeArchiveCursor) => {
    const read = source.outline?.bind(source);
    if (!read || !handlers.onOutline) return;
    const res = await read(instanceId, cursor).catch(() => null);
    // Without it the rail lists what is drawn, as it always did; the next
    // attach (a reconnect) asks again.
    if (detached || !res?.success) return;
    outline = res.entries ?? [];
    reportOutline();
  };

  /**
   * The replay is all folded in. If it was trimmed, what it was cut from can
   * be read from the transcript — when asked for — before its oldest message,
   * and its outline is read now, for the rail.
   */
  const settleReplay = () => {
    archive = source.archive && state.trimmed ? archiveCursorFor(replayed) : null;
    if (!holding()) release();
    reportEarlier({ pending: false, error: null });
    if (archive) void readOutline(archive);
    else if (handlers.onOutline) {
      // Everything is drawn: nothing of an outline from an earlier read stands.
      outline = [];
      reportedOutline = true;
      handlers.onOutline([]);
    }
  };

  /** The page of the transcript being read, shared by everyone who asks for it meanwhile. */
  let archiveRead: Promise<boolean> | null = null;
  const readArchive = (): Promise<boolean> => {
    archiveRead ??= readArchivePage().finally(() => { archiveRead = null; });
    return archiveRead;
  };
  /** Read the next page of the transcript and fold it in; true when it was. */
  const readArchivePage = async (): Promise<boolean> => {
    const read = source.archive?.bind(source);
    const cursor = archive;
    if (!read || !cursor || detached) return false;
    reportEarlier({ pending: true, error: null });
    const res = await read(instanceId, cursor).catch((err: unknown) => ({
      success: false as const,
      unavailable: false,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (detached) return false;
    if (!res?.success) {
      if (res?.unavailable) {
        // Nothing on file to read: what is drawn is all there is to draw,
        // and the conversation says it was trimmed.
        archive = null;
        release();
        reportEarlier({ pending: false, error: null });
        reportOutline();
      } else {
        reportEarlier({ pending: false, error: res?.error || 'The server did not answer' });
      }
      return false;
    }
    replayed = [...(res.events ?? []), ...replayed];
    archive = typeof res.earlier === 'number' ? { before: res.earlier } : null;
    archiveComplete = archive === null;
    state = rebuild();
    handlers.onState(state, 'earlier');
    if (!holding()) release();
    reportEarlier({ pending: false, error: null });
    reportOutline();
    return true;
  };

  let readingEarlier = false;
  const readEarlier = async (): Promise<void> => {
    const history = source.history?.bind(source);
    if (!history || readingEarlier) return;
    readingEarlier = true;
    try {
      while (earlier !== null && !detached) {
        reportEarlier({ pending: true, error: null });
        const res = await history(instanceId, earlier).catch((err: unknown) => ({
          success: false as const,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (detached) return;
        if (!res?.success) {
          reportEarlier({ pending: true, error: res?.error || 'The server did not answer' });
          return;
        }
        replayed = [...(res.events ?? []), ...replayed];
        earlier = res.earlier ?? null;
        state = rebuild();
        handlers.onState(state, 'earlier');
      }
      if (!detached) settleReplay();
    } finally {
      readingEarlier = false;
    }
  };

  void (async () => {
    const res: ClaudeReplayConnectResult = await source
      .connect(instanceId, options.paged ? { paged: true } : undefined)
      .catch((err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) }));
    if (detached) return;
    if (!res?.success) {
      // No replay, so no head for anything live to hang off: stop listening
      // and leave the next read (a reconnect, a Retry) to bring it all back.
      unsubscribe?.();
      pending.length = 0;
      handlers.onError(res?.error || 'The server did not answer');
      return;
    }
    connectInfo = res;
    replayed = (res.events ?? []).filter((e) => gate.accept(e));
    live.push(...pending.splice(0, pending.length).filter((e) => gate.accept(e)));
    ready = true;
    state = rebuild();
    handlers.onState(state, 'replay');
    // Only a reader that can page asks for a page, so `earlier` is only ever
    // set when `history` exists; the guard keeps an inconsistent server from
    // leaving a "loading earlier" notice up forever.
    earlier = source.history ? res.earlier ?? null : null;
    if (earlier !== null) void readEarlier();
    else settleReplay();
  })();

  return {
    detach() {
      detached = true;
      unsubscribe?.();
    },
    retryEarlier() {
      if (detached || !ready) return;
      if (earlier !== null) void readEarlier();
      else void readArchive();
    },
    loadOlder() {
      if (!detached && ready && earlier === null) void readArchive();
    },
    async loadThrough(offset: number) {
      // Drawn once the next read would end at or before it.
      const drawn = () => archive === null || ('before' in archive && archive.before <= offset);
      while (!detached && ready && earlier === null && !drawn()) {
        if (!(await readArchive())) return false;
      }
      return !detached && drawn();
    },
  };
}
