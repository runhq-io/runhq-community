import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitMerge, ChevronDown, Loader, AlertTriangle, RefreshCw, X, Wrench, ExternalLink, Lock, Info, GitPullRequest, Check, Circle, CloudOff } from 'lucide-react';
import { MERGE_METHODS, type MergeMethod } from '@runhq/ui';
import { InstantTooltip } from '../InstantTooltip';

// The merge vocabulary lives in @runhq/ui (shared with the mobile Git pane);
// re-exported here because this module is the client's import path for it.
export { MERGE_METHODS, DRAFT_PR_MERGE_DISABLED_REASON, mergeErrorIsConflict } from '@runhq/ui';
export type { MergeMethod } from '@runhq/ui';

const MERGE_MENU_WIDTH = 176;
const MERGE_MENU_HEIGHT = 104;
const MERGE_MENU_MARGIN = 8;

/**
 * Size scale for the split button. `sm` (default) is the compact form for the
 * dense Pull Requests tab toolbar; `md` matches the taller `text-xs`/`py-1`
 * chips in the job-header and task-panel rows so Merge lines up with the branch
 * / PR / audit controls beside it instead of sitting a size smaller.
 */
export type MergeButtonSize = 'sm' | 'md';

/** Split merge button: default click merges, chevron opens the method menu. */
export const MergeButton: React.FC<{
  busy: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onMerge: (method: MergeMethod) => void;
  size?: MergeButtonSize;
  /**
   * When the button is disabled *because the PR is a draft* and the caller can
   * un-draft it (it has the task in context), pass this to render an enabled
   * "Mark ready" button beside the locked Merge control. Clicking it marks the
   * task done — the same signal that un-drafts the PR — turning the old "go find
   * a status field" riddle into a one-click action. Omit it (e.g. the repo-wide
   * PR list, which has no task handle) and only the explanatory tooltip shows.
   */
  onMarkReady?: () => void;
  /** True while an `onMarkReady` request is in flight — shows a spinner. */
  markReadyBusy?: boolean;
  /**
   * Replaces the default "Merging…" while `busy`. Used to name the person when
   * the merge belongs to SOMEBODY ELSE — a disabled button with no explanation
   * reads as broken, whereas "Sam is merging…" reads as "wait your turn".
   * Ignored when not busy.
   */
  busyLabel?: string;
}> = ({ busy, disabled, disabledReason, onMerge, size = 'sm', onMarkReady, markReadyBusy, busyLabel }) => {
  // The button is cramped, so it gets the terse form; the tooltip and the
  // screen-reader announcement have room for the full sentence. An explicit
  // `busyLabel` (naming who is merging) is already a sentence and is used as-is.
  const workingLabel = busyLabel ?? 'Merging…';
  const workingSentence = busyLabel ?? 'Merging this pull request…';
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);

  const updateMenuPosition = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) {
      setMenuPos(null);
      return;
    }
    const left = Math.max(
      MERGE_MENU_MARGIN,
      Math.min(rect.right - MERGE_MENU_WIDTH, window.innerWidth - MERGE_MENU_WIDTH - MERGE_MENU_MARGIN),
    );
    const opensUp = rect.bottom + 4 + MERGE_MENU_HEIGHT > window.innerHeight - MERGE_MENU_MARGIN;
    const top = opensUp
      ? Math.max(MERGE_MENU_MARGIN, rect.top - 4 - MERGE_MENU_HEIGHT)
      : rect.bottom + 4;
    setMenuPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    updateMenuPosition();
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', updateMenuPosition);
    window.addEventListener('scroll', updateMenuPosition, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updateMenuPosition);
      window.removeEventListener('scroll', updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  // The split button. When disabled (a draft PR) it switches to a muted slate
  // palette — a green button at 50% opacity still reads as "clickable but
  // broken", which is exactly the confusion we're avoiding — and swaps the merge
  // glyph for a lock so the blocked state is legible without hovering. The two
  // buttons also get `pointer-events-none` so hover falls through to the
  // InstantTooltip wrapper below (disabled controls otherwise swallow the hover
  // and no tooltip shows). `busy` (an in-flight merge) stays green with a
  // spinner; only the `disabled` prop triggers the slate/lock treatment.
  // `busy` keeps FULL strength — dimming it to 50% was the other half of the
  // "stuck button" impression: a faded control reads as blocked, not as working.
  // The only reason this class set is ever applied to a disabled button is an
  // in-flight merge (the draft-locked button uses the slate/lock treatment
  // instead), so there is no "can't click this" case left here that needs muting.
  //
  // This is not an accessibility regression, and dimming would not have been an
  // accessibility feature: WCAG puts NO contrast requirement on inactive
  // controls (1.4.3 and 1.4.11 both carve them out), and opacity is not a colour
  // cue, so it conveys nothing extra to a colour-blind user and nothing at all
  // to a screen reader. The busy state is instead carried by signals that reach
  // everyone: an animated spinner, the label changing to "Merging…", the
  // `disabled` state, `aria-busy`, and the live region below — the same
  // treatment GitHub's own merge button uses.
  const enabledBtn = 'hover:bg-green-600 disabled:hover:bg-green-700';
  const mergeSizeClass = size === 'md' ? 'text-xs px-1.5 py-1' : 'text-[11px] px-1.5 py-0.5';
  const group = (
    <div
      className={`inline-flex overflow-hidden rounded ${
        disabled ? 'bg-slate-700 text-slate-400' : 'bg-green-700 text-white'
      }`}
    >
      <button
        type="button"
        disabled={busy || disabled}
        // The busy state is conveyed to assistive tech by state, not by looks:
        // `disabled` already removes the control from the tab order and exposes
        // the disabled state, and `aria-busy` says WHY it is unavailable — work
        // is in progress rather than the action being blocked. Together with the
        // accessible name flipping to "Merging…" and the live region below, this
        // is what makes the in-flight state perceivable without relying on a
        // visual cue at all (see the `enabledBtn` note on why it isn't dimmed).
        aria-busy={busy || undefined}
        title={busy ? workingSentence : disabled ? undefined : 'Create a merge commit'}
        onClick={() => {
          setOpen(false);
          onMerge(MERGE_METHODS[0].method);
        }}
        className={`flex items-center gap-1 ${mergeSizeClass} transition-colors disabled:pointer-events-none ${
          disabled ? '' : enabledBtn
        }`}
      >
        {busy ? (
          <Loader className="w-3 h-3 animate-spin" />
        ) : disabled ? (
          <Lock className="w-3 h-3" />
        ) : (
          <GitMerge className="w-3 h-3" />
        )}
        {/* A spinning icon over an unchanged "Merge" label reads as a stuck
            button, not a working one — the merge takes seconds to tens of
            seconds (GitHub's round-trip plus the workspace's local base-branch
            fast-forward), which is long enough for that ambiguity to matter.
            Naming the state is the whole point: it says what it's doing. */}
        {busy ? workingLabel : 'Merge'}
      </button>
      <button
        type="button"
        disabled={busy || disabled}
        title={disabled ? undefined : 'Choose merge method'}
        aria-label="Choose merge method"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center justify-center px-1 border-l transition-colors disabled:pointer-events-none ${
          disabled ? 'border-slate-600' : `border-green-900/35 ${enabledBtn}`
        }`}
      >
        <ChevronDown className="w-3 h-3" />
      </button>
      {/* Proactively announce that the merge started. A screen reader does not
          reliably re-announce a focused button whose label changed under it, so
          without this the one signal a sighted user gets instantly — "it's
          working now" — never reaches an AT user. Cleared when the merge ends;
          on success this whole control unmounts (the PR is merged and the header
          swaps in its "Merged" pill), so there is no completion text to leave
          stranded here. */}
      <span role="status" aria-live="polite" className="sr-only">
        {busy ? workingSentence : ''}
      </span>
    </div>
  );

  // The one-click un-draft action, shown only when the button is locked as a
  // draft AND the caller wired `onMarkReady`. Kept OUTSIDE the `rootRef` group so
  // the method menu still positions against the Merge control, not the whole
  // cluster. Its own tooltip carries the "what does this do" text so the locked
  // Merge tooltip stays purely explanatory.
  const markReady = disabled && onMarkReady ? (
    <InstantTooltip label="Mark this pull request ready for review so it can be merged">
      <button
        type="button"
        disabled={markReadyBusy}
        onClick={() => { setOpen(false); onMarkReady(); }}
        className={`flex items-center gap-1 ${mergeSizeClass} rounded border border-green-600/40 text-green-300 transition-colors hover:border-green-500 hover:text-green-200 hover:bg-green-500/10 disabled:opacity-60 disabled:pointer-events-none`}
      >
        {markReadyBusy ? <Loader className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
        {markReadyBusy ? 'Marking…' : 'Mark ready'}
      </button>
    </InstantTooltip>
  ) : null;

  return (
    <div className="inline-flex items-center gap-1.5 shrink-0">
      <div ref={rootRef} className="relative">
        {disabled && disabledReason
          ? <InstantTooltip label={disabledReason}>{group}</InstantTooltip>
          : group}
        {open && menuPos && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-[70] w-44 rounded border border-slate-700 bg-slate-800 shadow-lg py-1"
          style={{ top: menuPos.top, left: menuPos.left }}
        >
          {MERGE_METHODS.map(({ method, label }) => (
            <button
              key={method}
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); onMerge(method); }}
              className="w-full text-left px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
            >
              {label}
            </button>
          ))}
        </div>,
        document.body,
      )}
      </div>
      {markReady}
    </div>
  );
};

/**
 * Always-visible explanation of a PR's draft state, shown next to the disabled
 * Merge button. The hover tooltip (`DRAFT_PR_MERGE_DISABLED_REASON`) alone isn't
 * enough — users don't discover it, so a draft PR reads as "the merge button is
 * just broken". This spells out both halves of the question: what "draft" means
 * (RunHQ opened it while the task was in progress) and how it clears (the coder
 * un-drafts it automatically when it finishes the task).
 */
export const DraftPrNotice: React.FC = () => (
  <div className="flex items-start gap-1.5 text-[11px] text-slate-400">
    <Info className="w-3 h-3 mt-0.5 shrink-0 text-slate-500" />
    <span className="min-w-0">
      This PR is a <span className="text-slate-300 font-medium">draft</span>, so it can’t be merged
      yet. RunHQ opens the pull request as a draft while its task is still in progress and un-drafts
      it automatically once the coder marks the task{' '}
      <span className="text-slate-300 font-medium">done</span>.
    </span>
  </div>
);

const HINT_POPOVER_WIDTH = 288;
const HINT_POPOVER_MAX_HEIGHT = 260;
const HINT_POPOVER_MARGIN = 8;

/** One row of the merge-readiness checklist. */
const ChecklistRow: React.FC<{ done: boolean; label: string; detail?: string }> = ({ done, label, detail }) => (
  <li className="flex items-start gap-2">
    {done ? (
      <Check className="w-3.5 h-3.5 mt-px shrink-0 text-green-400" />
    ) : (
      <Circle className="w-3.5 h-3.5 mt-px shrink-0 text-slate-600" />
    )}
    <span className="min-w-0 text-[11px]">
      <span className={done ? 'text-slate-300' : 'text-slate-400'}>{label}</span>
      {detail && <span className="text-slate-500"> · {detail}</span>}
    </span>
  </li>
);

/**
 * Actionable status shown in place of the Merge button for the one state every
 * other PR affordance is silent about: a git task with NO pull request and
 * nothing pushed to open one for (see {@link shouldShowMergeHint}). Instead of a
 * blank header — which reads as "the Merge button is broken/missing" — it shows a
 * compact "Not mergeable yet" chip that opens a self-service checklist naming
 * exactly what's blocking a merge and the next step.
 *
 * The Merge button appears automatically once a pull request exists: RunHQ opens
 * one (as a draft) the moment the task branch is pushed, and un-drafts it when the
 * task's status is set to Done. Purely presentational so it stays trivially
 * unit-testable — callers pass the derived signals.
 */
export const MergeStatusHint: React.FC<{
  /** The task's project has a GitHub repository linked (required for any PR). */
  githubLinked: boolean;
  /** Commits the branch is ahead of base by; `null` when the summary is unknown. */
  ahead: number | null;
  /** The task's status is Done or beyond (this un-drafts the PR for merge). */
  taskDone: boolean;
}> = ({ githubLinked, ahead, taskDone }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const pushed = (ahead ?? 0) > 0;

  const nextStep = !githubLinked
    ? 'Link a GitHub repository in Project Settings to enable pull requests and merging.'
    : !pushed
      ? "The coder hasn't pushed any commits yet. A pull request — and this Merge button — appear automatically once it does. If the coder is waiting on your input, answer it so it can finish and push."
      : !taskDone
        ? 'The branch is pushed and its pull request is open as a draft. It un-drafts automatically when the coder marks the task done — or set the status to Done yourself to un-draft it now.'
        : 'Waiting for the pull request to open — it appears here automatically once GitHub reports it.';

  const updatePosition = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) {
      setPos(null);
      return;
    }
    const left = Math.max(
      HINT_POPOVER_MARGIN,
      Math.min(rect.right - HINT_POPOVER_WIDTH, window.innerWidth - HINT_POPOVER_WIDTH - HINT_POPOVER_MARGIN),
    );
    const opensUp = rect.bottom + 4 + HINT_POPOVER_MAX_HEIGHT > window.innerHeight - HINT_POPOVER_MARGIN;
    const top = opensUp
      ? Math.max(HINT_POPOVER_MARGIN, rect.top - 4 - HINT_POPOVER_MAX_HEIGHT)
      : rect.bottom + 4;
    setPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Not mergeable yet — click to see what's needed"
        className="flex items-center gap-1 text-xs px-1.5 py-1 rounded border border-slate-700 text-slate-400 hover:border-slate-500 hover:text-slate-300 transition-colors"
      >
        <GitPullRequest className="w-3 h-3" />
        <span className="hidden sm:inline">Not mergeable yet</span>
        <ChevronDown className="w-3 h-3" />
      </button>
      {open && pos && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label="Why this task can't be merged yet"
          className="fixed z-[70] rounded border border-slate-700 bg-slate-800 shadow-lg p-3 overflow-y-auto"
          style={{ top: pos.top, left: pos.left, width: HINT_POPOVER_WIDTH, maxHeight: HINT_POPOVER_MAX_HEIGHT }}
        >
          <p className="text-xs font-medium text-slate-200 mb-2">Before this task can merge</p>
          <ul className="flex flex-col gap-1.5">
            <ChecklistRow done={githubLinked} label="GitHub repository linked" />
            <ChecklistRow done={pushed} label="Branch pushed" detail={pushed ? undefined : `${ahead ?? 0} commits so far`} />
            <ChecklistRow done={taskDone} label="Task marked Done" detail="un-drafts the PR automatically" />
          </ul>
          <div className="mt-2.5 flex items-start gap-1.5 border-t border-slate-700 pt-2.5">
            <Info className="w-3.5 h-3.5 mt-px shrink-0 text-slate-500" />
            <p className="text-[11px] text-slate-400">{nextStep}</p>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};

const ERR_POPOVER_WIDTH = 288;
const ERR_POPOVER_MAX_HEIGHT = 220;
const ERR_POPOVER_MARGIN = 8;

/**
 * Compact error chip that reveals the *actual* GitHub refusal reason (e.g.
 * "Pull request is not mergeable", "No new commits to open a pull request") in a
 * click-to-open popover — so a failed git action in a cramped header carries
 * real, readable context instead of a bare, hover-only tooltip showing a raw
 * octokit error string. `MergeErrorChip` / `OpenPrErrorChip` below supply the
 * action-specific copy.
 */
const GitHubErrorChip: React.FC<{
  message: string;
  label: string;
  buttonTitle: string;
  heading: string;
  hint: string;
  onDismiss?: () => void;
  /** When set, the popover shows a "View pull request on GitHub →" link. */
  prUrl?: string;
  /** When set, the popover shows a primary action button (e.g. resolve conflicts). */
  actionLabel?: string;
  onAction?: () => void;
  actionBusy?: boolean;
}> = ({ message, label, buttonTitle, heading, hint, onDismiss, prUrl, actionLabel, onAction, actionBusy }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const updatePosition = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) {
      setPos(null);
      return;
    }
    const left = Math.max(
      ERR_POPOVER_MARGIN,
      Math.min(rect.right - ERR_POPOVER_WIDTH, window.innerWidth - ERR_POPOVER_WIDTH - ERR_POPOVER_MARGIN),
    );
    const opensUp = rect.bottom + 4 + ERR_POPOVER_MAX_HEIGHT > window.innerHeight - ERR_POPOVER_MARGIN;
    const top = opensUp
      ? Math.max(ERR_POPOVER_MARGIN, rect.top - 4 - ERR_POPOVER_MAX_HEIGHT)
      : rect.bottom + 4;
    setPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={buttonTitle}
        className="flex items-center gap-1 text-xs text-red-300 hover:text-red-200 px-1.5 py-1 rounded hover:bg-red-900/20 transition-colors"
      >
        <AlertTriangle className="w-3 h-3" />
        <span className="hidden sm:inline">{label}</span>
      </button>
      {open && pos && createPortal(
        <div
          ref={popRef}
          role="dialog"
          className="fixed z-[70] rounded border border-red-500/30 bg-slate-800 shadow-lg p-3 overflow-y-auto"
          style={{ top: pos.top, left: pos.left, width: ERR_POPOVER_WIDTH, maxHeight: ERR_POPOVER_MAX_HEIGHT }}
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-400 mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-red-300 mb-1">{heading}</p>
              <p className="text-[11px] text-slate-300 break-words whitespace-pre-wrap">{message}</p>
              <p className="text-[11px] text-slate-500 mt-2">{hint}</p>
              {(actionLabel && onAction) || prUrl ? (
                <div className="mt-2.5 flex flex-col gap-1.5">
                  {actionLabel && onAction && (
                    <button
                      type="button"
                      onClick={() => { if (!actionBusy) onAction(); }}
                      disabled={actionBusy}
                      className="inline-flex items-center justify-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded bg-amber-500/90 text-slate-950 hover:bg-amber-400 disabled:opacity-60 transition-colors"
                    >
                      {actionBusy ? <Loader className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3" />}
                      {actionBusy ? 'Starting job…' : actionLabel}
                    </button>
                  )}
                  {prUrl && (
                    <a
                      href={prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-[11px] font-medium text-blue-300 hover:text-blue-200 transition-colors"
                    >
                      <ExternalLink className="w-3 h-3" />
                      View pull request on GitHub
                    </a>
                  )}
                </div>
              ) : null}
            </div>
            {onDismiss && (
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() => { setOpen(false); onDismiss(); }}
                className="shrink-0 text-slate-500 hover:text-slate-300"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};


/**
 * GitHub refused to merge a PR — shows the real reason (conflicts, checks, …) in
 * a click-to-open popover, with a link to the PR on GitHub and, when the branch
 * conflicts with its base, a one-click "Resolve conflicts" action that spins up
 * the coder to rebase and fix it.
 */
export const MergeErrorChip: React.FC<{
  message: string;
  onDismiss?: () => void;
  prUrl?: string;
  /** Provided only when the failure is a base conflict — wires the resolve action. */
  onResolveConflicts?: () => void;
  resolving?: boolean;
  /**
   * The merge failed on GitHub's side (`MERGE_UNCONFIRMED_CODE`) rather than
   * being refused: nothing in the branch needs resolving, so don't say it does.
   */
  unconfirmed?: boolean;
}> = ({ message, onDismiss, prUrl, onResolveConflicts, resolving, unconfirmed }) => (
  <GitHubErrorChip
    message={message}
    onDismiss={onDismiss}
    prUrl={prUrl}
    actionLabel={onResolveConflicts ? 'Resolve conflicts in a job' : undefined}
    onAction={onResolveConflicts}
    actionBusy={resolving}
    label="Merge failed"
    buttonTitle="Merge failed — click to see why"
    heading={unconfirmed ? 'GitHub didn’t finish the merge' : 'GitHub couldn’t merge this PR'}
    hint={onResolveConflicts
      ? 'This branch conflicts with its base. Start a job to rebase and resolve it, or open the PR on GitHub.'
      : unconfirmed
        ? 'Nothing to fix in the branch. If the PR is still open on GitHub, click Merge again.'
        : 'Resolve the issue (e.g. conflicts or required checks), then click Merge again.'}
  />
);

/**
 * The branch's work is already in its base branch — merged outside the in-app
 * button (GitHub UI, `gh`, a local `git merge`/cherry-pick), so there is nothing
 * left to merge. Shown in place of the Merge / Open-PR buttons, which would only
 * fail ("no commits between base and head") against an already-landed branch.
 */
export const AlreadyMergedChip: React.FC = () => (
  <span
    title="This branch's changes are already in the base branch (merged outside RunHQ). Nothing left to merge."
    className="flex items-center gap-1 text-xs px-1.5 py-1 rounded border border-purple-500/30 bg-purple-500/15 text-purple-300 shrink-0"
  >
    <GitMerge className="w-3 h-3" />
    <span className="hidden sm:inline">Already merged</span>
  </span>
);

/**
 * The ticket is Merged into a branch none of the project's deploy environments
 * ships, so no deploy will mark it Deployed (see `undeployedMergeBranch`).
 */
export const UndeployedBranchChip: React.FC<{ mergedInto: string; environments: string[]; branches: string[] }> = ({ mergedInto, environments, branches }) => (
  <span
    title={`Merged into ${mergedInto}. ${environments.join(', ')} ${environments.length === 1 ? 'deploys' : 'deploy'} ${branches.join(', ')}, so deploys leave this ticket Merged.`}
    className="flex items-center gap-1 text-xs px-1.5 py-1 rounded border border-amber-500/30 bg-amber-500/10 text-amber-300 shrink-0"
  >
    <CloudOff className="w-3 h-3" />
    <span className="hidden sm:inline">Not on {branches.join(', ')}</span>
  </span>
);

/**
 * Why there is no Merge button: the workspace has not answered for this branch.
 *
 * Every merge affordance is withheld until the branch's git signals are known
 * (`mergeControlsReady`), because each one is actively wrong without them — a
 * Merge button on a landed branch, a "New PR" for work that is already in base.
 * That gate is right; withholding SILENTLY is not. A control that disappears
 * without a word reads as a product that removed the feature, which is exactly
 * how it gets reported.
 *
 * Two different reasons, told apart because the answer is different:
 * `pending` is a read still in flight (wait), anything else is a read that
 * settled without producing a status — a ref this checkout can't resolve, an
 * old workspace server, a project with no repo folder — where the answer is to
 * ask again: the chip IS that control (`onRetry`), since the header's ⋯ menu
 * no longer carries a Refresh row.
 */
export const MergeStatusPendingChip: React.FC<{ pending: boolean; onRetry: () => void }> = ({ pending, onRetry }) => (
  pending ? (
    <span
      title="Checking this branch's merge status…"
      className="flex items-center gap-1 text-xs px-1.5 py-1 rounded border border-slate-700/60 text-slate-500 shrink-0"
    >
      <Loader className="w-3 h-3 animate-spin" />
      <span className="hidden sm:inline">Checking…</span>
    </span>
  ) : (
    <button
      type="button"
      onClick={onRetry}
      aria-label="Merge status unavailable — try again"
      title={'The workspace couldn’t read this branch’s merge status, so the merge actions are hidden rather than guessed at. '
        + 'The branch may not exist in this checkout (deleted after merging, or never fetched). Click to try again.'}
      className="flex items-center gap-1 text-xs px-1.5 py-1 rounded border border-slate-600 bg-slate-700/40 text-slate-300 shrink-0 transition-colors hover:border-slate-500 hover:text-slate-100"
    >
      <AlertTriangle className="w-3 h-3" />
      <span className="hidden sm:inline">Merge status unavailable</span>
      <RefreshCw className="w-3 h-3 opacity-70" aria-hidden />
    </button>
  )
);

/** GitHub refused to open a PR — most often the branch has no new commits. */
export const OpenPrErrorChip: React.FC<{ message: string; onDismiss?: () => void }> = (props) => (
  <GitHubErrorChip
    {...props}
    label="Couldn’t open PR"
    buttonTitle="Couldn’t open a pull request — click to see why"
    heading="GitHub couldn’t open this pull request"
    hint="Push new commits (or resolve the issue GitHub reported), then try again."
  />
);
