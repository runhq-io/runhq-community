import { describe, it, expect, vi } from 'vitest';
import { executeMergePullRequest, MergeInFlightError, MergeUnconfirmedError } from './mergeExecutor.js';
import { PrMergeRegistry } from './PrMergeRegistry.js';
import Database from 'better-sqlite3';
import { JobPrivacy, NOTHING_PRIVATE } from '../privacy/JobPrivacy.js';

/** What `AbortSignal.timeout` produces when we give up waiting. */
const abort = () => Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });

function make(over: { merge?: unknown; getPull?: unknown } = {}) {
  const emitted: Array<[string, unknown]> = [];
  const github = {
    mergePullRequest: (over.merge as never) ?? vi.fn(async () => ({ merged: true, message: 'ok' })),
    getPullRequest: (over.getPull as never) ?? vi.fn(async () => ({ number: 7, state: 'open' })),
  };
  const projectRepoService = { syncBaseAfterMerge: vi.fn(async () => ({ baseBranch: 'main', outcome: 'fast_forwarded' })) };
  const deps = {
    github,
    projectRepoService,
    jobService: { getByGitBranch: vi.fn(() => null) },
    eventBus: { emit: (name: string, payload: unknown) => { emitted.push([name, payload]); } },
    serverId: 'ws',
    privacy: NOTHING_PRIVATE,
  } as never;
  return { deps, emitted, github, projectRepoService };
}

const args = {
  projectId: 'p1',
  link: { installationId: 5, owner: 'octo', repo: 'app' },
  prNumber: 7,
  method: 'merge' as const,
  baseRef: 'main',
  headRef: 'feature',
};

const names = (emitted: Array<[string, unknown]>) => emitted.map(([n]) => n);

describe('executeMergePullRequest — timeout recovery', () => {
  it('reports success when the merge timed out but GitHub says it landed', async () => {
    // The dangerous case. Reporting failure here would send the user off to
    // re-merge a branch that already landed.
    const { deps, emitted, projectRepoService } = make({
      merge: vi.fn(async () => { throw abort(); }),
      getPull: vi.fn(async () => ({ number: 7, state: 'merged' })),
    });
    const res = await executeMergePullRequest(deps, args);
    expect(res.merged).toBe(true);
    expect(names(emitted)).toContain('pr:linked');
    expect(names(emitted)).toContain('branch-status:invalidated');
    expect(projectRepoService.syncBaseAfterMerge).toHaveBeenCalled();
    // Every viewer (and the on-demand registry) hears how the local base fared.
    // …and WHICH branch's merge moved it: that branch's job is where a viewer's
    // "Sync in a job" hands the local fix.
    expect(emitted.find((e) => e[0] === 'base-branch:synced')?.[1]).toEqual({
      projectId: args.projectId, trigger: 'pr_merged', sync: { baseBranch: 'main', outcome: 'fast_forwarded' }, branch: 'feature',
    });
  });

  it('reports a retryable failure when the PR is still open after the timeout', async () => {
    const { deps, emitted } = make({
      merge: vi.fn(async () => { throw abort(); }),
      getPull: vi.fn(async () => ({ number: 7, state: 'open' })),
    });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(/couldn’t confirm/i);
    // Typed, so a caller never reads "unknown" as GitHub's refusal.
    await expect(executeMergePullRequest(deps, args)).rejects.toBeInstanceOf(MergeUnconfirmedError);
    expect(names(emitted)).not.toContain('pr:linked');
  });

  it('says it does not know when the re-check ALSO fails', async () => {
    const { deps, emitted } = make({
      merge: vi.fn(async () => { throw abort(); }),
      getPull: vi.fn(async () => { throw new Error('broker down'); }),
    });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(/lost contact/i);
    await expect(executeMergePullRequest(deps, args)).rejects.toBeInstanceOf(MergeUnconfirmedError);
    // Crucially: no merged broadcast on an unknown outcome. Announcing a merge
    // we cannot confirm is worse than admitting we don't know.
    expect(names(emitted)).not.toContain('pr:linked');
    expect(names(emitted)).not.toContain('branch-status:invalidated');
  });

  it('does not re-check when GitHub gave a real refusal', async () => {
    // A refusal always arrives through CloudGithubClient.json, which stamps the
    // HTTP status — modelling it as a bare status-less Error would be modelling
    // something that never happens, and a status-less throw genuinely does mean
    // "we never got a reply" (see isInconclusive).
    const { deps, github } = make({
      merge: vi.fn(async () => {
        throw Object.assign(new Error('Pull Request is not mergeable'), { status: 405 });
      }),
    });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(/not mergeable/);
    await expect(executeMergePullRequest(deps, args)).rejects.not.toBeInstanceOf(MergeUnconfirmedError);
    expect(github.getPullRequest).not.toHaveBeenCalled();
  });

  it('treats a plain AbortError the same as a TimeoutError', async () => {
    const { deps } = make({
      merge: vi.fn(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }),
      getPull: vi.fn(async () => ({ number: 7, state: 'merged' })),
    });
    await expect(executeMergePullRequest(deps, args)).resolves.toMatchObject({ merged: true });
  });

  it('leaves the happy path untouched', async () => {
    const { deps, emitted, github } = make();
    const res = await executeMergePullRequest(deps, args);
    expect(res.merged).toBe(true);
    expect(github.getPullRequest).not.toHaveBeenCalled();
    expect(names(emitted)).toContain('pr:linked');
  });
});

