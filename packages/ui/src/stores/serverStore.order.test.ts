/**
 * The member's server order lives in the store: the rail draws it from here,
 * a drag (in this copy of the app or another: client/src/lib/serverOrder.ts)
 * sets it here, and a list fetched before the drag reached the API must not
 * put the old order back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useServerStore } from './serverStore';

const listed = (order: string[]) => order.map((id, sortOrder) => ({ id, name: id, sortOrder }));
const getServers = vi.fn();
beforeEach(() => {
  getServers.mockReset();
  (globalThis as any).window = { server: { cloud: { getServers } } };
  useServerStore.setState({ cloudServers: new Map(), cloudServersFetchedAt: null });
});
const sortOrders = () => Object.fromEntries([...useServerStore.getState().cloudServers.values()].map((s) => [s.id, s.sortOrder]));

describe('serverStore — server order', () => {
  it('a new order sets each listed server\'s sortOrder to its position, as the API stores it', async () => {
    getServers.mockResolvedValue({ servers: listed(['runhq', 'harbor', 'orchard', 'skyline']) });
    await useServerStore.getState().fetchCloudServers();
    useServerStore.getState().applyServerOrder(['runhq', 'harbor', 'skyline', 'orchard']);
    expect(sortOrders()).toEqual({ runhq: 0, harbor: 1, skyline: 2, orchard: 3 });
  });

  it('a list fetched while the order changed keeps the new order, not the one it read', async () => {
    getServers.mockResolvedValueOnce({ servers: listed(['runhq', 'harbor', 'orchard', 'skyline']) });
    await useServerStore.getState().fetchCloudServers();
    let answer!: (v: unknown) => void;
    getServers.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const inFlight = useServerStore.getState().fetchCloudServers();
    useServerStore.getState().applyServerOrder(['runhq', 'harbor', 'skyline', 'orchard']);
    answer({ servers: listed(['runhq', 'harbor', 'orchard', 'skyline']) }); // read before the drag was saved
    await inFlight;
    expect(sortOrders()).toEqual({ runhq: 0, harbor: 1, skyline: 2, orchard: 3 });
  });

  it('a list fetched after the order changed is taken as it is', async () => {
    getServers.mockResolvedValueOnce({ servers: listed(['runhq', 'harbor', 'orchard', 'skyline']) });
    await useServerStore.getState().fetchCloudServers();
    useServerStore.getState().applyServerOrder(['runhq', 'harbor', 'skyline', 'orchard']);
    getServers.mockResolvedValueOnce({ servers: listed(['orchard', 'runhq', 'harbor', 'skyline']) }); // changed on another device
    await useServerStore.getState().fetchCloudServers();
    expect(sortOrders()).toEqual({ orchard: 0, runhq: 1, harbor: 2, skyline: 3 });
  });

  it('a slower request that answers after a newer list arrived does not put the older one back', async () => {
    let answerOld!: (v: unknown) => void;
    getServers.mockReturnValueOnce(new Promise((r) => { answerOld = r; }));
    const older = useServerStore.getState().fetchCloudServers();
    await new Promise((r) => setTimeout(r, 2));
    getServers.mockResolvedValueOnce({ servers: [{ id: 'runhq', name: 'RunHQ', iconUrl: 'new' }] });
    await useServerStore.getState().fetchCloudServers();
    answerOld({ servers: [{ id: 'runhq', name: 'RunHQ', iconUrl: 'old' }] });
    await older;
    expect(useServerStore.getState().cloudServers.get('runhq')?.iconUrl).toBe('new');
  });
});
