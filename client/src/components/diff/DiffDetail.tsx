import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Loader, AlertTriangle, ShieldAlert, ShieldCheck, Wrench, RefreshCw, FileDiff, LayoutPanelLeft } from 'lucide-react';
import type { RepoCommitDiff, PrAudit, RepoBlob } from '@runhq/server-protocol';
import { parsePatch, diffSummary } from './parsePatch';
import { DiffView } from './DiffView';
import { buildFileTree } from './fileTreeModel';
import { FileTree } from './FileTree';
import { anchorAuditIssues } from './auditAnchoring';
import { SEVERITY_RANK } from '../github/auditSeverity';
import type { AuditFixActivity } from '../github/auditFixActivity';
import { auditFixDisplay } from '../github/auditFixDisplay';
import { LazyReviewEditor } from '../reviewEditor/LazyReviewEditor';
import { loadViewMode, saveViewMode, type DiffViewMode } from './viewMode';

type DetailState =
  | { status: 'loading' }
  | { status: 'error' }
  /**
   * A loaded diff, tagged with the review and revision it came from.
   *
   * Both tags are load-bearing. The patch is kept on screen while a refresh is
   * in flight (so the editor is not unmounted out from under the reviewer), and
   * without them that retained patch would be rendered under whatever
   * `loadKey`/`contentRef` the props now say — PR 7's hunks beneath PR 8's
   * title, or HEAD1's hunks beside a whole-file pane reading HEAD2. Everything
   * downstream reads the revision from HERE, never from the props.
   */
  | { status: 'ready'; diff: RepoCommitDiff; loadKey: string; contentRef: string | null };

export interface DiffDetailProps {
  /** Header content (commit subject + meta, or PR title + meta). */
  title: React.ReactNode;
  /**
   * Longer context under the header and its audit report, above the files
   * summary — a pull request's description. Kept out of `title` so the audit
   * report (opened from the title's action row) lands right under that row
   * rather than below a long description.
   */
  details?: React.ReactNode;
  /**
   * Stable identity of the diff being shown — `pr:312`, `commit:<sha>`. The fetch
   * is keyed on THIS, never on `load`'s function identity: callers pass `load` as
   * an inline closure, so its identity changes on every parent render. Keying the
   * effect on the closure meant any unrelated re-render of the Git tab (a job
   * ticking over in the live jobs map, an audit push, the PR list refreshing) tore
   * the open diff back down to a spinner and re-fetched it.
   */
  loadKey: string;
  /** Loads the diff for {@link loadKey}. Resolves null when the server has nothing to show. */
  load: () => Promise<RepoCommitDiff | null>;
  /**
   * Return to the list. Omit to hide the "Back" control entirely — the Pull
   * Requests surface keeps its list sidebar visible at all times, so a Back
   * button there is dead weight; the commit surface still passes it.
   */
  onBack?: () => void;
  /** Latest AI audit for this PR; renders a summary panel + on-diff annotations. */
  audit?: PrAudit | null;
  /**
   * Whether the coder handed a 'fixing' audit's findings is actually running
   * them — see {@link AuditFixActivity}. A PROP rather than a store read because
   * this component is a lazy chunk deliberately kept clear of `@runhq/ui`;
   * importing the job store here would drag that whole barrel into the split.
   * Defaults to the reading that claims nothing.
   *
   * Reporting only. It deliberately does NOT gate an action: a manual re-audit
   * over a still-'fixing' row overwrites that row's `jobId`, and the server's
   * only record that the round still owes a re-audit is in-memory
   * (`pendingReauditJobs`). Across a restart, with auto-audit off, the resumed
   * job's later push would then never be reviewed while the badge kept showing
   * the verdict for the PRE-FIX commit — a false review signal on a PR someone
   * may merge. Offering that transition needs explicit supersede semantics on
   * the server first.
   */
  fixActivity?: AuditFixActivity;
  /**
   * Whether the audit report panel is expanded. Controlled by the caller so the
   * audit badge in the action row is the single toggle — pressing it reveals or
   * hides the full report here. The on-diff annotations are unaffected either
   * way. Defaults to collapsed.
   */
  auditOpen?: boolean;
  /**
   * Reopen the PR's job and dispatch its coder to fix the audit findings.
   * Omit to hide the "Fix issues" action (e.g. the commit-diff surface, which
   * has no audit).
   */
  onFix?: () => void;
  /** A fix dispatch is in flight — disables the button and shows a spinner. */
  fixing?: boolean;
  /**
   * Re-run the AI audit on the current PR head. Surfaced as a "Re-audit" button
   * on a completed audit so the verdict can be refreshed on demand (e.g. after
   * pushing fixes). Omit to hide it.
   */
  onReaudit?: () => void;
  /** A re-audit request is in flight — disables the button and shows a spinner. */
  reauditing?: boolean;
  /**
   * The revision this change produced — a commit sha, or a pull request's head.
   * Lets the review editor offer "Whole file", reading the file AT that
   * revision instead of only the hunks. Omit to hide that option.
   *
   * NOT `RepoCommitDiff.sha`: for a pull request the cloud API puts the PR
   * NUMBER there, which names no revision.
   */
  contentRef?: string | null;
  /** Reads a file at a revision. Required for "Whole file". */
  fetchBlob?: (ref: string, path: string) => Promise<RepoBlob | null>;
}

