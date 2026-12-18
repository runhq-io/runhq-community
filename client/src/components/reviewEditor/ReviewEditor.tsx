/**
 * ReviewEditor — a VS Code-shaped, read-only review workspace over a parsed
 * diff. This module is the lazy chunk root: nothing outside `LazyReviewEditor`
 * imports it, so its weight (and the CodeMirror language grammars it pulls in
 * for syntax highlighting) never lands in the initial client bundle.
 *
 * Why this exists next to the GitHub-style `DiffView`: for code that moves
 * money, review is an audit artifact rather than a skim. That needs one file at
 * a time instead of one long column, old ⇄ new side by side, intra-line marks
 * on what actually changed, and per-file sign-off that survives leaving the
 * page — and is thrown away the moment the branch is pushed to again.
 *
 * It renders a model it is GIVEN (`DiffFile[]` + anchored findings). It fetches
 * nothing and parses no patch, so it and the diff view can never disagree about
 * what the change is.
 */
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AlertTriangle, Check, Columns, Rows, ChevronUp, ChevronDown, FileCode2, Loader, ScrollText } from 'lucide-react';
import type { RepoBlob } from '@runhq/server-protocol';
import type { DiffFile } from '../diff/parsePatch';
import { diffSummary } from '../diff/parsePatch';
import { buildFileTree, treePath } from '../diff/fileTreeModel';
import type { AnchoredIssue } from '../diff/auditAnchoring';
import { DiffBody, type DiffBodyHandle, type DiffLayout } from './DiffBody';
import { FileView } from './FileView';
import { ReviewExplorer } from './ReviewExplorer';
import { ReviewTabs } from './ReviewTabs';
import { ProblemsPanel } from './ProblemsPanel';
import { QuickOpen } from './QuickOpen';
import { tabsReducer, emptyTabs } from './tabsModel';
import { loadReviewed, setReviewed as persistReviewed, subscribeReviewed, fileRevisions } from './reviewedFiles';
import { languageLabel } from './languageLabel';

const LAYOUT_STORAGE_KEY = 'runhq:review-editor:layout';

function storedLayout(): DiffLayout {
  try {
    return localStorage.getItem(LAYOUT_STORAGE_KEY) === 'unified' ? 'unified' : 'split';
  } catch {
    return 'split';
  }
}

/** Header path: `old → new` for renames, else the file's live path. */
function headerPath(f: DiffFile): string {
  if (f.status === 'renamed' && f.oldPath !== f.newPath) return `${f.oldPath} → ${f.newPath}`;
  return treePath(f);
}

export interface ReviewEditorProps {
  files: DiffFile[];
  /** Audit findings already anchored to `files` (see auditAnchoring). */
  anchored: AnchoredIssue[];
  /** Stable identity of the review — `pr:312`, `commit:<sha>`. */
  reviewKey: string;
  /**
   * The revision whose file contents this change produced — a commit sha, or a
   * pull request's head. Enables the "Whole file" view, which reads the file AT
   * that revision so a reviewer can see the code around a hunk rather than the
   * three lines of context a patch carries. Omit to hide the option.
   */
  contentRef?: string | null;
  /** Reads a file at a revision. Required for "Whole file". */
  fetchBlob?: (ref: string, path: string) => Promise<RepoBlob | null>;
}

/**
 * Why some sign-off didn't persist. Both causes can apply at once, and naming
 * only one of them sends the reviewer looking in the wrong place.
 */
function unsavedReason(unsaved: Set<string>, revisions: Map<string, string>): string {
  const reasons: string[] = [];
  if ([...unsaved].some((p) => !revisions.has(p))) {
    reasons.push(
      'some files have no content fingerprint (a binary with no blob ids), so their sign-off cannot be tied to a revision',
    );
  }
  if ([...unsaved].some((p) => revisions.has(p))) {
    reasons.push('browser storage refused the write');
  }
  return `Sign-off lasts for this session only: ${reasons.join('; and ')}.`;
}

/** The new-side line numbers a change added or rewrote, for gutter marks. */
function changedLinesOf(file: DiffFile): Set<number> {
  const lines = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add' && line.newNo != null) lines.add(line.newNo);
    }
  }
  return lines;
}

type WholeFileState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; blob: RepoBlob };

/**
 * The whole-file pane and its states. Kept out of the main component so the
 * failure path — which is the interesting one, since the revision a pull
 * request was built from may not exist in this workspace's checkout — reads as
 * one thing.
 */
