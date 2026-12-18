import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { BaseBranchSyncRegistry } from '../../services/repo/BaseBranchSyncRegistry.js';
import { BaseSyncRecheck } from '../../services/repo/BaseSyncRecheck.js';
import { createBaseBranchSyncRoutes } from './base-branch-sync.js';
import type { BaseBranchSyncResult } from '@runhq/server-protocol';

function setup(registry?: BaseBranchSyncRegistry, baseSyncRecheck?: BaseSyncRecheck) {
  const app = new Hono();
  app.route('/api', createBaseBranchSyncRoutes({ baseBranchSyncRegistry: registry, baseSyncRecheck } as any));
  return app;
}

const DIRTY: BaseBranchSyncResult = { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] };

describe('GET /projects/:projectId/base-branch-sync', () => {
  it('returns the latest reconcile result for the project, or null when there is none yet', async () => {
    const bus = new ServerEventBus();
    const registry = new BaseBranchSyncRegistry(bus, { get: () => ({ baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'app' } }) });
    const app = setup(registry);

    expect(await (await app.request('/api/projects/p1/base-branch-sync')).json()).toEqual({ success: true, data: null });

    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    const res = await app.request('/api/projects/p1/base-branch-sync');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } },
    });
  });

  it('answers null (not an error) when the registry is not wired — an old client keeps working', async () => {
    const app = setup(undefined);
    expect(await (await app.request('/api/projects/p1/base-branch-sync')).json()).toEqual({ success: true, data: null });
  });

  describe('a recorded failure is re-checked against the checkout before it is repeated', () => {
    // The registry remembers the last VERDICT; the checkout may have moved on
    // since — the user pulled by hand, a coder job rebased it. Repeating "local
    // main wasn't updated" on every page load after that is a stale warning
    // the user cannot make go away.
    type Refs = { local: string; remote: string } | null;
    function withRegistry(refs: () => Refs) {
      const bus = new ServerEventBus();
      const registry = new BaseBranchSyncRegistry(bus, { get: () => ({ baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'app' } }) });
      const baseRefs = vi.fn(async () => refs());
      const recheck = new BaseSyncRecheck(bus, registry, { baseRefs, gitDirs: async () => null });
      const seen: unknown[] = [];
      bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'pr_merged', sync: DIRTY, branch: 'ticket-1' });
      bus.on('base-branch:synced', (p) => seen.push(p));
      return { registry, recheck, baseRefs, seen };
    }

    it('still reports the failure while local main is behind origin/main', async () => {
      const { registry, recheck } = withRegistry(() => ({ local: 'a', remote: 'b' }));
      const app = setup(registry, recheck);
      expect((await (await app.request('/api/projects/p1/base-branch-sync')).json()).data.sync).toEqual(DIRTY);
      recheck.dispose();
    });

    it('reports the base as current once local main == origin/main, and announces it to every viewer', async () => {
      const { registry, recheck, baseRefs, seen } = withRegistry(() => ({ local: 'b', remote: 'b' }));
      const app = setup(registry, recheck);

      const first = (await (await app.request('/api/projects/p1/base-branch-sync')).json()).data;
      expect(baseRefs).toHaveBeenCalledWith('p1', 'main');
      // Same shape the client already understands: a non-failure outcome clears its alert.
      const cleared = { projectId: 'p1', trigger: 'pr_merged', branch: 'ticket-1', sync: { baseBranch: 'main', outcome: 'already_current' } };
      expect(first).toEqual(cleared);
      // Broadcast, not just answered: other open browsers drop the chip too.
      expect(seen).toEqual([cleared]);
      expect(registry.get('p1')?.sync.outcome).toBe('already_current');
      recheck.dispose();
    });

    it('a request whose recheck lost the race to another answers with the registry as it is now, not its stale read', async () => {
      // Codex review: two reconnecting browsers GET at once; A's recheck clears,
      // B's finds its record replaced — B used to be handed the failure back.
      const { registry, recheck } = withRegistry(() => ({ local: 'b', remote: 'b' }));
      const app = setup(registry, recheck);
      const [a, b] = await Promise.all([
        Promise.resolve(app.request('/api/projects/p1/base-branch-sync')).then((r) => r.json()),
        Promise.resolve(app.request('/api/projects/p1/base-branch-sync')).then((r) => r.json()),
      ]);
      expect(a.data.sync.outcome).toBe('already_current');
      expect(b.data.sync.outcome).toBe('already_current');
      recheck.dispose();
    });

    it('keeps the recorded verdict when the checkout cannot be read (unknown ≠ current)', async () => {
      const { registry, recheck } = withRegistry(() => null);
      const app = setup(registry, recheck);
      expect((await (await app.request('/api/projects/p1/base-branch-sync')).json()).data.sync).toEqual(DIRTY);
      recheck.dispose();
    });
  });
});
