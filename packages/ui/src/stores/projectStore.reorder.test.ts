/**
 * projectStore.reorder — optimistic, but never a lie.
 *
 * Reordering is persisted behind the server's `manage_project` permission, so
 * the request really can come back rejected (403), fail (5xx), or resolve
 * `false` because there is no connection. The optimistic sort orders applied
 * before the request must then be UNDONE: leaving them in place shows an order
 * the server never accepted, which silently snaps back on the next refetch —
 * the user's move looks like it worked until it doesn't.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { useProjectStore } from './projectStore';

const project = (id: string, sortOrder: number): Project => ({
  id, serverId: 'srv', name: id.toUpperCase(), icon: null, color: null,
  startingFolder: `/app/data/home/${id}`, tabs: null,
  sortOrder, createdAt: 0, updatedAt: 0,
} as Project);

const installServer = (reorder: (ids: string[]) => Promise<boolean>) => {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { projects: { reorder } };
};

/** Project ids in the store's canonical (sortOrder) order. */
const order = () => useProjectStore.getState().getProjectList().map((p) => p.id);

describe('projectStore.reorder', () => {
  beforeEach(() => {
    useProjectStore.getState().clearAll();
    useProjectStore.getState().hydrateProjects([project('a', 0), project('b', 1), project('c', 2)]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).window.server;
  });

  it('sends the new order and keeps it once the server accepts', async () => {
    const reorder = vi.fn().mockResolvedValue(true);
    installServer(reorder);
    await useProjectStore.getState().reorder(['c', 'a', 'b']);
    expect(reorder).toHaveBeenCalledWith(['c', 'a', 'b']);
    expect(order()).toEqual(['c', 'a', 'b']);
  });

  it('applies the new order OPTIMISTICALLY, before the request settles', async () => {
    let release!: (ok: boolean) => void;
    installServer(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const pending = useProjectStore.getState().reorder(['c', 'a', 'b']);
    expect(order()).toEqual(['c', 'a', 'b']);
    release(true);
    await pending;
    expect(order()).toEqual(['c', 'a', 'b']);
  });

  it('rolls back when the server rejects the reorder (403 → false)', async () => {
    installServer(vi.fn().mockResolvedValue(false));
    await useProjectStore.getState().reorder(['c', 'a', 'b']);
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('rolls back when the request throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installServer(vi.fn().mockRejectedValue(new Error('offline')));
    await useProjectStore.getState().reorder(['c', 'a', 'b']);
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('does not resurrect a project deleted while the request was in flight', async () => {
    let release!: (ok: boolean) => void;
    installServer(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const pending = useProjectStore.getState().reorder(['c', 'a', 'b']);
    // The socket removes 'b' mid-request; the rollback must not put it back.
    useProjectStore.setState((s) => {
      const projects = new Map(s.projects);
      projects.delete('b');
      return { projects };
    });
    release(false);
    await pending;
    expect(order()).toEqual(['a', 'c']);
  });
});
