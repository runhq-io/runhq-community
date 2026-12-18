// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useProjectBaseBranch } from './useProjectBaseBranch';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function stubServer() {
  // Mirrors the real preload connection contract githubApi's conn() checks for:
  // serverUrl + getToken + buildUrl + getHeaders. Missing any of them makes
  // conn() return null and every githubCall silently resolve to null.
  (window as any).server = {
    connection: {
      serverUrl: 'http://test-server',
      getToken: () => 'test-token',
      buildUrl: (path: string) => `http://test-server${path}`,
      getHeaders: (contentType?: string) => ({
        Authorization: 'Bearer test-token',
        ...(contentType ? { 'Content-Type': contentType } : {}),
      }),
    },
  };
}

async function flush() {
  await act(async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); });
}

describe('useProjectBaseBranch', () => {
  it(
    'a slow-to-resolve fetch for the OLD project cannot clobber the NEW project once the ' +
    'hook instance is reused across a project switch (GitHubSection is rendered without a ' +
    'remounting key — ServerPage swaps `project` in place on the same ProjectSettingsPage)',
    async () => {
      stubServer();
      // Deferred promises so the test controls resolution order explicitly — the
      // whole point of the race is that p1's fetch (requested FIRST) resolves
      // AFTER p2's (requested second), a realistic out-of-order network result.
      const deferred: Record<string, { resolve: (v: any) => void }> = {};
      const pending: Record<string, Promise<any>> = {
        p1: new Promise((resolve) => { deferred.p1 = { resolve }; }),
        p2: new Promise((resolve) => { deferred.p2 = { resolve }; }),
      };
      vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
        const u = String(url);
        if (u.includes('/repo/remote-branches')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
        }
        const match = u.match(/\/api\/tanks\/(p\d)/);
        const id = (match?.[1] ?? 'p1') as 'p1' | 'p2';
        return pending[id].then((data) => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }), text: () => Promise.resolve('') } as Response));
      }));

      const { result, rerender } = renderHook(
        ({ projectId }) => useProjectBaseBranch(projectId, true),
        { initialProps: { projectId: 'p1' } },
      );

      // p1's fetch is now in flight and unresolved. Switch projects before it
      // settles — the same hook instance now tracks p2, exactly like
      // GitHubSection does when its `projectId` prop changes without a remount.
      rerender({ projectId: 'p2' });
      await flush();

      // Resolve the CURRENT project's fetch first, then the stale p1 one —
      // the out-of-order case the guard exists for.
      deferred.p2.resolve({ id: 'p2', baseBranchOverride: 'p2-branch', baseBranch: 'p2-branch' });
      await flush();
      expect(result.current.baseBranchOverride).toBe('p2-branch');

      deferred.p1.resolve({ id: 'p1', baseBranchOverride: 'p1-branch', baseBranch: 'p1-branch' });
      await flush();

      // The late-arriving, superseded p1 response must NOT have clobbered p2's
      // already-settled state.
      expect(result.current.baseBranchOverride).toBe('p2-branch');
      expect(result.current.baseBranch).toBe('p2-branch');
    },
  );

  it('a stale reload triggered by a PATCH on the old project is also discarded after switching projects', async () => {
    stubServer();
    // Every GET to /api/tanks/p1 after the very first (mount) one is deferred
    // and explicitly resolved by the test — this is what makes the "which
    // call wins" ordering deterministic instead of depending on incidental
    // microtask interleaving. The mount GET resolves immediately so the hook
    // starts in a known state; the PATCH also resolves immediately (its
    // response is never written directly — the hook always refetches); the
    // reload() that PATCH triggers is the deferred one under test.
    let p1GetCalls = 0;
    const p1ReloadDeferred: { resolve: (v: any) => void } = { resolve: () => {} };
    const p1ReloadPending = new Promise((resolve) => { p1ReloadDeferred.resolve = resolve; });
    const p2Deferred: { resolve: (v: any) => void } = { resolve: () => {} };
    const p2Pending = new Promise((resolve) => { p2Deferred.resolve = resolve; });
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: any) => {
      const u = String(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (u.includes('/repo/remote-branches')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
      }
      if (u.includes('/api/tanks/p1') && method === 'PATCH') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'late', baseBranch: 'late' } }), text: () => Promise.resolve('') } as Response);
      }
      if (u.includes('/api/tanks/p1')) {
        p1GetCalls += 1;
        if (p1GetCalls === 1) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: null, baseBranch: 'main' } }), text: () => Promise.resolve('') } as Response);
        }
        return p1ReloadPending.then((data) => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }), text: () => Promise.resolve('') } as Response));
      }
      if (u.includes('/api/tanks/p2')) {
        return p2Pending.then((data) => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }), text: () => Promise.resolve('') } as Response));
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
    }));

    const { result, rerender } = renderHook(
      ({ projectId }) => useProjectBaseBranch(projectId, true),
      { initialProps: { projectId: 'p1' } },
    );
    await flush();
    expect(result.current.baseBranchOverride).toBeNull();

    // Kick off a save on p1 (its PATCH resolves immediately above, but the
    // reload() it triggers is held open on `p1ReloadPending` — deliberately
    // NOT awaited here), then — before that reload settles — switch to p2.
    await act(async () => { void result.current.setBaseBranchOverride('late'); });
    rerender({ projectId: 'p2' });
    await flush();

    // Resolve p2's own GET first, establishing its state...
    p2Deferred.resolve({ id: 'p2', baseBranchOverride: 'p2-branch', baseBranch: 'p2-branch' });
    await flush();
    expect(result.current.baseBranchOverride).toBe('p2-branch');

    // ...THEN let the stale p1 post-PATCH reload resolve. It must be
    // discarded (the project changed underneath it), never overwriting p2.
    p1ReloadDeferred.resolve({ id: 'p1', baseBranchOverride: 'late', baseBranch: 'late' });
    await flush();
    expect(result.current.baseBranchOverride).toBe('p2-branch');
  });

  it(
    'a delayed initial GET for the SAME project must not clobber a fresher override once a ' +
    "PATCH's own refetch has already settled (Finding 5a: the old guard only compared projectId, " +
    'which is unchanged here, so it could not tell an OLDER same-project response from a NEWER one)',
    async () => {
      stubServer();
      let getCalls = 0;
      const initialGetDeferred: { resolve: (v: any) => void } = { resolve: () => {} };
      const initialGetPending = new Promise((resolve) => { initialGetDeferred.resolve = resolve; });
      vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: any) => {
        const u = String(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (u.includes('/repo/remote-branches')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
        }
        if (u.includes('/api/tanks/p1') && method === 'PATCH') {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'release', baseBranch: 'release' } }), text: () => Promise.resolve('') } as Response);
        }
        if (u.includes('/api/tanks/p1')) {
          getCalls += 1;
          if (getCalls === 1) {
            // The initial mount GET is held open — it will resolve LAST, with
            // STALE (pre-PATCH) data, simulating a slow/delayed network response.
            return initialGetPending.then((data) => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }), text: () => Promise.resolve('') } as Response));
          }
          // Every later GET (the PATCH's own refetch) resolves immediately
          // with the fresh, just-saved override.
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'release', baseBranch: 'release' } }), text: () => Promise.resolve('') } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
      }));

      const { result } = renderHook(() => useProjectBaseBranch('p1', true));
      await flush();
      // The initial GET is still in flight — nothing has resolved yet.
      expect(result.current.baseBranchOverride).toBeNull();

      // The user saves an override before the initial GET ever settles. The
      // PATCH resolves immediately and its own reload() (GET #2) resolves
      // immediately too, landing the fresh state.
      await act(async () => { await result.current.setBaseBranchOverride('release'); });
      await flush();
      expect(result.current.baseBranchOverride).toBe('release');

      // NOW the stale initial GET (#1) finally resolves, with data that
      // predates the save.
      initialGetDeferred.resolve({ id: 'p1', baseBranchOverride: null, baseBranch: 'main' });
      await flush();

      // It must be discarded — a same-project response can still be stale by
      // CALL ORDER, not just by project identity.
      expect(result.current.baseBranchOverride).toBe('release');
    },
  );

  it(
    'a failed reload leaves the existing override/baseBranch state untouched instead of resetting ' +
    'to Auto (Finding 5b: `.catch(() => null)` used to apply a null project straight to state, ' +
    'wiping a real server-held override on a transient fetch failure)',
    async () => {
      stubServer();
      let getCalls = 0;
      vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: any) => {
        const u = String(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (u.includes('/repo/remote-branches')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
        }
        if (u.includes('/api/tanks/p1') && method === 'PATCH') {
          // The save itself succeeds server-side...
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'other', baseBranch: 'other' } }), text: () => Promise.resolve('') } as Response);
        }
        if (u.includes('/api/tanks/p1')) {
          getCalls += 1;
          if (getCalls === 1) {
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'release', baseBranch: 'release' } }), text: () => Promise.resolve('') } as Response);
          }
          // ...but the PATCH's own post-save refetch hits a transient network
          // failure — the server still holds the new override, this hook
          // just failed to LEARN that on this particular attempt.
          return Promise.reject(new Error('network down'));
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
      }));

      const { result } = renderHook(() => useProjectBaseBranch('p1', true));
      await flush();
      expect(result.current.baseBranchOverride).toBe('release');

      await act(async () => { await result.current.setBaseBranchOverride('other'); });
      await flush();

      // The failed refetch must NOT have reset state to Auto (null) — it
      // should leave the last known-good value in place.
      expect(result.current.baseBranchOverride).toBe('release');
      expect(result.current.baseBranch).toBe('release');
    },
  );

  it(
    'Codex regression 1: a stale project\'s post-PATCH reload must not claim a sequence slot at all, ' +
    "or it can strand the CURRENT project's own in-flight reload as discarded (seq mismatch) with " +
    'nothing left to apply — since this hook does not poll, that leaves the new project showing the ' +
    'old project\'s stale data indefinitely. Scenario: p1 PATCH pending -> switch to p2 (p2 reload ' +
    'claims seq N) -> p1 PATCH resolves, its stale reload() claims seq N+1 -> p2\'s own fetch resolves ' +
    'and is wrongly discarded (N !== N+1) -> p1\'s stale fetch resolves but is separately discarded by ' +
    'the projectId check -> nothing ever applies for p2',
    async () => {
      stubServer();
      const patchDeferred: { resolve: (v: any) => void } = { resolve: () => {} };
      const patchPending = new Promise((resolve) => { patchDeferred.resolve = resolve; });
      const p1ReloadGetDeferred: { resolve: (v: any) => void } = { resolve: () => {} };
      const p1ReloadGetPending = new Promise((resolve) => { p1ReloadGetDeferred.resolve = resolve; });
      const p2GetDeferred: { resolve: (v: any) => void } = { resolve: () => {} };
      const p2GetPending = new Promise((resolve) => { p2GetDeferred.resolve = resolve; });
      let p1GetCalls = 0;

      vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: any) => {
        const u = String(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (u.includes('/repo/remote-branches')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
        }
        if (u.includes('/api/tanks/p1') && method === 'PATCH') {
          return patchPending.then(() => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'p1-new', baseBranch: 'p1-new' } }), text: () => Promise.resolve('') } as Response));
        }
        if (u.includes('/api/tanks/p1')) {
          p1GetCalls += 1;
          if (p1GetCalls === 1) {
            // Initial mount GET for p1 — resolves immediately.
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { id: 'p1', baseBranchOverride: 'initial-p1', baseBranch: 'initial-p1' } }), text: () => Promise.resolve('') } as Response);
          }
          // The PATCH's own post-save reload GET — deferred.
          return p1ReloadGetPending.then((data) => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }), text: () => Promise.resolve('') } as Response));
        }
        if (u.includes('/api/tanks/p2')) {
          return p2GetPending.then((data) => ({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }), text: () => Promise.resolve('') } as Response));
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [] }), text: () => Promise.resolve('') } as Response);
      }));

      const { result, rerender } = renderHook(
        ({ projectId }) => useProjectBaseBranch(projectId, true),
        { initialProps: { projectId: 'p1' } },
      );
      await flush();
      expect(result.current.baseBranchOverride).toBe('initial-p1');

      // Kick off a save on p1 — the PATCH is held open (deliberately not awaited).
      act(() => { void result.current.setBaseBranchOverride('p1-new'); });
      await flush();

      // Switch to p2 BEFORE the PATCH resolves. This fires p2's own mount
      // reload — its GET is deferred (p2GetPending), so it hasn't landed yet.
      rerender({ projectId: 'p2' });
      await flush();

      // NOW the stale p1 PATCH resolves, invoking its `.then(() => reload())`
      // — the OLD (p1-scoped) reload closure, running well after the switch.
      await act(async () => { patchDeferred.resolve(undefined); await flush(); });

      // ...and only THEN does p2's own GET (already in flight before the
      // stale p1 reload ran) finally resolve.
      await act(async () => {
        p2GetDeferred.resolve({ id: 'p2', baseBranchOverride: 'p2-branch', baseBranch: 'p2-branch' });
        await flush();
      });

      // p2's legitimate, current-project response must have been applied —
      // not discarded because a stale p1 reload claimed a sequence slot out
      // from under it.
      expect(result.current.baseBranchOverride).toBe('p2-branch');
      expect(result.current.baseBranch).toBe('p2-branch');

      // Let the stale p1 reload's own (separately deferred) GET resolve too
      // — it must still be discarded by the projectId check, never clobbering p2.
      p1ReloadGetDeferred.resolve({ id: 'p1', baseBranchOverride: 'p1-new', baseBranch: 'p1-new' });
      await flush();
      expect(result.current.baseBranchOverride).toBe('p2-branch');
    },
  );
});
