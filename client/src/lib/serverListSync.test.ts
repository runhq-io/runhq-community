/**
 * Every copy of the app on a device (a desktop server view, a browser tab)
 * holds its own server list. The list is the account's, so what one copy
 * learns (a new icon, a new order) reaches the others, or the rail reads
 * differently depending on which server is on screen.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useAuthStore, useServerStore, type CloudServer } from '@runhq/ui';

vi.mock('@/lib/serversApi', () => ({ saveServerOrder: vi.fn(async () => undefined) }));
import { saveServerOrder } from '@/lib/serversApi';
import { reorderServers, shareServerList } from './serverListSync';

const PURPLE = 'data:image/png;base64,purple';
const ORANGE = 'data:image/png;base64,orange';

const listed = (order: string[], icons: Record<string, string> = {}): CloudServer[] =>
  order.map((id, sortOrder) => ({ id, name: id, sortOrder, iconUrl: icons[id] ?? null }));
const getServers = vi.fn();
const sortOrders = () => Object.fromEntries([...useServerStore.getState().cloudServers.values()].map((s) => [s.id, s.sortOrder]));
const icon = (id: string) => useServerStore.getState().cloudServers.get(id)?.iconUrl;
const tick = () => new Promise((r) => setTimeout(r, 20));

/** Another copy of the app: the same channel, opened elsewhere. */
let otherCopy: BroadcastChannel;
let heard: any[];
let stop: () => void;
beforeEach(async () => {
  (globalThis as any).window = { server: { cloud: { getServers } } };
  getServers.mockResolvedValueOnce({ servers: listed(['runhq', 'harbor', 'orchard', 'skyline'], { harbor: PURPLE }) });
  stop = shareServerList();
  await useServerStore.getState().fetchCloudServers();
  otherCopy = new BroadcastChannel('runhq:server-list');
  heard = [];
  otherCopy.onmessage = (e) => heard.push(e.data);
});
afterEach(() => { stop(); otherCopy.close(); getServers.mockReset(); vi.mocked(saveServerOrder).mockClear(); });

describe('server list across copies of the app', () => {
  it('only hands the initial rail to the same account, without server credentials', async () => {
    const previous = useAuthStore.getState().user;
    useAuthStore.setState({ user: { id: 'member' } } as never);
    (window as any).runhqDesktop = { kind: 'electron', servers: { isForeground: async () => true } };
    try {
      useServerStore.setState({ cloudServers: new Map([['one', { id: 'one', name: 'One', serverToken: 'private' }]]) });
      otherCopy.postMessage({ kind: 'request-rail', userId: 'other' });
      otherCopy.postMessage({ kind: 'request-rail', userId: 'member' });
      await vi.waitFor(() => expect(heard).toHaveLength(1));
      expect(heard[0]).toMatchObject({ kind: 'initial-rail', userId: 'member', snapshot: { readAt: 0 } });
      expect(heard[0].snapshot.servers).toEqual([{ id: 'one', name: 'One' }]);
    } finally {
      useAuthStore.setState({ user: previous });
    }
  });

  it('REPRO: an icon another copy read from the API shows in this one', async () => {
    // The member set the icon in the copy showing another server; that copy re-read the list.
    otherCopy.postMessage({
      kind: 'list',
      snapshot: { servers: listed(['runhq', 'harbor', 'orchard', 'skyline'], { harbor: ORANGE }), limits: null, readAt: Date.now() },
    });
    await tick();
    expect(icon('harbor')).toBe(ORANGE);
  });

  it('a list this copy fetches is shared with the others', async () => {
    getServers.mockResolvedValueOnce({ servers: listed(['runhq', 'harbor', 'orchard', 'skyline'], { harbor: ORANGE }) });
    await useServerStore.getState().fetchCloudServers();
    await tick();
    expect(heard).toHaveLength(1);
    expect(heard[0].kind).toBe('list');
    expect(heard[0].snapshot.servers.find((s: CloudServer) => s.id === 'harbor').iconUrl).toBe(ORANGE);
  });

  it('a list read before the one held here is older news, and is not taken', async () => {
    otherCopy.postMessage({
      kind: 'list',
      snapshot: { servers: listed(['runhq', 'harbor', 'orchard', 'skyline']), limits: null, readAt: Date.now() - 60_000 },
    });
    await tick();
    expect(icon('harbor')).toBe(PURPLE);
  });

  it('a reorder here shows here at once, is told to the other copies, and is saved', async () => {
    await reorderServers(['runhq', 'harbor', 'skyline', 'orchard']);
    expect(sortOrders()).toEqual({ runhq: 0, harbor: 1, skyline: 2, orchard: 3 });
    await tick();
    expect(heard).toEqual([{ kind: 'order', serverIds: ['runhq', 'harbor', 'skyline', 'orchard'] }]);
    expect(saveServerOrder).toHaveBeenCalledWith(['runhq', 'harbor', 'skyline', 'orchard']);
  });

  it('a reorder made in another copy shows in this one', async () => {
    otherCopy.postMessage({ kind: 'order', serverIds: ['runhq', 'harbor', 'skyline', 'orchard'] });
    await tick();
    expect(sortOrders()).toEqual({ runhq: 0, harbor: 1, skyline: 2, orchard: 3 });
    expect(saveServerOrder).not.toHaveBeenCalled(); // the copy that made it saved it
  });

  it('a list another copy read before a reorder here keeps the new order', async () => {
    const readAt = Date.now(); // the other copy sent its request…
    useServerStore.getState().applyServerOrder(['runhq', 'harbor', 'skyline', 'orchard']); // …then the member dragged here
    otherCopy.postMessage({
      kind: 'list',
      snapshot: { servers: listed(['runhq', 'harbor', 'orchard', 'skyline'], { harbor: ORANGE }), limits: null, readAt },
    });
    await tick();
    expect(sortOrders()).toEqual({ runhq: 0, harbor: 1, skyline: 2, orchard: 3 });
    expect(icon('harbor')).toBe(ORANGE); // the rest of the list is still taken
  });

  it('ignores messages that are not an order or a list', async () => {
    otherCopy.postMessage({ kind: 'order', serverIds: ['runhq', 7] });
    otherCopy.postMessage({ kind: 'list', snapshot: { servers: [{ id: 'x' }], readAt: Date.now() } });
    otherCopy.postMessage(['runhq', 'harbor']);
    await tick();
    expect(sortOrders()).toEqual({ runhq: 0, harbor: 1, orchard: 2, skyline: 3 });
    expect(icon('harbor')).toBe(PURPLE);
  });
});