describe('executeMergePullRequest — broadcast order', () => {
  it('invalidates branch statuses BEFORE announcing the merged PR, and both after the base sync', async () => {
    // The client treats a merged `pr:linked` as "the refs moved out from under
    // what I hold" and paints an optimistic in-base placeholder — but only when
    // it is already owed a read, which the invalidation is what tells it. The
    // webhook route (internal-pr-linked.ts) keeps the same order; a producer
    // that announced first would leave the client with a stale, non-stale-
    // looking entry for one read's duration.
    const { deps, emitted, projectRepoService } = make();
    await executeMergePullRequest(deps, args);
    const order = names(emitted);
    expect(projectRepoService.syncBaseAfterMerge).toHaveBeenCalledTimes(1);
    expect(order.indexOf('branch-status:invalidated')).toBeLessThan(order.indexOf('pr:linked'));
    // …and the push says so, so a client can tell this producer from an older
    // one that announced before it fetched.
    expect(emitted.find((e) => e[0] === 'pr:linked')?.[1]).toMatchObject({ state: 'merged', refsFetched: true });
  });
});

/** A broker failure carrying an HTTP status, exactly as CloudGithubClient.json throws. */
const brokerStatus = (status: number) =>
  Object.assign(new Error(`Cloud GitHub call failed: ${status}`), { status });

describe('executeMergePullRequest — an inconclusive failure is not a "no"', () => {
  it('re-checks when the BROKER times out with a 504 and the merge actually landed', async () => {
    // The gap a plain abort-name check misses: GitHub merged, the broker gave up
    // waiting and answered 504. Reporting that as a failure would send the user
    // to re-merge a landed branch — the same invariant the abort path protects.
    const { deps, emitted } = make({
      merge: vi.fn(async () => { throw brokerStatus(504); }),
      getPull: vi.fn(async () => ({ number: 7, state: 'merged' })),
    });
    const res = await executeMergePullRequest(deps, args);
    expect(res.merged).toBe(true);
    expect(names(emitted)).toContain('pr:linked');
  });

  it('re-checks on any 5xx, and still reports failure when the PR is genuinely open', async () => {
    const { deps, emitted } = make({
      merge: vi.fn(async () => { throw brokerStatus(502); }),
      getPull: vi.fn(async () => ({ number: 7, state: 'open' })),
    });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(/couldn’t confirm|still open/i);
    expect(names(emitted)).not.toContain('pr:linked');
  });

  it('re-checks a transport failure that never got a status at all', async () => {
    const { deps } = make({
      merge: vi.fn(async () => { throw new TypeError('fetch failed'); }),
      getPull: vi.fn(async () => ({ number: 7, state: 'merged' })),
    });
    await expect(executeMergePullRequest(deps, args)).resolves.toMatchObject({ merged: true });
  });

  it('does NOT re-check a 4xx — GitHub gave a real answer', async () => {
    const { deps, github } = make({
      merge: vi.fn(async () => { throw brokerStatus(422); }),
    });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(/422/);
    expect(github.getPullRequest).not.toHaveBeenCalled();
  });
});

