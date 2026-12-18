// @vitest-environment jsdom
/**
 * The recovery path taken when a workspace's batch `/api/init` fails.
 *
 * Regression: a project stayed on its loading screen, and restarting the
 * machine did not help. The workspace was
 * healthy the whole time: online, heartbeating, `/api/init` serving 200s. What
 * hung was the CLIENT, and restarting the machine could not help because the
 * failure is entirely client-side — every restart just re-ran the same doomed
 * sequence.
 *
 * The batch init for that workspace is a ~9.6MB payload (2056 todos, 729
 * channels, 686 agents). While its machine was cycling, that fetch rejected,
 * and the fallback below took over. The fallback re-fetched every entity
 * individually and flipped `dataHydrated` — but never seeded an entry project.
 * ServerPage renders a project when one is selected, and a getting-started
 * panel when the workspace is provably empty; with projects loaded and none
 * selected it falls through to a bare, textless, unbounded spinner. Nothing
 * re-runs the seed, so that spinner is terminal.
 *
 * Two further hazards this pins down:
 *
 *   1. NOT AWAITED — the fetches were fire-and-forget with `dataHydrated` set
 *      immediately after, so the "is this workspace empty?" question was asked
 *      of stores that were still empty. A workspace with 11 projects could
 *      therefore flash "getting started" before landing on the spinner.
 *   2. NO FAILURE STATE — when every fetch also failed there was still nothing
 *      to render but the spinner, so a total outage was indistinguishable from
 *      "still loading" and offered the user no way back.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { hydrateWorkspaceFallback } from './hydrateWorkspaceFallback';

/** A fetch whose settling this test controls, recording when it was called. */
const deferred = () => {
  let resolve!: (v?: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res as typeof resolve;
    reject = rej;
  });
  return { promise, resolve, reject };
};

let order: string[] = [];

beforeEach(() => {
  order = [];
});

const seedRecording = (id: string | null) => async () => {
  order.push('seed');
  return id;
};

describe('hydrateWorkspaceFallback', () => {
  it('seeds an entry project so a workspace with projects opens one', async () => {
    // The reported bug: without this the caller hydrates, selects nothing, and
    // ServerPage renders its terminal spinner forever.
    const result = await hydrateWorkspaceFallback({
      fetches: [async () => 'projects'],
      recovered: () => true,
      seed: seedRecording('p_initech'),
      isCancelled: () => false,
    });

    expect(result.ok).toBe(true);
    expect(result.seededProjectId).toBe('p_initech');
    expect(order).toContain('seed');
  });

  it('waits for the fetches before deciding what to seed', async () => {
    // Seeding against stores that have not been populated yet resolves "no
    // projects" and is what let a full workspace flash the empty state.
    const projects = deferred();
    const seeding = hydrateWorkspaceFallback({
      fetches: [
        async () => {
          await projects.promise;
          order.push('fetch');
        },
      ],
      recovered: () => true,
      seed: seedRecording('p_initech'),
      isCancelled: () => false,
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(order).not.toContain('seed'); // must not have decided yet

    projects.resolve();
    await seeding;

    expect(order).toEqual(['fetch', 'seed']);
  });

  it('reports failure when nothing was recovered, even though every fetch RESOLVED', async () => {
    // The production shape, and the reason this cannot key off rejections:
    // every store's fetch* swallows its own error and resolves regardless
    // (projectStore.fetchProjects has the try/catch), so a total outage still
    // settles as N fulfilled promises. Only the stores tell the truth.
    const result = await hydrateWorkspaceFallback({
      fetches: [async () => undefined, async () => undefined],
      recovered: () => false, // stores are still empty
      seed: seedRecording(null),
      isCancelled: () => false,
    });

    expect(result.ok).toBe(false);
    // Must not seed, and must not let the caller claim an empty workspace —
    // that is how a user with eleven projects gets told to create their first.
    expect(order).not.toContain('seed');
  });

  it('reports failure when every fetch rejects outright', async () => {
    const result = await hydrateWorkspaceFallback({
      fetches: [
        async () => {
          throw new Error('workspace unreachable');
        },
      ],
      recovered: () => false,
      seed: seedRecording(null),
      isCancelled: () => false,
    });

    expect(result.ok).toBe(false);
    expect(order).not.toContain('seed');
  });

  it('contains a fetch that throws SYNCHRONOUSLY instead of rejecting', async () => {
    // A sync throw escapes Promise.allSettled if the callback is not async,
    // which would reject this helper and leave the caller on the spinner it
    // exists to prevent.
    const result = await hydrateWorkspaceFallback({
      fetches: [
        () => {
          throw new Error('window.server is not defined');
        },
        async () => 'projects ok',
      ],
      recovered: () => true,
      seed: seedRecording('p_initech'),
      isCancelled: () => false,
    });

    expect(result.ok).toBe(true);
    expect(result.seededProjectId).toBe('p_initech');
  });

  it('still seeds when only some fetches fail', async () => {
    // Losing todos must not cost the user their project view.
    const result = await hydrateWorkspaceFallback({
      fetches: [
        async () => 'projects ok',
        async () => {
          throw new Error('todos failed');
        },
      ],
      recovered: () => true,
      seed: seedRecording('p_initech'),
      isCancelled: () => false,
    });

    expect(result.ok).toBe(true);
    expect(result.seededProjectId).toBe('p_initech');
  });

  it('abandons without seeding when its generation is superseded', async () => {
    // The user switched workspace while the recovery was in flight; selecting
    // now would push a project into a workspace they have already left.
    const projects = deferred();
    let cancelled = false;

    const seeding = hydrateWorkspaceFallback({
      fetches: [async () => projects.promise],
      recovered: () => true,
      seed: seedRecording('p_initech'),
      isCancelled: () => cancelled,
    });

    cancelled = true;
    projects.resolve();
    const result = await seeding;

    expect(order).not.toContain('seed');
    expect(result.seededProjectId).toBeNull();
  });

  it('survives a seed that throws rather than leaving the caller hanging', async () => {
    const result = await hydrateWorkspaceFallback({
      fetches: [async () => 'ok'],
      recovered: () => true,
      seed: async () => {
        throw new Error('storage adapter exploded');
      },
      isCancelled: () => false,
    });

    // The fetches succeeded, so the workspace is usable even though the seed
    // could not pick a project — the caller must still leave the loading state.
    expect(result.ok).toBe(true);
    expect(result.seededProjectId).toBeNull();
  });
});
