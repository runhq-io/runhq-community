/**
 * hydrateWorkspaceFallback — recover a workspace whose batch `/api/init` failed.
 *
 * Lives outside ServerPage for the same reason as seedEntryProject: it is
 * asynchronous work that outlives its caller's render, and the ordering around
 * its awaits is the whole point. Buried in the component it was a fire-and-
 * forget `.catch()` that silently stranded the user on a spinner.
 *
 * A hydration generation must end in one of exactly two states:
 *
 *   - hydrated, with an entry project selected whenever the workspace has one;
 *   - a reported failure, which the caller renders as an error the user can
 *     retry.
 *
 * "Neither" was the bug: the old fallback re-fetched the entities, flipped the
 * hydrated flag, and never seeded a project — so ServerPage fell through to a
 * textless, unbounded spinner that nothing could clear, on a workspace that was
 * online and serving the whole time.
 */

export interface HydrateWorkspaceFallbackOptions {
  /**
   * The per-entity fetches that stand in for the batch payload. Run together;
   * a partial failure still yields a usable workspace.
   */
  fetches: Array<() => Promise<unknown>>;
  /**
   * Whether any workspace data actually landed once the fetches settled.
   *
   * The fetches CANNOT be judged by whether they rejected: every store's
   * `fetch*` swallows its own error internally (see projectStore.fetchProjects'
   * try/catch) and resolves anyway, so a total outage still settles as six
   * fulfilled promises. Inspecting the stores is the only honest signal that
   * recovery worked.
   */
  recovered: () => boolean;
  /**
   * Select the project this workspace entry opens, returning its id (null when
   * the workspace genuinely has none). Typically seedEntryProject; a no-op on
   * mobile, where the shell owns its own selection.
   */
  seed: () => Promise<string | null>;
  /** True once this initialization generation has been superseded or torn down. */
  isCancelled: () => boolean;
}

export interface HydrateWorkspaceFallbackResult {
  /**
   * False when recovery produced nothing. The caller must surface a retry
   * rather than an empty state: after a FAILED init, "no data" is far more
   * likely to mean "could not load" than "this workspace is empty", and
   * telling a user with eleven projects to create their first one reads as
   * data loss.
   */
  ok: boolean;
  /** The project selected for this entry, if the seed picked one. */
  seededProjectId: string | null;
}

export async function hydrateWorkspaceFallback({
  fetches,
  recovered,
  seed,
  isCancelled,
}: HydrateWorkspaceFallbackOptions): Promise<HydrateWorkspaceFallbackResult> {
  // Await them. The seed decides from the hydrated stores, so deciding before
  // these land asks "is this workspace empty?" of stores that are still empty
  // — which is how a workspace with projects could flash getting-started.
  // The `async` wrapper is load-bearing: a fetch that throws SYNCHRONOUSLY
  // would otherwise escape `allSettled` from inside `map`, reject this whole
  // function, and strand the caller on the exact spinner this exists to
  // prevent. Wrapping turns that into just another rejected settlement.
  await Promise.allSettled(fetches.map(async (run) => run()));

  if (isCancelled()) return { ok: false, seededProjectId: null };

  // Nothing came back. Reported so the caller can offer a retry instead of a
  // spinner with no exit, or an empty state that misrepresents the workspace.
  if (!recovered()) return { ok: false, seededProjectId: null };

  // Partial failure still gets a project selected: losing todos must not cost
  // the user their project view.
  let seededProjectId: string | null = null;
  try {
    seededProjectId = await seed();
  } catch (err) {
    // The workspace is usable; only the entry choice was lost. Leaving the
    // loading state matters more than the selection — ServerPage still renders
    // its channel pane listing every project, so the user can choose.
    console.warn('[ServerPage] Entry project seed failed during init recovery:', err);
  }

  if (isCancelled()) return { ok: false, seededProjectId: null };

  return { ok: true, seededProjectId };
}
