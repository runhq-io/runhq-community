/**
 * The chat sidebar's state: shown or hidden, a new chat or one room, where a
 * new chat will belong, remembered per server, with a user's change never clobbered by a slower hydrate.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { configurePlatform } from '../platform';
import { useChatDockStore, isChatChannelInView, DEFAULT_CHAT_DOCK_VIEW } from './chatDockStore';

const storage = new Map<string, string>();
/** A gate a test can close to hold `get` open (a slow storage read). */
let gate: Promise<void> = Promise.resolve();
const backing = {
  get: async (k: string) => { await gate; return storage.get(k) ?? null; },
  set: async (k: string, v: string) => { storage.set(k, v); },
  remove: async (k: string) => { storage.delete(k); },
};
try {
  configurePlatform({
    storage: backing,
    secureStorage: { ...backing, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch {
  // Already configured by an earlier import in this module graph.
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => {
  storage.clear();
  gate = Promise.resolve();
  useChatDockStore.getState().clearAll();
});

describe('chatDockStore', () => {
  it('starts hidden on a new chat, and the Chat button toggles it', () => {
    expect(useChatDockStore.getState()).toMatchObject({ open: false, view: DEFAULT_CHAT_DOCK_VIEW });
    useChatDockStore.getState().toggle();
    expect(useChatDockStore.getState().open).toBe(true);
    useChatDockStore.getState().toggle();
    expect(useChatDockStore.getState().open).toBe(false);
  });

  it('engage shows the sidebar and asks for the cursor, keeping the view', async () => {
    await useChatDockStore.getState().hydrate('s1');
    useChatDockStore.getState().showChannel('c1');
    const before = useChatDockStore.getState().focusSeq;

    useChatDockStore.getState().close();
    useChatDockStore.getState().engage();
    expect(useChatDockStore.getState()).toMatchObject({
      open: true,
      // The room the user was in is what the shortcut brings back — engaging
      // must never drop them into a blank new chat.
      view: { kind: 'channel', channelId: 'c1' },
    });
    expect(useChatDockStore.getState().focusSeq).toBe(before + 1);

    // Already shown: the cursor still moves, which is the whole request.
    useChatDockStore.getState().engage();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, focusSeq: before + 2 });
    await flush();
    expect(JSON.parse(storage.get('runhq:chat-dock:s1')!)).toEqual({
      open: true, view: { kind: 'channel', channelId: 'c1' },
    });
  });

  it('does not persist the focus signal — a reload must not steal the cursor', async () => {
    await useChatDockStore.getState().hydrate('s1');
    useChatDockStore.getState().engage();
    await flush();
    expect(JSON.parse(storage.get('runhq:chat-dock:s1')!)).not.toHaveProperty('focusSeq');

    useChatDockStore.getState().clearAll();
    await useChatDockStore.getState().hydrate('s1');
    expect(useChatDockStore.getState().focusSeq).toBe(0);
  });

  it('an engage made while hydrate is reading wins over the stored record', async () => {
    storage.set('runhq:chat-dock:s1', JSON.stringify({ open: false, view: { kind: 'new' } }));
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    const hydrating = useChatDockStore.getState().hydrate('s1');
    useChatDockStore.getState().engage(); // the shortcut, pressed mid-hydrate
    release();
    await hydrating;
    await flush();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, serverId: 's1' });
  });

  it('shows a room, and hiding keeps the view for next time', () => {
    useChatDockStore.getState().showChannel('c1');
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    expect(isChatChannelInView('c1')).toBe(true);
    useChatDockStore.getState().close();
    expect(isChatChannelInView('c1')).toBe(false);
    useChatDockStore.getState().show();
    expect(useChatDockStore.getState().view).toEqual({ kind: 'channel', channelId: 'c1' });
  });

  it('a new chat follows the project on screen until told where to belong', () => {
    useChatDockStore.getState().showNew();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'new' }, newChatProjectId: undefined });
    useChatDockStore.getState().showNew('p1');
    expect(useChatDockStore.getState().newChatProjectId).toBe('p1');
    useChatDockStore.getState().setNewChatProject(null);
    expect(useChatDockStore.getState().newChatProjectId).toBeNull();
    // Showing a new chat again without a project keeps the user's pick.
    useChatDockStore.getState().showNew();
    expect(useChatDockStore.getState().newChatProjectId).toBeNull();
  });

  it('forgets a room that disappeared, only when it is the one shown', () => {
    useChatDockStore.getState().showChannel('c1');
    useChatDockStore.getState().forgetChannel('c2');
    expect(useChatDockStore.getState().view).toEqual({ kind: 'channel', channelId: 'c1' });
    useChatDockStore.getState().forgetChannel('c1');
    expect(useChatDockStore.getState().view).toEqual(DEFAULT_CHAT_DOCK_VIEW);
    expect(useChatDockStore.getState().open).toBe(true);
  });

  it('remembers shown/hidden and the view per server', async () => {
    await useChatDockStore.getState().hydrate('s1');
    useChatDockStore.getState().showChannel('c1');
    await flush();
    expect(JSON.parse(storage.get('runhq:chat-dock:s1')!)).toEqual({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    useChatDockStore.getState().clearAll();
    await useChatDockStore.getState().hydrate('s2');
    expect(useChatDockStore.getState()).toMatchObject({ open: false, view: DEFAULT_CHAT_DOCK_VIEW, serverId: 's2' });
    await useChatDockStore.getState().hydrate('s1');
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' }, serverId: 's1' });
  });

  it('shows the list of every chat, opens the sidebar, and remembers it', async () => {
    await useChatDockStore.getState().hydrate('s1');
    useChatDockStore.getState().showChats();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'chats' } });
    expect(isChatChannelInView('c1')).toBe(false);
    await flush();
    useChatDockStore.getState().clearAll();
    await useChatDockStore.getState().hydrate('s1');
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'chats' } });
  });

  it('engage from the chats list opens a new chat — the list has no composer', () => {
    useChatDockStore.getState().showChats();
    useChatDockStore.getState().engage();
    expect(useChatDockStore.getState().view).toEqual(DEFAULT_CHAT_DOCK_VIEW);
  });

  // Nobody picks a new chat's agent any more; a record from when they could
  // still reads, and the next write drops the old field.
  it('reads a record that still remembers a picked agent, and forgets the pick on the next write', async () => {
    storage.set('runhq:chat-dock:s1', JSON.stringify({ open: true, view: { kind: 'channel', channelId: 'c1' }, newChatAgentId: 'agent_claude' }));
    await useChatDockStore.getState().hydrate('s1');
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    expect(useChatDockStore.getState()).not.toHaveProperty('newChatAgentId');
    useChatDockStore.getState().close();
    await flush();
    expect(JSON.parse(storage.get('runhq:chat-dock:s1')!)).toEqual({ open: false, view: { kind: 'channel', channelId: 'c1' } });
  });

  it('treats junk or an old record shape as hidden on a new chat', async () => {
    storage.set('runhq:chat-dock:s1', 'not json');
    await useChatDockStore.getState().hydrate('s1');
    expect(useChatDockStore.getState()).toMatchObject({ open: false, view: DEFAULT_CHAT_DOCK_VIEW });
    storage.set('runhq:chat-dock:s1', JSON.stringify({ open: true, projectId: 'p1', view: { kind: 'assistant' } }));
    await useChatDockStore.getState().hydrate('s1');
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: DEFAULT_CHAT_DOCK_VIEW });
  });

  it('a change made while hydrate is reading wins over the stored record', async () => {
    storage.set('runhq:chat-dock:s1', JSON.stringify({ open: false, view: { kind: 'new' } }));
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    const hydrating = useChatDockStore.getState().hydrate('s1');
    useChatDockStore.getState().showChannel('c9'); // a deep link, mid-hydrate
    release();
    await hydrating;
    await flush();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c9' }, serverId: 's1' });
    expect(JSON.parse(storage.get('runhq:chat-dock:s1')!)).toEqual({ open: true, view: { kind: 'channel', channelId: 'c9' } });
  });
});