const WholeFilePane: React.FC<{
  state: WholeFileState | undefined;
  path: string;
  changedLines: Set<number>;
  onRetry: () => void;
  onShowChanges: () => void;
}> = ({ state, path, changedLines, onRetry, onShowChanges }) => {
  if (!state || state.status === 'loading') {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading file…
        </div>
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="flex-1 flex items-center justify-center px-6">
        <div className="flex flex-col items-center gap-3 text-center max-w-md">
          <AlertTriangle className="w-7 h-7 text-amber-400" aria-hidden="true" />
          <p className="text-sm text-slate-300">Couldn’t read this file at that revision</p>
          <p className="text-[11px] text-slate-500 break-words">{state.message}</p>
          <p className="text-[11px] text-slate-500">
            The workspace checkout may not have this revision. The Code tab reads any branch —
            after a merge, the final code is on the base branch.
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onRetry}
              className="px-3 py-1.5 rounded text-sm bg-blue-300 hover:bg-blue-200 text-slate-950"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={onShowChanges}
              className="px-3 py-1.5 rounded text-sm border border-slate-600 text-slate-200 hover:bg-slate-700/50"
            >
              Show changes
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (state.blob.isBinary) {
    return (
      <div className="flex-1 flex items-center justify-center text-[12px] text-slate-500">
        Binary file — not shown.
      </div>
    );
  }
  if (state.blob.tooLarge) {
    return (
      <div className="flex-1 flex items-center justify-center text-[12px] text-slate-500">
        File is too large to display.
      </div>
    );
  }
  return <FileView content={state.blob.content} path={path} changedLines={changedLines} />;
};

