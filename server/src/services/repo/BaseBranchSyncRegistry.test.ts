import { describe, it, expect } from 'vitest';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { BaseBranchSyncRegistry, type RegistryProject } from './BaseBranchSyncRegistry.js';

const linked = (owner: string, repo: string, base: string, folder = '/srv/app'): RegistryProject => ({ startingFolder: folder, baseBranch: base, github: { repoOwner: owner, repoName: repo } });

function make(projects: Record<string, RegistryProject | null>) {
  const bus = new ServerEventBus();
  const store = { ...projects };
  const registry = new BaseBranchSyncRegistry(bus, { get: (id) => store[id] ?? null });
  return { bus, registry, store };
}

describe('BaseBranchSyncRegistry', () => {
  it('remembers the latest base-branch:synced result per project', () => {
    const { bus, registry } = make({ p1: linked('acme', 'app', 'main'), p2: linked('acme', 'app', 'main') });

    expect(registry.get('p1')).toBeNull();
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    bus.emit('base-branch:synced', { projectId: 'p2', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });

    expect(registry.get('p1')).toEqual({ projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    expect(registry.get('p2')?.sync.outcome).toBe('fast_forwarded');
  });

  it('a later result replaces the earlier one — a client that hydrates late sees the current truth', () => {
    // The boot reconcile runs before any browser has connected; its result
    // would otherwise be lost. A client asks for it when it opens the project.
    const { bus, registry } = make({ p1: linked('acme', 'app', 'main') });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
    expect(registry.get('p1')?.sync.outcome).toBe('fast_forwarded');
  });

  it('a repeat of the same failure that names the merged branch attributes the record; one that does not cannot un-attribute it', () => {
    // One merge is reported by GitHub's push webhook (no branch) and by the
    // merge itself (the PR's head). They race. A client that hydrates late
    // must learn which job the failure stems from whichever report was last.
    const { bus, registry } = make({ p1: linked('acme', 'app', 'main') });
    const sync = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['README.md'] };

    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync, branch: null });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' });
    expect(registry.get('p1')).toMatchObject({ trigger: 'pr_merged', branch: 'ticket-a' });

    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync, branch: null });
    expect(registry.get('p1')).toMatchObject({ trigger: 'pr_merged', branch: 'ticket-a' });

    // A different failure is its own record, attributed or not.
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { ...sync, blockedPaths: ['.env'] }, branch: null });
    expect(registry.get('p1')).toMatchObject({ trigger: 'push', branch: null, sync: { blockedPaths: ['.env'] } });
  });

  it("records a later merge that ran into the standing failure, so a reload still shows it on that job", () => {
    const { bus, registry } = make({ p1: linked('acme', 'app', 'main') });
    const sync = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['README.md'] };
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-b' });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync, branch: null });
    expect(registry.get('p1')).toMatchObject({ branch: 'ticket-a', mergedBranches: ['ticket-a', 'ticket-b'] });
  });

  it('stops answering once the project is relinked to another repo or moved to another base', () => {
    // A verdict is only true of the link and base it was measured against.
    const { bus, registry, store } = make({ p1: linked('acme', 'app', 'main') });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    expect(registry.get('p1')).not.toBeNull();

    store.p1 = linked('acme', 'app', 'release');
    expect(registry.get('p1')).toBeNull();

    store.p1 = linked('acme', 'other', 'main');
    expect(registry.get('p1')).toBeNull();

    store.p1 = { baseBranch: 'main', github: null }; // unlinked
    expect(registry.get('p1')).toBeNull();
  });

  it('survives unrelated project edits (rename, colour, reorder) — those change nothing it measured', () => {
    const { bus, registry } = make({ p1: linked('acme', 'app', 'main') });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    bus.emit('project:change', { id: 'p1' } as any, 'updated');
    expect(registry.get('p1')).not.toBeNull();
  });

  it('forgets a deleted project', () => {
    const { bus, registry, store } = make({ p1: linked('acme', 'app', 'main') });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty' } });
    bus.emit('project:change', { id: 'p1' } as any, 'deleted');
    store.p1 = null;
    expect(registry.get('p1')).toBeNull();
  });

  it('a different checkout folder is a different verdict', () => {
    const { bus, registry, store } = make({ p1: linked('acme', 'app', 'main', '/checkout-a') });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    store.p1 = linked('acme', 'app', 'main', '/checkout-b');
    expect(registry.get('p1')).toBeNull();
  });

  it('changing a setting back does not resurrect the verdict measured before the change', () => {
    const { bus, registry, store } = make({ p1: linked('acme', 'app', 'main') });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    store.p1 = linked('acme', 'app', 'release');
    expect(registry.get('p1')).toBeNull();
    store.p1 = linked('acme', 'app', 'main');
    expect(registry.get('p1')).toBeNull();
  });

  it("files an outcome under the base it actually ran against, so a base changed mid-sync can't adopt the old verdict", () => {
    const { bus, registry, store } = make({ p1: linked('acme', 'app', 'main') });
    // The sync started on `main`; the user moved the base to `release` before it finished.
    store.p1 = linked('acme', 'app', 'release');
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    expect(registry.get('p1')).toBeNull();
  });
});