describe('executeMergePullRequest — the registry claim', () => {
  const withRegistry = (over: Parameters<typeof make>[0] = {}) => {
    const events: unknown[] = [];
    const registry = new PrMergeRegistry({ emit: (p) => events.push(p) });
    const base = make(over);
    (base.deps as { prMergeRegistry?: unknown }).prMergeRegistry = registry;
    return { ...base, registry, events };
  };

  it('claims for the duration and releases on success', async () => {
    const { deps, registry } = withRegistry();
    await executeMergePullRequest(deps, { ...args, actor: { userId: 'u1', userName: 'Sam' } });
    expect(registry.get('p1', 7)).toBeNull();
  });

  it('the claim names the PR\'s head branch while the merge runs — a vouched-for ref only', async () => {
    // A push of the base that lands mid-merge is attributed to this head by
    // the base reconcile; a name that is not a ref never gets that far.
    const { deps, registry } = withRegistry({
      merge: vi.fn(async () => { expect(registry.get('p1', 7)?.headRef).toBe('feature'); return { merged: true, message: 'ok' }; }),
    });
    await executeMergePullRequest(deps, args);

    const unsafe = withRegistry({
      merge: vi.fn(async () => { expect(unsafe.registry.get('p1', 7)?.headRef).toBeNull(); return { merged: true, message: 'ok' }; }),
    });
    await executeMergePullRequest(unsafe.deps, { ...args, headRef: 'evil branch; rm -rf' });
  });

  it('releases the claim when the merge throws', async () => {
    const { deps, registry } = withRegistry({ merge: vi.fn(async () => { throw new Error('nope'); }) });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow();
    expect(registry.get('p1', 7)).toBeNull();
  });

  it('refuses a concurrent merge of the same PR with a typed error naming the holder', async () => {
    const { deps, registry } = withRegistry();
    registry.claim({ projectId: 'p1', prNumber: 7, method: 'merge', headRef: null, startedAt: 1, userId: 'u9', userName: 'Alex' });
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(MergeInFlightError);
    await expect(executeMergePullRequest(deps, args)).rejects.toThrow(/Alex/);
    // The holder's claim survives the refusal.
    expect(registry.get('p1', 7)?.userName).toBe('Alex');
  });

  it('claims for the AUTOMATED path too, so a human viewer sees it as busy', async () => {
    // An unattended merge has no user, but the PR is still on screen with a
    // Merge button next to it — an unclaimed automated merge lets a human fire a
    // second one at the same pull request.
    const { deps, registry, events } = withRegistry({
      merge: vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); return { merged: true, message: 'ok' }; }),
    });
    const run = executeMergePullRequest(deps, args); // no actor — automated
    await new Promise((r) => setTimeout(r, 1));
    expect(registry.get('p1', 7)).toMatchObject({ userId: null, userName: null });
    await run;
    expect(events).toHaveLength(2); // claim + release, broadcast to every viewer
  });

  it('works with no registry wired at all', async () => {
    const { deps } = make();
    await expect(executeMergePullRequest(deps, args)).resolves.toMatchObject({ merged: true });
  });
});

describe('executeMergePullRequest — a private (browser) job’s pull request', () => {
  function withPrivateJob() {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, team_visible_at INTEGER, channel_id TEXT, launch_json TEXT); CREATE TABLE private_job_branches (branch TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (branch, job_id))');
    const privacy = new JobPrivacy(sqlite);
    privacy.makePrivate('j_priv', 'charlie', 'browser');
    const merge = vi.fn(async () => ({ merged: true, message: 'ok' }));
    // GitHub's own answer for the PR's head: what decides, never the caller's headRef.
    const getPull = vi.fn(async () => ({ number: 7, state: 'open', headRef: 'ticket-priv' }));
    const { deps } = make({ merge, getPull });
    const job = { id: 'j_priv', projectId: 'p1', gitBranch: 'ticket-priv' };
    Object.assign(deps as object, { privacy, jobService: { getByGitBranch: vi.fn((_s: string, b: string) => (b === 'ticket-priv' ? job : null)) } });
    return { deps, merge };
  }

  it('is merged by nobody but its member, whatever head the caller names (or omits), and not by RunHQ itself', async () => {
    for (const [actor, headRef] of [[{ userId: 'dave', userName: 'Dave' }, null], [{ userId: 'alice', userName: 'Alice' }, 'feature'], [undefined, 'ticket-priv']] as const) {
      const { deps, merge } = withPrivateJob();
      await expect(executeMergePullRequest(deps, { ...args, headRef, actor })).rejects.toMatchObject({ status: 403 });
      expect(merge).not.toHaveBeenCalled();
    }
  });

  it('is refused through another project linked to the same repository (the caller picks the project, not GitHub)', async () => {
    const { deps, merge } = withPrivateJob();
    await expect(
      executeMergePullRequest(deps, { ...args, projectId: 'p_other_same_repo', headRef: null, actor: { userId: 'dave', userName: 'Dave' } }),
    ).rejects.toMatchObject({ status: 403 });
    expect(merge).not.toHaveBeenCalled();
  });

  it('its member merges it', async () => {
    const { deps, merge } = withPrivateJob();
    const res = await executeMergePullRequest(deps, { ...args, headRef: null, actor: { userId: 'charlie', userName: 'Charlie' } });
    expect(res.merged).toBe(true);
    expect(merge).toHaveBeenCalled();
  });
});
