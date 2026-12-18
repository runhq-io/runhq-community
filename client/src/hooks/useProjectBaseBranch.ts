import { useState, useCallback, useEffect, useRef } from 'react';
import { fetchProject, fetchRemoteBranches, setProjectBaseBranchOverride } from '../api/githubApi';

/**
 * The project's explicit base-branch override (null = Auto, follow the
 * GitHub default) plus the resulting effective base branch — both live on the
 * `Project` record, not the GitHub link row, so this is a separate lens
 * rather than being baked into {@link useProjectGithub}. That hook is shared
 * by every PR/audit consumer (JobView, GitView, TodoDetailPanel, …); folding
 * this in there would mean all of them pay for an extra `/api/tanks/:id`
 * fetch on every reload regardless of whether they show the base branch.
 * Mirrors {@link useProjectGithubHealth}'s `enabled`-gated contract instead.
 *
 * Pass `enabled=false` (e.g. before a link exists) to skip fetching — the
 * base-branch picker is only meaningful once a repo is linked.
 */
export function useProjectBaseBranch(projectId: string, enabled: boolean) {
  const [baseBranchOverride, setBaseBranchOverrideState] = useState<string | null>(null);
  const [baseBranch, setBaseBranchState] = useState<string | null>(null);
  // `null` means "unknown" (the remote couldn't be reached / listRemoteBranches
  // returned null) — distinct from a genuinely empty list. Callers must not
  // treat null as "no branches exist".
  const [remoteBranches, setRemoteBranches] = useState<string[] | null>(null);
  // `reload()` is called from two places that share no single effect-cleanup
  // scope — the mount/project-change effect below, AND (unguarded by any
  // effect) `setBaseBranchOverride`'s post-PATCH refetch. GitHubSection is
  // rendered without a remounting key (ServerPage renders
  // `<ProjectSettingsPage project={selectedProject}/>` and swaps `project`
  // in place), so switching projects reuses this same hook instance instead
  // of getting a fresh one. Without a guard, an in-flight `fetchProject` for
  // the OLD project — including one kicked off by a PATCH that resolves after
  // the user has already navigated away — can resolve AFTER the new
  // project's fetch and clobber its state with stale data.
  //
  // A plain monotonic call-order counter is NOT enough here: the post-PATCH
  // reload for the OLD project can be *invoked* (not just resolved) after the
  // switch already happened — e.g. a save kicked off right before navigating
  // away — which would make it look like the "latest" call by pure ordering
  // even though it's fetching the wrong project. So the guard instead tags
  // each call with the project it was actually requested FOR (closure-
  // captured, since `reload` is recreated per `projectId`) and compares
  // against the CURRENT `projectId` at resolution time via a ref kept in sync
  // every render — a mismatch means the project changed underneath this call,
  // regardless of when the call itself started.
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;

  // The projectId check above is NOT sufficient on its own: it only catches a
  // cross-PROJECT race. Two reload() calls for the SAME project can also
  // resolve out of order — e.g. the initial mount GET is slow, then a save
  // fires its own PATCH + refetch which resolves first, then the slow initial
  // GET finally lands with pre-save data and would clobber the fresher state
  // right back to Auto even though `requestedFor === currentProjectIdRef`
  // the whole time. A monotonic call-order sequence number closes that gap:
  // each invocation claims the next value at CALL time, and a result is only
  // applied if its sequence is still the highest one claimed — i.e. nothing
  // newer was invoked in the meantime, regardless of resolution order.
  const reloadSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const requestedFor = projectId;
    // A reload closure that's already stale AT INVOCATION TIME (e.g. a
    // PATCH's `.then(() => reload())` that only fires after the project has
    // since switched away) must not claim a sequence slot, or even fetch, at
    // all. It WILL be discarded eventually by the projectId check below
    // regardless — but by then it has already incremented the shared
    // sequence counter, which can strand the CURRENT project's own,
    // legitimately-latest reload: that call claimed an earlier (lower)
    // sequence number before this stale one ran, so when ITS fetch resolves
    // it finds itself no longer "the latest" and discards a perfectly good,
    // current-project response — leaving nothing applied at all, forever
    // (this hook has no poll to eventually correct it).
    if (requestedFor !== currentProjectIdRef.current) return;
    const seq = ++reloadSeqRef.current;
    const project = await fetchProject(requestedFor).catch(() => null);
    if (seq !== reloadSeqRef.current) return; // a newer reload() was invoked since this one started — discard
    if (requestedFor !== currentProjectIdRef.current) return; // the project changed since this call was made — discard
    if (project === null) return; // fetch failed (or a superseded call already handled) — leave existing state untouched rather than resetting to Auto
    setBaseBranchOverrideState(project.baseBranchOverride ?? null);
    setBaseBranchState(project.baseBranch ?? null);
  }, [projectId]);

  useEffect(() => {
    if (!enabled) return;
    void reload();
  }, [enabled, reload]);

  // Remote branch names for the picker's option list — fetched once per
  // project, independent of the override's own load/save cycle above.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchRemoteBranches(projectId)
      .then((branches) => { if (!cancelled) setRemoteBranches(branches); })
      .catch(() => { if (!cancelled) setRemoteBranches(null); }); // unreachable — unknown, not empty
    return () => { cancelled = true; };
  }, [enabled, projectId]);

  // The server re-verifies a non-null value against the remote before
  // persisting (400 + a user-facing reason on a bad branch) — a rejection
  // propagates as a thrown `GithubApiError` so the caller can show it and
  // leave the previous selection in place. Kept simple on success: no
  // optimistic cache surgery, just refetch the project.
  const setBaseBranchOverride = useCallback(
    (value: string | null) => setProjectBaseBranchOverride(projectId, value).then(() => reload()),
    [projectId, reload],
  );

  return { baseBranchOverride, baseBranch, remoteBranches, setBaseBranchOverride };
}
