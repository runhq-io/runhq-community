/**
 * The client's copy of which agent chats are active — the Agent Chat
 * button's count. The cases that matter are the ones that would leave the
 * count lying: an idle chat still held, a reconnect's read overwriting news
 * that landed while it was in flight, a failed read wiping what is known.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ChatActivity } from '@runhq/server-protocol';
import { useChatActivityStore } from './chatActivityStore';

type Listener = (data: { channelId: string; activity: ChatActivity }) => void;

let listener: Listener | null;
let getActivity: ReturnType<typeof vi.fn>;

function install() {
  listener = null;
  getActivity = vi.fn().mockResolvedValue({});
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = {
    assistant: {
      getActivity: (...args: unknown[]) => getActivity(...args),
      onActivity: (cb: Listener) => { listener = cb; return () => { listener = null; }; },
    },
  };
}

const store = () => useChatActivityStore.getState();
const held = () => Object.fromEntries(store().active);

beforeEach(() => {
  install();
  store().clearAll();
});

describe('chatActivityStore', () => {
  it('starts from the workspace read and keeps only active chats', async () => {
    getActivity.mockResolvedValue({ c1: { working: true, armed: 0 }, c2: { working: false, armed: 2 }, c3: { working: false, armed: 0 } });
    await store().refresh();
    expect(held()).toEqual({ c1: { working: true, armed: 0 }, c2: { working: false, armed: 2 } });
  });

  it('follows the live news, dropping a chat that goes idle', () => {
    const off = store().setupListeners();
    listener!({ channelId: 'c1', activity: { working: true, armed: 0 } });
    expect(held()).toEqual({ c1: { working: true, armed: 0 } });
    listener!({ channelId: 'c1', activity: { working: false, armed: 1 } });
    expect(held()).toEqual({ c1: { working: false, armed: 1 } });
    listener!({ channelId: 'c1', activity: { working: false, armed: 0 } });
    expect(held()).toEqual({});
    off();
    expect(listener).toBeNull();
  });

  it('a reconnect read never overwrites news that landed while it was in flight', async () => {
    let answer!: (v: Record<string, ChatActivity>) => void;
    getActivity.mockReturnValue(new Promise((r) => { answer = r; }));
    const reading = store().refresh();
    // The turn ended after the server answered but before the answer arrived.
    store().apply('c1', { working: false, armed: 0 });
    // …and another started in a chat the read had as idle.
    store().apply('c2', { working: true, armed: 0 });
    answer({ c1: { working: true, armed: 0 }, c3: { working: false, armed: 1 } });
    await reading;
    expect(held()).toEqual({ c2: { working: true, armed: 0 }, c3: { working: false, armed: 1 } });
  });

  it('a read replaces what was held — a socket that was down missed the news', async () => {
    store().apply('stale', { working: true, armed: 0 });
    getActivity.mockResolvedValue({ fresh: { working: true, armed: 0 } });
    await store().refresh();
    expect(held()).toEqual({ fresh: { working: true, armed: 0 } });
  });

  it('a failed read keeps what is known rather than claiming nothing is active', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    store().apply('c1', { working: true, armed: 0 });
    getActivity.mockRejectedValue(new Error('503'));
    await store().refresh();
    expect(held()).toEqual({ c1: { working: true, armed: 0 } });
  });

  it('a read answered after a workspace switch is dropped', async () => {
    let answer!: (v: Record<string, ChatActivity>) => void;
    getActivity.mockReturnValue(new Promise((r) => { answer = r; }));
    const reading = store().refresh();
    store().clearAll();
    answer({ old: { working: true, armed: 0 } });
    await reading;
    expect(held()).toEqual({});
  });
});