export const ReviewEditor: React.FC<ReviewEditorProps> = ({ files, anchored, reviewKey, contentRef, fetchBlob }) => {
  const [tabs, dispatch] = useReducer(tabsReducer, emptyTabs);
  const [layout, setLayout] = useState<DiffLayout>(storedLayout);
  const [quickOpen, setQuickOpen] = useState(false);
  // "Whole file" is a per-file view mode rather than a layout: it survives
  // switching tabs, so a reviewer who wants full context keeps it.
  const [wholeFile, setWholeFile] = useState(false);
  // Keyed by `${contentRef}:${path}`, NOT by path: the revision can move while
  // a read is in flight (a force-push arrives), and a late response for the old
  // revision must not land under the new one's name.
  const [blobs, setBlobs] = useState<Map<string, WholeFileState>>(new Map());
  // Bumped by Retry. The read below is de-duplicated through a ref, so nothing
  // it clears is a render input — without a state change here the effect would
  // not re-run and Retry would leave the pane on a spinner with no request in
  // flight.
  const [readAttempt, setReadAttempt] = useState(0);
  const [activeIssue, setActiveIssue] = useState<number | null>(null);
  // Sign-off is bound to each file's CONTENT, not to the diff's `sha` — see
  // reviewedFiles for why that sha cannot be trusted on a pull request.
  const revisions = useMemo(() => fileRevisions(files), [files]);
  const [reviewed, setReviewed] = useState<Set<string>>(() => loadReviewed(reviewKey, revisions));
  // A mirror of what storage actually holds. "Not saved" is then DERIVED as the
  // difference between it and what the reviewer sees, rather than tracked as a
  // log of failed writes — which is what this used to be, and which kept
  // growing wrong answers: a failed removal reported as settled, a stale count
  // after another tab's write, a flag that only remembered the last toggle.
  // A divergence is a fact about two sets; computing it cannot drift.
  const [persistedReviewed, setPersistedReviewed] = useState<Set<string>>(
    () => loadReviewed(reviewKey, revisions),
  );
  const hunkCursor = useRef(0);
  const bodyRef = useRef<DiffBodyHandle>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const tree = useMemo(() => buildFileTree(files), [files]);
  const summary = useMemo(() => diffSummary(files), [files]);
  // Tabs are keyed by path (see tabsModel); the explorer and the findings speak
  // in diff indices, so this is the one place the two are reconciled.
  const pathOf = useCallback((index: number) => (files[index] ? treePath(files[index]) : ''), [files]);
  const indexByPath = useMemo(() => {
    const m = new Map<string, number>();
    files.forEach((f, i) => m.set(treePath(f), i));
    return m;
  }, [files]);

  // Drop tabs for files that are gone after a reload of the same review.
  useEffect(() => {
    dispatch({ type: 'retain', validIds: new Set(files.map((f) => treePath(f))) });
  }, [files]);

  // Re-read sign-off whenever the review or its content changes. A file that
  // was rewritten since it was signed off comes back unreviewed; the files the
  // push didn't touch keep their checkmarks.
  useEffect(() => {
    const stored = loadReviewed(reviewKey, revisions);
    setReviewed(stored);
    setPersistedReviewed(stored);
  }, [reviewKey, revisions]);

  const activeIndex = tabs.activeId != null ? indexByPath.get(tabs.activeId) ?? null : null;
  const activeFile = activeIndex != null ? files[activeIndex] : undefined;
  const activePath = activeFile ? treePath(activeFile) : null;

  useEffect(() => {
    hunkCursor.current = 0;
  }, [tabs.activeId]);

  // A deleted file does not exist AT the revision the change produced, so
  // "whole file" there could only ever fail. Offering it would be an affordance
  // that is guaranteed to disappoint.
  const wholeFileAvailable = !!contentRef && !!fetchBlob && activeFile?.status !== 'deleted';

  // Read the active file at the change's revision when the whole-file view is
  // on. A failure is shown in place with a retry rather than silently falling
  // back to the diff, which would answer a different question than the one
  // asked.
  //
  // De-duplication goes through a ref, NOT through `blobs`: making the cache a
  // dependency meant writing the loading state re-ran this effect, whose
  // cleanup then cancelled the very request it had just started, so the pane
  // sat on "Loading file…" forever.
  //
  // The flip side is that clearing that ref is invisible to React, so Retry
  // also bumps `readAttempt` — a real dependency — to bring the effect back.
  const requestedBlobs = useRef(new Set<string>());
  useEffect(() => {
    if (!wholeFile || !activePath || !contentRef || !fetchBlob) return;
    const key = `${contentRef}:${activePath}`;
    if (requestedBlobs.current.has(key)) return;
    requestedBlobs.current.add(key);
    const path = activePath;
    setBlobs((m) => new Map(m).set(key, { status: 'loading' }));
    fetchBlob(contentRef, path)
      .then((blob) => {
        setBlobs((m) =>
          new Map(m).set(
            key,
            blob
              ? { status: 'ready', blob }
              : { status: 'error', message: 'This file could not be read at this revision.' },
          ),
        );
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'This file could not be read.';
        setBlobs((m) => new Map(m).set(key, { status: 'error', message }));
      });
  }, [wholeFile, activePath, contentRef, fetchBlob, readAttempt]);

  // Converge with sign-off made in another tab on the same review, so this one
  // never keeps working from — and writing back — a stale set. Session-only
  // ticks (files with no fingerprint, which are deliberately never persisted)
  // are UNIONED back in: they exist nowhere but here, and replacing the set
  // wholesale would silently uncheck them when any other tab wrote.
  useEffect(
    () =>
      subscribeReviewed(reviewKey, () => {
        const stored = loadReviewed(reviewKey, revisions);
        setPersistedReviewed(stored);
        setReviewed((prev) => {
          const next = new Set(stored);
          for (const path of prev) if (!revisions.has(path)) next.add(path);
          return next;
        });
      }),
    [reviewKey, revisions],
  );

  // Take focus on mount so the shortcuts below work without a click first.
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const openPreview = useCallback((index: number) => {
    const path = pathOf(index);
    if (path) dispatch({ type: 'preview', id: path });
    setQuickOpen(false);
  }, [pathOf]);
  const openPinned = useCallback((index: number) => {
    const path = pathOf(index);
    if (path) dispatch({ type: 'pin', id: path });
    setQuickOpen(false);
  }, [pathOf]);

  const toggleReviewed = useCallback(
    (index: number) => {
      const path = pathOf(index);
      if (!path) return;
      // Computed outside the state updater: writing to storage is a side effect
      // and React may invoke an updater more than once.
      const nowReviewed = !reviewed.has(path);
      const next = new Set(reviewed);
      if (nowReviewed) next.add(path);
      else next.delete(path);
      setReviewed(next);
      // A per-path delta, merged into storage at write time — see reviewedFiles
      // for why writing the whole set let two open tabs clobber each other.
      persistReviewed(reviewKey, path, revisions.get(path) ?? null, nowReviewed);
      // Re-read rather than assume: the write's own return value can't describe
      // a partial outcome, and storage may have moved under us.
      setPersistedReviewed(loadReviewed(reviewKey, revisions));
      // Signing a file off is deliberate engagement with it — keep it open.
      dispatch({ type: 'pin', id: path });
    },
    [pathOf, reviewed, reviewKey, revisions],
  );

  /** The next file below `from` that hasn't been signed off, wrapping around. */
  const nextUnreviewed = useCallback(
    (from: number | null): number | null => {
      if (files.length === 0) return null;
      const start = from == null ? 0 : from + 1;
      for (let step = 0; step < files.length; step++) {
        const i = (start + step) % files.length;
        if (!reviewed.has(treePath(files[i]))) return i;
      }
      return null;
    },
    [files, reviewed],
  );

  /** Findings that landed on a file present in this diff — the F8 worklist. */
  const navigableIssues = useMemo(
    () => anchored.map((a, i) => ({ a, i })).filter(({ a }) => a.fileIndex !== null),
    [anchored],
  );

  const gotoIssue = useCallback(
    (issueIndex: number) => {
      const target = anchored[issueIndex];
      if (!target || target.fileIndex === null) return;
      setActiveIssue(issueIndex);
      const path = pathOf(target.fileIndex);
      if (path) dispatch({ type: 'pin', id: path });
      setQuickOpen(false);
      // The rows for a just-opened file exist only after commit.
      if (target.line != null) {
        const line = target.line;
        requestAnimationFrame(() => bodyRef.current?.scrollToLine(line));
      }
    },
    [anchored, pathOf],
  );

  const stepIssue = useCallback(
    (delta: number) => {
      if (navigableIssues.length === 0) return;
      const at = navigableIssues.findIndex(({ i }) => i === activeIssue);
      const nextPos = at === -1 ? (delta > 0 ? 0 : navigableIssues.length - 1) : at + delta;
      const wrapped = ((nextPos % navigableIssues.length) + navigableIssues.length) % navigableIssues.length;
      gotoIssue(navigableIssues[wrapped].i);
    },
    [navigableIssues, activeIssue, gotoIssue],
  );

  const stepHunk = useCallback(
    (delta: number) => {
      const count = activeFile?.hunks.length ?? 0;
      if (count === 0) return;
      const next = ((hunkCursor.current + delta) % count + count) % count;
      hunkCursor.current = next;
      bodyRef.current?.scrollToHunk(next);
    },
    [activeFile],
  );

  const changeLayout = useCallback((next: DiffLayout) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      /* preference is nice-to-have; the session still honours the choice */
    }
  }, []);

  // Shortcuts are scoped to this workspace rather than the window, so the rest
  // of the app (and the browser's own Cmd+P) keeps its bindings when focus is
  // elsewhere.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      setQuickOpen(true);
    } else if (mod && e.key === 'Enter') {
      e.preventDefault();
      if (activeIndex != null) {
        const wasReviewed = !!activePath && reviewed.has(activePath);
        toggleReviewed(activeIndex);
        // Advance only when this signed the file OFF. Un-marking is a
        // correction — jumping away from the file you just reopened would be
        // the opposite of what was asked for.
        if (!wasReviewed) {
          const next = nextUnreviewed(activeIndex);
          const nextPath = next != null ? pathOf(next) : '';
          if (next != null && next !== activeIndex && nextPath) {
            dispatch({ type: 'preview', id: nextPath });
          }
        }
      }
    } else if (e.key === 'F8') {
      e.preventDefault();
      stepIssue(e.shiftKey ? -1 : 1);
    } else if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      stepHunk(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Escape' && quickOpen) {
      e.preventDefault();
      setQuickOpen(false);
    }
  };

  const issuesForActive = useMemo(() => {
    const byLine = new Map<number, AnchoredIssue['issue'][]>();
    const fileLevel: AnchoredIssue['issue'][] = [];
    if (activeIndex == null) return { byLine, fileLevel };
    for (const a of anchored) {
      if (a.fileIndex !== activeIndex) continue;
      if (a.placement === 'inline' && a.line != null) {
        byLine.set(a.line, [...(byLine.get(a.line) ?? []), a.issue]);
      } else if (a.placement === 'banner') {
        fileLevel.push(a.issue);
      }
    }
    return { byLine, fileLevel };
  }, [anchored, activeIndex]);

  const quickOpenEntries = useMemo(
    () =>
      files.map((f) => {
        const path = treePath(f);
        return { id: path, path, dimmed: reviewed.has(path) };
      }),
    [files, reviewed],
  );

  /**
   * Files where what the reviewer SEES and what storage HOLDS disagree — a tick
   * that didn't reach storage, or an un-tick that didn't remove one. Either way
   * the checkbox on screen will not survive a reload, which is the only thing
   * the reviewer needs told.
   */
  const unsaved = useMemo(() => {
    const out = new Set<string>();
    // Restricted to files actually in the diff on screen. The sign-off sets are
    // refreshed in a passive effect, so for one frame after a refresh they can
    // still name a file the new diff dropped — and reporting "1 not saved" for
    // a file that is not there is nonsense. Filtering by the CURRENT files makes
    // that impossible instead of momentary.
    for (const path of reviewed) {
      if (indexByPath.has(path) && !persistedReviewed.has(path)) out.add(path);
    }
    for (const path of persistedReviewed) {
      if (indexByPath.has(path) && !reviewed.has(path)) out.add(path);
    }
    return out;
  }, [reviewed, persistedReviewed, indexByPath]);

  const reviewedCount = useMemo(
    () => files.filter((f) => reviewed.has(treePath(f))).length,
    [files, reviewed],
  );

  if (files.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-[13px] text-slate-500">
        No file changes.
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="review-editor"
      className="relative flex-1 min-h-0 flex flex-col bg-slate-950 outline-none"
    >
      <div className="flex-1 min-h-0 flex">
        <aside className="w-64 shrink-0 border-r border-slate-800 bg-slate-900 flex flex-col min-h-0">
          <div className="px-3 pt-2 pb-1 shrink-0">
            <div className="text-[11px] uppercase tracking-wide text-slate-500">Changed files</div>
            <div className="mt-1 h-1 rounded-full bg-slate-800 overflow-hidden" aria-hidden="true">
              <div
                className="h-full bg-emerald-500/80 transition-all"
                style={{ width: `${files.length ? (reviewedCount / files.length) * 100 : 0}%` }}
              />
            </div>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto">
            <ReviewExplorer
              nodes={tree}
              activeIndex={activeIndex}
              reviewed={reviewed}
              onOpen={openPreview}
              onPin={openPinned}
              onToggleReviewed={toggleReviewed}
            />
          </div>
          {/* Only when there is an audit to work through. The commit-diff
              surface never has one, and an empty "Problems 0" panel would just
              take sidebar space away from the file tree. */}
          {anchored.length > 0 && (
            <div className="max-h-[40%] shrink-0 flex flex-col min-h-0">
              <ProblemsPanel issues={anchored} activeIssue={activeIssue} onSelect={gotoIssue} />
            </div>
          )}
        </aside>

        <div className="flex-1 min-w-0 flex flex-col">
          <ReviewTabs
            tabs={tabs.tabs}
            activeId={tabs.activeId}
            reviewed={reviewed}
            onActivate={(id) => dispatch({ type: 'activate', id })}
            onPin={(id) => dispatch({ type: 'pin', id })}
            onClose={(id) => dispatch({ type: 'close', id })}
          />

          {activeFile ? (
            <>
              <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-slate-800 bg-slate-900">
                <span className="font-mono text-[11px] text-slate-400 truncate flex-1 min-w-0">
                  {headerPath(activeFile)}
                </span>
                <span className="shrink-0 text-[11px] font-mono text-emerald-400">+{activeFile.added}</span>
                <span className="shrink-0 text-[11px] font-mono text-rose-400">−{activeFile.deleted}</span>

                {wholeFileAvailable && (
                  <div className="shrink-0 flex items-center rounded border border-slate-700 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setWholeFile(false)}
                      aria-pressed={!wholeFile}
                      title="Just the changes"
                      className={`px-2 py-1 text-[11px] ${!wholeFile ? 'bg-slate-700 text-white' : 'text-slate-400 hover:bg-slate-800'}`}
                    >
                      Changes
                    </button>
                    <button
                      type="button"
                      onClick={() => setWholeFile(true)}
                      aria-pressed={wholeFile}
                      title="The entire file at this revision, with the changed lines marked"
                      className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] border-l border-slate-700 ${wholeFile ? 'bg-slate-700 text-white' : 'text-slate-400 hover:bg-slate-800'}`}
                    >
                      <ScrollText className="w-3.5 h-3.5" aria-hidden="true" /> Whole file
                    </button>
                  </div>
                )}

                {!(wholeFile && wholeFileAvailable) && (
                <div className="shrink-0 flex items-center rounded border border-slate-700 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => stepHunk(-1)}
                    aria-label="Previous change"
                    title="Previous change (Alt+↑)"
                    className="px-1.5 py-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                  >
                    <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => stepHunk(1)}
                    aria-label="Next change"
                    title="Next change (Alt+↓)"
                    className="px-1.5 py-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200 border-l border-slate-700"
                  >
                    <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
                )}

                {!(wholeFile && wholeFileAvailable) && (
                <div className="shrink-0 flex items-center rounded border border-slate-700 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => changeLayout('split')}
                    aria-pressed={layout === 'split'}
                    aria-label="Side by side"
                    title="Side by side"
                    className={`px-1.5 py-1 ${layout === 'split' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:bg-slate-800'}`}
                  >
                    <Columns className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => changeLayout('unified')}
                    aria-pressed={layout === 'unified'}
                    aria-label="Inline"
                    title="Inline"
                    className={`px-1.5 py-1 border-l border-slate-700 ${layout === 'unified' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:bg-slate-800'}`}
                  >
                    <Rows className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
                )}

                <button
                  type="button"
                  onClick={() => activeIndex != null && toggleReviewed(activeIndex)}
                  aria-pressed={!!activePath && reviewed.has(activePath)}
                  title="Mark this file reviewed (Cmd/Ctrl+Enter)"
                  className={`shrink-0 inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] transition-colors ${
                    activePath && reviewed.has(activePath)
                      ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  <Check className="w-3 h-3" aria-hidden="true" /> Viewed
                </button>
              </div>

              {wholeFile && wholeFileAvailable ? (
                <WholeFilePane
                  state={activePath && contentRef ? blobs.get(`${contentRef}:${activePath}`) : undefined}
                  path={activePath ?? ''}
                  changedLines={changedLinesOf(activeFile)}
                  onRetry={() => {
                    if (!activePath || !contentRef) return;
                    const key = `${contentRef}:${activePath}`;
                    requestedBlobs.current.delete(key);
                    setBlobs((m) => {
                      const next = new Map(m);
                      next.delete(key);
                      return next;
                    });
                    // The read effect keys off this; clearing the ref above is
                    // invisible to React on its own.
                    setReadAttempt((n) => n + 1);
                  }}
                  onShowChanges={() => setWholeFile(false)}
                />
              ) : (
                <DiffBody
                  ref={bodyRef}
                  key={activePath}
                  file={activeFile}
                  layout={layout}
                  issuesByLine={issuesForActive.byLine}
                  fileIssues={issuesForActive.fileLevel}
                />
              )}
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 text-slate-600">
              <FileCode2 className="w-7 h-7" aria-hidden="true" />
              <p className="text-[13px]">Select a file to review</p>
              <p className="text-[11px] text-slate-700">
                Cmd/Ctrl+P to go to a file · Alt+↑/↓ next change · F8 next finding
              </p>
            </div>
          )}
        </div>
      </div>

      <footer className="shrink-0 flex items-center gap-3 px-3 py-1 border-t border-slate-800 bg-slate-900 text-[11px] text-slate-500">
        <span className={reviewedCount === files.length ? 'text-emerald-400' : undefined}>
          {reviewedCount}/{files.length} files reviewed
        </span>
        <span className="font-mono text-emerald-400">+{summary.added}</span>
        <span className="font-mono text-rose-400">−{summary.deleted}</span>
        {activePath && <span>{languageLabel(activePath)}</span>}
        <span className="ml-auto">{layout === 'split' ? 'Side by side' : 'Inline'}</span>
        {unsaved.size > 0 && (
          <span className="text-amber-400" title={unsavedReason(unsaved, revisions)}>
            {unsaved.size} not saved
          </span>
        )}
      </footer>

      {quickOpen && (
        <QuickOpen
          entries={quickOpenEntries}
          onPick={(id) => {
            dispatch({ type: 'pin', id });
            setQuickOpen(false);
          }}
          onClose={() => setQuickOpen(false)}
        />
      )}
    </div>
  );
};

export default ReviewEditor;