/**
 * DiffDetail — the master-detail pane shared by the Commits and Pull Requests
 * tabs. It owns load/error/retry state, the files-changed summary, and the
 * GitHub-style changed-files explorer beside the unified <DiffView>. Only
 * `title` and `load` differ between a commit and a PR, so both tabs reuse this
 * one component (and the parser/view underneath it) for a consistent
 * GitHub-style review surface.
 */
export const DiffDetail: React.FC<DiffDetailProps> = ({ title, details, loadKey, load, onBack, audit, fixActivity = 'dispatched', auditOpen = false, onFix, fixing, onReaudit, reauditing, contentRef, fetchBlob }) => {
  const [state, setState] = useState<DetailState>({ status: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  // Which review surface is showing. Persisted across diffs and sessions; see
  // ./viewMode for why the default keeps the lazy editor chunk unfetched.
  const [mode, setMode] = useState<DiffViewMode>(loadViewMode);
  // The explorer entry highlighted after a click (scroll target).
  const [activeFile, setActiveFile] = useState<number | null>(null);
  // Diff-index → rendered file block, for explorer scroll-to-file.
  const blockEls = useRef(new Map<number, HTMLDivElement>());

  // Latest `load`, held in a ref so the fetch below can call it without taking it
  // as a dependency. Declared before the fetch effect so React runs it first and
  // the fetch always sees the closure from the render it fires on.
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; });

  useEffect(() => {
    let cancelled = false;
    const forKey = loadKey;
    const forRef = contentRef ?? null;
    // Keep the current diff on screen ONLY while refreshing the SAME review —
    // the head moved, so the editor must not be unmounted and the reviewer's
    // tabs, active file and view mode thrown away. Any other change (a
    // different pull request) shows the loading state, because retaining there
    // would render one review's hunks under another's identity.
    setState((prev) => (prev.status === 'ready' && prev.loadKey === forKey ? prev : { status: 'loading' }));
    setActiveFile(null);
    blockEls.current.clear();
    loadRef.current()
      .then((diff) => {
        if (!cancelled) {
          setState({
            status: 'ready',
            diff: diff ?? { sha: '', files: [], patch: '' },
            loadKey: forKey,
            contentRef: forRef,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });
    return () => { cancelled = true; };
    // `contentRef` is a dependency because it is the revision the diff DESCRIBES:
    // when a pull request's head moves, `loadKey` (`pr:312`) deliberately stays
    // put — it is the PR's identity — so without this the patch would never be
    // refetched. The reviewer would keep reading the superseded diff, and the
    // whole-file view (which follows contentRef) would show new content beside
    // old hunks.
  }, [loadKey, reloadKey, contentRef]);

  const retry = useCallback(() => setReloadKey((k) => k + 1), []);

  /**
   * The loaded diff, but ONLY while it still belongs to the review on screen.
   *
   * Derived during render rather than cleared in the effect: the effect runs
   * after paint, so for one frame the new review's title sat above the previous
   * review's files. Deriving means a diff and the header above it can never
   * disagree, even transiently.
   */
  const shown = state.status === 'ready' && state.loadKey === loadKey ? state : null;

  const files = useMemo(() => (shown ? parsePatch(shown.diff.patch) : []), [shown]);
  const tree = useMemo(() => buildFileTree(files), [files]);
  const summary = shown ? diffSummary(files) : null;

  const anchored = useMemo(
    () =>
      audit && (audit.status === 'completed' || audit.status === 'fixing')
        ? anchorAuditIssues(files, audit.issues).sort(
            (a, b) => SEVERITY_RANK[a.issue.severity] - SEVERITY_RANK[b.issue.severity],
          )
        : [],
    [audit, files],
  );

  // A 'fixing' audit records only that the findings were HANDED to a coder, so
  // the panel reports what is actually running that round rather than asserting
  // the dispatch is still alive — same reading, same words as the badge.
  const fix = auditFixDisplay(audit?.issues.length ?? 0, fixActivity);

  const registerBlock = useCallback((index: number, el: HTMLDivElement | null) => {
    if (el) blockEls.current.set(index, el);
    else blockEls.current.delete(index);
  }, []);
  const scrollToFile = useCallback((index: number) => {
    setActiveFile(index);
    blockEls.current.get(index)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, []);

  const changeMode = useCallback((next: DiffViewMode) => {
    setMode(next);
    saveViewMode(next);
  }, []);

  // The editor owns its own explorer, tabs and scrolling, so in editor mode the
  // header stops scrolling with the body and the diff's own file column is
  // hidden — otherwise there would be two file lists side by side.
  const editorMode = mode === 'editor';

  const modeToggle = (
    <div className="shrink-0 flex items-center rounded-lg border border-slate-700 overflow-hidden">
      <button
        type="button"
        onClick={() => changeMode('diff')}
        aria-pressed={!editorMode}
        aria-label="Unified diff"
        title="Unified diff"
        className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs ${
          !editorMode ? 'bg-blue-900/50 font-medium text-slate-100' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
        }`}
      >
        <FileDiff className="w-3.5 h-3.5" aria-hidden="true" /> Diff
      </button>
      <button
        type="button"
        onClick={() => changeMode('editor')}
        aria-pressed={editorMode}
        aria-label="Review editor"
        title="Review editor — one file at a time, side by side, with sign-off"
        className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs border-l border-slate-700 ${
          editorMode ? 'bg-blue-900/50 font-medium text-slate-100' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
        }`}
      >
        <LayoutPanelLeft className="w-3.5 h-3.5" aria-hidden="true" /> Editor
      </button>
    </div>
  );

  return (
    <div className="h-full flex flex-col bg-slate-900">
      <div className="flex-1 min-h-0 flex">
        {/* Changed-files explorer (GitHub parity) — an independent left column so
            it stays put while the header and diff scroll past it on the right. */}
        {!editorMode && shown && files.length > 0 && (
          <aside className="w-64 shrink-0 border-r border-slate-700/70 overflow-y-auto">
            <div className="sticky top-0 z-10 bg-slate-900 px-4 pt-4 pb-1.5 text-xs font-semibold text-slate-400">
              Files changed
            </div>
            <FileTree nodes={tree} activeIndex={activeFile} onSelect={scrollToFile} />
          </aside>
        )}

        {/* Right column. In diff mode the header and the body share one scroll
            container, so the title, actions and audit report scroll out of view
            as the user reads down the diff. In editor mode the workspace owns
            the viewport, so the column stops scrolling and the header is a
            fixed band above it. */}
        <div
          className={
            editorMode ? 'flex-1 min-w-0 min-h-0 flex flex-col' : 'flex-1 min-w-0 overflow-y-auto'
          }
        >
          {/* Header */}
          <div className={`border-b border-slate-700/70 px-5 py-4 ${editorMode ? 'shrink-0' : ''}`}>
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="-ml-2 mb-2 inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> Back
              </button>
            )}
            <div className="text-sm text-slate-100">{title}</div>
            {auditOpen && audit && (audit.status === 'completed' || audit.status === 'fixing') && (
              <div className="mt-3 rounded-xl border border-slate-700/70 bg-slate-800/50 px-4 py-3">
                <div className="flex items-center gap-1.5">
                  {audit.status === 'fixing' ? (
                    <fix.Icon aria-hidden="true" className={`w-3.5 h-3.5 ${fix.iconClass} ${fix.spin ? 'animate-spin' : ''}`} />
                  ) : audit.verdict === 'fail' ? (
                    <ShieldAlert aria-hidden="true" className="w-4 h-4 text-amber-300" />
                  ) : (
                    <ShieldCheck aria-hidden="true" className="w-4 h-4 text-emerald-300" />
                  )}
                  <span className="text-sm font-semibold text-slate-100">
                    {audit.status === 'fixing'
                      ? fix.headline
                      : audit.verdict === 'fail'
                        ? `Audit found ${audit.issues.length} issue${audit.issues.length === 1 ? '' : 's'}`
                        : 'Audit passed'}
                  </span>
                </div>
                {audit.summary && (
                  <p className="mt-1.5 text-xs text-slate-300 whitespace-pre-wrap">{audit.summary}</p>
                )}
                {anchored.length > 0 && (
                  <ul className="mt-2 space-y-1.5">
                    {anchored.map((a, i) => (
                      <li key={i}>
                        <button
                          type="button"
                          disabled={a.fileIndex === null}
                          onClick={() => a.fileIndex !== null && scrollToFile(a.fileIndex)}
                          className="w-full text-left flex items-center gap-2 text-xs text-slate-200 hover:text-slate-50 disabled:hover:text-slate-200 disabled:cursor-default"
                        >
                          <span className={`shrink-0 rounded-md px-1.5 py-[3px] text-[11px] font-semibold leading-none ${a.issue.severity === 'critical' ? 'bg-rose-900/50 text-rose-300' : a.issue.severity === 'major' ? 'bg-amber-900/50 text-amber-300' : 'bg-slate-700/70 text-slate-300'}`}>
                            {a.issue.severity}
                          </span>
                          <span className="truncate">{a.issue.title}</span>
                          {a.issue.file && <span className="font-mono text-slate-500 truncate">{a.issue.file}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {audit.status === 'fixing' && (
                  <p className="mt-1.5 text-xs text-amber-300">{fix.detail}</p>
                )}
                {audit.status === 'completed'
                  && (onReaudit || (audit.verdict === 'fail' && audit.issues.length > 0 && onFix)) && (
                  <div className="mt-3 pt-3 border-t border-slate-700/60 flex items-center gap-2 flex-wrap">
                    {audit.verdict === 'fail' && audit.issues.length > 0 && onFix && (
                      <button
                        type="button"
                        onClick={onFix}
                        disabled={fixing}
                        title="Reopen the job and have the agent fix these findings"
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-blue-200 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {fixing ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
                        {fixing ? 'Reopening job…' : 'Fix issues'}
                      </button>
                    )}
                    {onReaudit && (
                      <button
                        type="button"
                        onClick={onReaudit}
                        disabled={reauditing}
                        title="Re-run the AI audit on the current pull-request head"
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800/60 px-3.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700/60 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {reauditing ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                        {reauditing ? 'Re-auditing…' : 'Re-audit'}
                      </button>
                    )}
                    {audit.verdict === 'fail' && audit.issues.length > 0 && onFix && (
                      <span className="text-xs text-slate-400 hidden sm:inline">
                        Reopens the job with these findings
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
            {details}
            <div className="mt-3 flex items-center gap-2 text-xs text-slate-400 tabular-nums">
              {summary && (
                <>
                  <span>
                    {summary.files} {summary.files === 1 ? 'file' : 'files'} changed
                  </span>
                  <span className="font-mono text-emerald-300">+{summary.added}</span>
                  <span className="font-mono text-rose-300">−{summary.deleted}</span>
                </>
              )}
              <span className="ml-auto">{modeToggle}</span>
            </div>
          </div>

          {/* Body — shares the column's scroll with the header above. `shown`
              (not `state`) decides: a diff belonging to a review we have
              navigated away from must read as loading, not as content. */}
          {state.status === 'error' ? (
            <div className="flex items-center justify-center px-6 py-16">
              <div className="flex flex-col items-center gap-3 text-center max-w-sm">
                <AlertTriangle className="w-6 h-6 text-amber-300" aria-hidden="true" />
                <p className="text-[15px] font-semibold text-slate-100">Couldn’t load the changes</p>
                <button
                  type="button"
                  onClick={retry}
                  className="mt-1 inline-flex h-8 items-center rounded-lg bg-blue-300 px-3.5 text-xs font-semibold text-slate-950 hover:bg-blue-200"
                >
                  Retry
                </button>
              </div>
            </div>
          ) : !shown ? (
            <div className="flex items-center justify-center py-16">
              <div className="flex items-center gap-2 text-sm text-slate-400">
                <Loader className="w-4 h-4 animate-spin" /> Loading changes…
              </div>
            </div>
          ) : editorMode ? (
            // Keyed on the diff's identity so switching PRs starts the workspace
            // clean (tabs, sign-off, cursor) instead of carrying stale
            // file indices across two unrelated reviews.
            <LazyReviewEditor
              // Keyed, and fed, by the SHOWN diff's own tags rather than the
              // props: during a refresh those differ, and the editor must never
              // be handed one review's files under another's key.
              key={shown.loadKey}
              files={files}
              anchored={anchored}
              reviewKey={shown.loadKey}
              contentRef={shown.contentRef}
              fetchBlob={fetchBlob}
            />
          ) : (
            <DiffView files={files} anchored={anchored} registerBlock={registerBlock} />
          )}
        </div>
      </div>
    </div>
  );
};

export default DiffDetail;
