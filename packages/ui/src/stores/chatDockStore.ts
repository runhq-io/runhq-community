/**
 * Chat dock store — the chat panel floating over every page.
 *
 * Chat is not a page and not a tool: it is a panel attached to the window's
 * bottom-right corner, opened from the round launcher pinned to the TOP-right
 * one (under the account badge) — or from the keyboard with Ctrl+Shift+L
 * (`engage`),
 * which shows it and puts the cursor in its composer. It floats rather than
 * taking a column, so opening a chat does not reflow the page the
 * conversation is about. It is always available — hidden or shown, never gone. This store is its whole state: whether it is
 * shown and which VIEW it holds — a NEW chat (the default: an empty
 * conversation with one of the server's agents that becomes a chat room on
 * its first message), one existing room, or the list of every chat the
 * viewer can see (CHATS — the way back to earlier conversations).
 *
 * Every chat BELONGS TO a project, or to none (a server-wide chat: a new
 * project, a member, billing). The sidebar shows that as a project selector
 * inside the chat. For a new chat the selector follows the project on
 * screen until the user picks one (`newChatProjectId`: undefined = follow);
 * for a room it shows the room's project and lets the user move it.
 *
 * Every agent chat RUNS ON one of the server's own agents: the server's default,
 * unless the room carries its own (`Channel.assistantAgentId`).
 *
 * It lives in `@runhq/ui`, not the web client, because the unread arithmetic
 * (`unreadStore`) and the chat listeners (`channelStore`) must know that a
 * room shown in the panel is being READ: `isChatChannelInView` is the panel's
 * contribution to "is this channel on screen", alongside the channel store's
 * `selectedChannelId`.
 *
 * Shown/hidden, the view and the new chat's agent are per-viewer
 * conveniences, remembered per server in storage
 * (`runhq:chat-dock:<serverId>`), so a reload brings the same room back and
 * the next new chat runs where the last one did. A missing or unreadable
 * record means "hidden", on the default agent.
 */
import { create } from 'zustand';
import { platform } from '../platform';

export type ChatDockView =
  | { kind: 'new' }
  | { kind: 'channel'; channelId: string }
  /** Every chat the viewer can see — the way back to earlier conversations. */
  | { kind: 'chats' };

export const DEFAULT_CHAT_DOCK_VIEW: ChatDockView = { kind: 'new' };

const STORAGE_KEY_PREFIX = 'runhq:chat-dock:';

interface ChatDockState {
  open: boolean;
  view: ChatDockView;
  /**
   * The project a NEW chat will belong to: a project id, `null` for a
   * server-wide chat, or `undefined` to follow the project on screen.
   */
  newChatProjectId: string | null | undefined;
  /** The server the state was hydrated for — writes go under its key. */
  serverId: string | null;
  /**
   * Bumped by every user-driven change. `hydrate` reads storage
   * asynchronously; a change that lands meanwhile (a chat deep link opening
   * the sidebar before the shell finished hydrating) must win over the
   * stored record, not be clobbered by it.
   */
  seq: number;
  /**
   * Bumped by every request to put the cursor in the shown chat's composer
   * ({@link ChatDockState.engage}). A SIGNAL, not state: the composer on
   * screen focuses itself whenever the number changes, which is the only way
   * to re-focus a composer that is already mounted. Never persisted — a
   * reload must not steal focus.
   */
  focusSeq: number;

  /** The Chat button: show the sidebar, or hide it. */
  toggle(): void;
  show(): void;
  close(): void;
  /**
   * The keyboard's way in (Ctrl+Shift+L): show the sidebar AND put the cursor
   * in its composer, ready to type — whichever view it holds, a new chat or a
   * room. Already shown means only the cursor moves; the view is left alone,
   * so the shortcut never loses the conversation the user was in. The CHATS
   * list has no composer, so from there it opens a new chat.
   */
  engage(): void;
  /**
   * Show a new chat. With a project (or `null` for server-wide) the selector
   * is set to it; without one it follows the project on screen.
   */
  showNew(projectId?: string | null): void;
  /** Pick where a new chat will belong (the selector). */
  setNewChatProject(projectId: string | null | undefined): void;
  /** Show one room and open the sidebar. */
  showChannel(channelId: string): void;
  /** Show the list of every chat and open the sidebar. */
  showChats(): void;
  /**
   * A room that no longer exists (deleted, or the viewer lost access) must
   * not leave the sidebar on a blank view: fall back to a new chat.
   */
  forgetChannel(channelId: string): void;
  /** Load the remembered state for a server; a different server's state never bleeds over. */
  hydrate(serverId: string): Promise<void>;
  clearAll(): void;
}

interface PersistedDock {
  open?: unknown;
  view?: unknown;
}

/** What storage carries across reloads — the in-memory state is the truth. */
interface DockRecord {
  open: boolean;
  view: ChatDockView;
}

