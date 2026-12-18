// @vitest-environment jsdom
/**
 * The workspace's local base branch followed (or failed to follow) a move on
 * GitHub that nobody in this browser initiated. A UI merge hands its sync
 * result to the client that clicked; these arrive over the wire with no caller,
 * and the FAILED ones — the checkout the preview serves from is still stale —
 * are what this store keeps so a viewer can be told.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { BaseBranchSyncedPayload } from '@runhq/server-protocol';

const requestJson = vi.fn();
vi.mock('./repoApi', () => ({ requestJson: (...args: unknown[]) => requestJson(...args) }));

const { useBaseBranchSyncStore, pendingAlertFor, standingAlertFor, deferredSyncIn } = await import('./baseBranchSyncStore');
const { useProjectStore } = await import('../stores/projectStore');

type Listener = (p: BaseBranchSyncedPayload) => void;
let listeners: Listener[] = [];
let teardown: (() => void) | null = null;

function installWs() {
  (window as unknown as { server: unknown }).server = {
    github: {
      onBaseBranchSynced: (cb: Listener) => {
        listeners.push(cb);
        return () => { listeners = listeners.filter((l) => l !== cb); };
      },
    },
  };
  teardown = useBaseBranchSyncStore.getState().setupListeners();
}
const fire = (p: BaseBranchSyncedPayload) => listeners.forEach((l) => l(p));

const dirty = (projectId = 'p1', blockedPaths = ['.env']): BaseBranchSyncedPayload => ({
  projectId, trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths },
});
const ok = (projectId = 'p1'): BaseBranchSyncedPayload => ({
  projectId, trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' },
});

beforeEach(() => { useBaseBranchSyncStore.getState().clearAll(); requestJson.mockReset(); });
afterEach(() => {
  teardown?.(); teardown = null; listeners = [];
  useBaseBranchSyncStore.getState().clearAll();
  // @ts-expect-error test shim
  delete window.server;
});

describe('baseBranchSyncStore', () => {
  it('keeps a FAILED sync as a pending alert for its project', () => {
    installWs();
    fire(dirty());
    const alert = pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1');
    expect(alert?.sync).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] });
    expect(alert?.trigger).toBe('push');
  });

  // A deploy is running in the checkout: the merge waits for it (not a failure).
  it('holds a deferred sync as a wait for every merged branch, and keeps a standing failure under it', () => {
    installWs();
    const deferred = (branch: string): BaseBranchSyncedPayload => ({
      projectId: 'p1', trigger: 'pr_merged', branch, sync: { baseBranch: 'main', outcome: 'deferred_for_deploy', localTip: 'abc' },
    });
    fire(deferred('ticket-a'));
    fire(deferred('ticket-b'));
    const st = useBaseBranchSyncStore.getState();
    expect(deferredSyncIn(st, 'p1', { branch: 'ticket-a' })).toBeTruthy();
    expect(deferredSyncIn(st, 'p1', { branch: 'ticket-b' })).toBeTruthy();
    expect(deferredSyncIn(st, 'p1', { branch: 'ticket-z' })).toBeNull();
    expect(standingAlertFor(st, 'p1')).toBeNull();
    expect(useBaseBranchSyncStore.getState().raised).toEqual({});

    // The deploy ends and the merge applies: the wait is over.
    fire(ok());
    expect(deferredSyncIn(useBaseBranchSyncStore.getState(), 'p1', 'project')).toBeNull();

    // A dirty checkout standing: a deferral does not hide it.
    fire(dirty());
    fire(deferred('ticket-c'));
    expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')?.sync.outcome).toBe('dirty');
  });

  it('ignores a successful sync — nothing to tell anyone', () => {
    installWs();
    fire(ok());
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
  });

  it('silent no-ops (already current, no local base, not a repo) are not alerts either', () => {
    installWs();
    for (const outcome of ['already_current', 'no_local_base', 'not_a_repo'] as const) {
      fire({ projectId: 'p1', trigger: 'pr_merged', sync: { baseBranch: 'main', outcome } });
      expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    }
  });

  it('a later successful sync clears the alert: the checkout caught up, the warning is stale', () => {
    installWs();
    fire(dirty());
    fire(ok());
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
  });

  it('"Got it" lowers the modal but the failure still stands: the chip keeps showing it', () => {
    installWs();
    fire(dirty('p1', ['.env']));
    useBaseBranchSyncStore.getState().dismiss('p1');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')?.sync.blockedPaths).toEqual(['.env']);
  });

  it('the chip re-raises the modal for the standing failure', () => {
    installWs();
    fire(dirty());
    useBaseBranchSyncStore.getState().dismiss('p1');
    useBaseBranchSyncStore.getState().raise('p1');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).not.toBeNull();
    // Nothing standing ⇒ nothing to raise.
    useBaseBranchSyncStore.getState().raise('p2');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p2')).toBeNull();
  });

  it('the SAME failure again stays lowered; a DIFFERENT failure is raised again', () => {
    // A permanently dirty checkout would otherwise re-raise the modal on every
    // push to main — for a condition the user was already told about. When the
    // blocking condition changes, they are told again.
    installWs();
    fire(dirty('p1', ['.env']));
    useBaseBranchSyncStore.getState().dismiss('p1');

    fire(dirty('p1', ['.env']));
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();

    fire(dirty('p1', ['.env', 'package-lock.json']));
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')?.sync.blockedPaths).toEqual(['.env', 'package-lock.json']);
  });

  it('after a success, the same failure recurring is news again', () => {
    installWs();
    fire(dirty());
    useBaseBranchSyncStore.getState().dismiss('p1');
    fire(ok());
    expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    fire(dirty());
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).not.toBeNull();
  });

  it('alerts are per project', () => {
    installWs();
    fire(dirty('p1'));
    fire(dirty('p2', ['dist']));
    useBaseBranchSyncStore.getState().dismiss('p1');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p2')?.sync.blockedPaths).toEqual(['dist']);
  });

  it('a repeat of the SAME failure keeps the alert the user is already looking at (no title churn)', () => {
    // One merge reaches the workspace as a push AND as a PR merge; if both
    // fail identically — and neither knows more than the other — the open
    // modal must not swap its headline mid-read.
    installWs();
    fire({ projectId: 'p1', trigger: 'pr_merged', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    const first = pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1');
    fire({ projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBe(first);
  });

  it('a repeat that names the merged branch claims the failure for that branch\'s job', () => {
    // The push webhook beats the merge response. Left as the push's, the
    // failure has no job: the modal pops over whatever job is on screen and
    // "Sync in a job" writes the merge's work order into THAT job's coder —
    // the bug this exists to end. The branch is known a moment later; take it.
    installWs();
    const sync = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['.env'] };
    fire({ projectId: 'p1', trigger: 'push', sync });
    // Unowned: raised wherever the user is.
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-b')?.trigger).toBe('push');

    useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }, { live: true });
    const owned = standingAlertFor(useBaseBranchSyncStore.getState(), 'p1');
    expect(owned).toMatchObject({ trigger: 'pr_merged', branch: 'ticket-a' });
    // Owned by ticket-a's job now: pending there, not over ticket-b's.
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-b')).toBeNull();
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-a')).toBe(owned);
    // Still the same failure the user was told about — "Got it" once is enough.
    useBaseBranchSyncStore.getState().dismiss('p1');
    fire({ projectId: 'p1', trigger: 'push', sync });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-a')).toBeNull();
    expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')?.branch).toBe('ticket-a');
  });

  it('the chip summons an owned failure to wherever the user is; a live arrival raises it at its job', () => {
    installWs();
    const sync = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['.env'] };
    fire({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-b')).toBeNull();
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', null)).toBeNull();

    useBaseBranchSyncStore.getState().raise('p1');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-b')?.branch).toBe('ticket-a');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', null)?.branch).toBe('ticket-a');

    // A new failure (other files) arriving live goes back to its job.
    fire({ projectId: 'p1', trigger: 'pr_merged', sync: { ...sync, blockedPaths: ['dist'] }, branch: 'ticket-a' });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-b')).toBeNull();
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-a')?.sync.blockedPaths).toEqual(['dist']);
  });

  it('the merge button\'s own response and the broadcast of the same merge are ONE failure, whichever lands first', () => {
    // The workspace broadcasts before the merge's HTTP response returns; both
    // report the identical refusal. One modal, one chip, no swap mid-read.
    installWs();
    const sync = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['.env'] };

    fire({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-1' });
    useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-1' }, { live: true });
    const first = pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-1');
    expect(first?.branch).toBe('ticket-1');

    useBaseBranchSyncStore.getState().dismiss('p1');
    fire({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-1' });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-1')).toBeNull();
    expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBe(first);
  });

  describe('hydrate', () => {
    it('picks up a failure the broadcast never reached this browser with (the boot-time catch-up) — as a standing chip, not a modal', async () => {
      // A page load is not the moment the failure happened. Popping a modal on
      // every load for a condition that has stood for hours is noise; the chip
      // carries it, and a click raises the detail.
      requestJson.mockResolvedValue({ projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
      await useBaseBranchSyncStore.getState().hydrate('p1');
      expect(requestJson).toHaveBeenCalledWith('/api/projects/p1/base-branch-sync');
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')?.trigger).toBe('boot');
      expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    });

    it('clears a stale alert when the workspace reports the checkout caught up while we were disconnected', async () => {
      installWs();
      fire(dirty());
      requestJson.mockResolvedValue({ projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
      await useBaseBranchSyncStore.getState().hydrate('p1');
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    });

    it('leaves state alone when the workspace has nothing (fresh boot) or the route is missing (older workspace)', async () => {
      installWs();
      fire(dirty());
      requestJson.mockResolvedValueOnce(null);
      await useBaseBranchSyncStore.getState().hydrate('p1');
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).not.toBeNull();

      requestJson.mockRejectedValueOnce(new Error('404'));
      await useBaseBranchSyncStore.getState().hydrate('p1');
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).not.toBeNull();
    });

    it('a slow response never overwrites a live outcome that arrived while it was in flight', async () => {
      // Hydrate reads an old `dirty`; meanwhile the workspace broadcasts that
      // the checkout caught up. The delayed response must not reopen the modal.
      installWs();
      let respond!: (v: unknown) => void;
      requestJson.mockReturnValue(new Promise((r) => { respond = r; }));
      const pending = useBaseBranchSyncStore.getState().hydrate('p1');
      fire(ok());
      respond({ projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
      await pending;
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    });

    it('the latest hydrate wins: an older response arriving after a newer one cannot reopen the alert', async () => {
      installWs();
      const responders: Array<(v: unknown) => void> = [];
      requestJson.mockImplementation(() => new Promise((r) => { responders.push(r); }));
      const first = useBaseBranchSyncStore.getState().hydrate('p1');
      const second = useBaseBranchSyncStore.getState().hydrate('p1');
      responders[1]({ projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
      await second;
      responders[0]({ projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
      await first;
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    });

    it('a hydrate in flight across clearAll (workspace switch) is discarded', async () => {
      installWs();
      let respond!: (v: unknown) => void;
      requestJson.mockReturnValue(new Promise((r) => { respond = r; }));
      const pending = useBaseBranchSyncStore.getState().hydrate('p1');
      useBaseBranchSyncStore.getState().clearAll();
      respond({ projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
      await pending;
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    });

    it('ignores a payload for a different project than the one asked about', async () => {
      requestJson.mockResolvedValue({ projectId: 'p2', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty' } });
      await useBaseBranchSyncStore.getState().hydrate('p1');
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
      expect(standingAlertFor(useBaseBranchSyncStore.getState(), 'p2')).toBeNull();
    });
  });

  it('tearing down the listeners unsubscribes', () => {
    installWs();
    expect(listeners).toHaveLength(1);
    teardown?.(); teardown = null;
    expect(listeners).toHaveLength(0);
  });
});

describe('baseBranchSyncStore — a project with auto-sync on', () => {
  const merged = (outcome: 'dirty' | 'fetch_failed' = 'dirty'): BaseBranchSyncedPayload => ({
    projectId: 'p1', trigger: 'pr_merged', branch: 'ticket-x', sync: { baseBranch: 'main', outcome, blockedPaths: ['a.php'] },
  });
  const withAutoSync = (on: boolean) => {
    useProjectStore.setState({
      projects: new Map([['p1', { id: 'p1', github: { autoSyncBaseEnabled: on } } as never]]),
    });
  };
  afterEach(() => { useProjectStore.setState({ projects: new Map() }); });

  it('does not raise "Sync in a job" for a merge the workspace already handed to the coder — the chip still stands', () => {
    withAutoSync(true);
    useBaseBranchSyncStore.getState().apply(merged(), { live: true });
    const state = useBaseBranchSyncStore.getState();
    expect(standingAlertFor(state, 'p1')).not.toBeNull();
    expect(pendingAlertFor(state, 'p1', 'ticket-x')).toBeNull();
    // The chip can still summon it.
    useBaseBranchSyncStore.getState().raise('p1');
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).not.toBeNull();
  });

  it('still raises what auto-sync does not take: a fetch failure, or a push nobody merged', () => {
    withAutoSync(true);
    useBaseBranchSyncStore.getState().apply(merged('fetch_failed'), { live: true });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-x')).not.toBeNull();
    useBaseBranchSyncStore.getState().clearAll();
    useBaseBranchSyncStore.getState().apply(dirty(), { live: true });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).not.toBeNull();
  });

  it('raises as before when auto-sync is off', () => {
    withAutoSync(false);
    useBaseBranchSyncStore.getState().apply(merged(), { live: true });
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1', 'ticket-x')).not.toBeNull();
  });
});
