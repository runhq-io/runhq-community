/**
 * Every workspace connect baselines the unread counter of every channel the
 * user has not visited yet. Profiled in the live bundle on a switch to the
 * dogfood workspace (481 channels): `initChannel` per channel was 1.5 s of
 * the 3.7 s hydration microtask — each call copied the whole Map, notified
 * every subscriber, JSON-stringified the whole map and wrote it to
 * localStorage synchronously (605 ms in setItem alone). And because the
 * storage load was never awaited, its resolution then REPLACED the map the
 * loop had just built — so every channel counted as unvisited on every
 * switch, and the loop ran at full size every time.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { configurePlatform } from '../platform';
import { useUnreadStore } from './unreadStore';

const storage = new Map<string, string>();
let writes = 0;
let releaseGet: (() => void) | null = null;
beforeAll(() => {
  configurePlatform({
    storage: {
      get: async (k) => { if (releaseGet) await new Promise<void>((r) => { releaseGet = r; }); return storage.get(k) ?? null; },
      set: async (k, v) => { writes++; storage.set(k, v); },
      remove: async (k) => { storage.delete(k); },
    },
    secureStorage: { isSecure: true, get: async () => null, set: async () => {}, remove: async () => {} },
    env: { apiUrl: 'http://test', consoleUrl: 'http://test', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  });
});
beforeEach(() => { storage.clear(); writes = 0; releaseGet = null; useUnreadStore.getState().clearAll(); });

const channels = (n: number) => Array.from({ length: n }, (_, i) => [`ch_${i}`, i] as [string, number]);

describe('unreadStore — baselining a workspace', () => {
  it('baselines every untracked channel in ONE store update and ONE storage write', async () => {
    const store = useUnreadStore.getState();
    await store.loadFromStorage('srv');
    const updates = vi.fn();
    const unsub = useUnreadStore.subscribe(updates);
    store.initChannels(channels(1000));
    await Promise.resolve();
    unsub();
    expect(useUnreadStore.getState().lastSeenCounts.size).toBe(1000);
    expect(useUnreadStore.getState().lastSeenCounts.get('ch_999')).toBe(999);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(writes).toBe(1);
  });

  it('keeps what the user has already seen — a baseline never lowers a tracked channel', async () => {
    storage.set('runhq:unread:srv', JSON.stringify({ ch_1: 50 }));
    const store = useUnreadStore.getState();
    await store.loadFromStorage('srv');
    store.initChannels([['ch_1', 60], ['ch_2', 7]]);
    const seen = useUnreadStore.getState().lastSeenCounts;
    expect(seen.get('ch_1')).toBe(50);
    expect(seen.get('ch_2')).toBe(7);
    expect(writes).toBe(1);
  });

  it('a baseline that finds nothing new writes nothing', async () => {
    storage.set('runhq:unread:srv', JSON.stringify({ ch_1: 50, ch_2: 7 }));
    const store = useUnreadStore.getState();
    await store.loadFromStorage('srv');
    const updates = vi.fn();
    const unsub = useUnreadStore.subscribe(updates);
    store.initChannels([['ch_1', 60], ['ch_2', 7]]);
    unsub();
    expect(updates).not.toHaveBeenCalled();
    expect(writes).toBe(0);
  });
});