function parseView(value: unknown): ChatDockView {
  if (value && typeof value === 'object') {
    const v = value as { kind?: unknown; channelId?: unknown };
    if (v.kind === 'channel' && typeof v.channelId === 'string' && v.channelId) {
      return { kind: 'channel', channelId: v.channelId };
    }
    if (v.kind === 'chats') return { kind: 'chats' };
  }
  return DEFAULT_CHAT_DOCK_VIEW;
}

function persist(serverId: string | null, record: DockRecord): void {
  if (!serverId) return;
  // Fire-and-forget: the in-memory state is the truth; storage only carries
  // it across reloads.
  void platform()
    .storage.set(STORAGE_KEY_PREFIX + serverId, JSON.stringify(record))
    .catch(() => {});
}

/** The record for the state as it is now — every write carries all of it. */
function recordOf(state: Pick<ChatDockState, 'open' | 'view'>): DockRecord {
  return { open: state.open, view: state.view };
}

export const useChatDockStore = create<ChatDockState>()((set, get) => ({
  open: false,
  view: DEFAULT_CHAT_DOCK_VIEW,
  newChatProjectId: undefined,
  serverId: null,
  seq: 0,
  focusSeq: 0,

  toggle() {
    if (get().open) get().close();
    else get().show();
  },

  show() {
    if (get().open) return;
    set((s) => ({ open: true, seq: s.seq + 1 }));
    persist(get().serverId, recordOf(get()));
  },

  close() {
    if (!get().open) return;
    set((s) => ({ open: false, seq: s.seq + 1 }));
    persist(get().serverId, recordOf(get()));
  },

  engage() {
    // One change, whether or not it also opens the sidebar: the cursor moves
    // every time. `seq` advances because showing the sidebar is a user-driven
    // change that must win over a slower hydrate, exactly as `show` does.
    // The CHATS list has no composer to put the cursor in, so from there it
    // opens a new chat — the conversation the key asks for.
    set((s) => ({
      open: true,
      view: s.view.kind === 'chats' ? DEFAULT_CHAT_DOCK_VIEW : s.view,
      seq: s.seq + 1,
      focusSeq: s.focusSeq + 1,
    }));
    persist(get().serverId, recordOf(get()));
  },

  showNew(projectId) {
    const { serverId } = get();
    set((s) => ({
      open: true,
      view: DEFAULT_CHAT_DOCK_VIEW,
      newChatProjectId: projectId === undefined ? s.newChatProjectId : projectId,
      seq: s.seq + 1,
    }));
    persist(serverId, recordOf(get()));
  },

  setNewChatProject(projectId) {
    set({ newChatProjectId: projectId });
  },

  showChannel(channelId) {
    const view: ChatDockView = { kind: 'channel', channelId };
    set((s) => ({ open: true, view, seq: s.seq + 1 }));
    persist(get().serverId, recordOf(get()));
  },

  showChats() {
    set((s) => ({ open: true, view: { kind: 'chats' }, seq: s.seq + 1 }));
    persist(get().serverId, recordOf(get()));
  },

  forgetChannel(channelId) {
    const { view } = get();
    if (view.kind !== 'channel' || view.channelId !== channelId) return;
    set((s) => ({ view: DEFAULT_CHAT_DOCK_VIEW, seq: s.seq + 1 }));
    persist(get().serverId, recordOf(get()));
  },

  async hydrate(serverId) {
    const startedAt = get().seq;
    let open = false;
    let view: ChatDockView = DEFAULT_CHAT_DOCK_VIEW;
    try {
      const raw = await platform().storage.get(STORAGE_KEY_PREFIX + serverId);
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedDock;
        open = parsed.open === true;
        view = parseView(parsed.view);
      }
    } catch {
      // Unreadable storage ⇒ the defaults; never block the shell on it.
    }
    if (get().seq !== startedAt) {
      // Something opened or switched the sidebar while storage was being
      // read (a deep link, a click). That is the newer intent: keep it, and
      // make it this server's remembered state.
      set({ serverId });
      persist(serverId, recordOf(get()));
      return;
    }
    set({ serverId, open, view, newChatProjectId: undefined });
  },

  clearAll() {
    set({ open: false, view: DEFAULT_CHAT_DOCK_VIEW, newChatProjectId: undefined, serverId: null, seq: 0, focusSeq: 0 });
  },
}));

/** True when the sidebar shows this room — it is on screen and being read. */
export function isChatChannelInView(channelId: string): boolean {
  const { open, view } = useChatDockStore.getState();
  return open && view.kind === 'channel' && view.channelId === channelId;
}

/** Reactive form of {@link isChatChannelInView}. */
export function useChatChannelInView(channelId: string): boolean {
  return useChatDockStore((s) => s.open && s.view.kind === 'channel' && s.view.channelId === channelId);
}

/** The room the sidebar shows, or null (hidden, or on a new chat). Reactive. */
export function useChatDockChannelId(): string | null {
  return useChatDockStore((s) => (s.open && s.view.kind === 'channel' ? s.view.channelId : null));
}
