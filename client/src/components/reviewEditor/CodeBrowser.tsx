/**
 * CodeBrowser — read the repository's code AT a revision.
 *
 * The sibling of `ReviewEditor`: same VS Code shape (tree, tabs, status bar,
 * quick open), but the subject is a branch rather than a diff. That is the case
 * a diff viewer structurally cannot serve — once a pull request is merged, the
 * thing worth reviewing is the final code on the base branch, most of which the
 * patch never mentions.
 *
 * Read-only throughout: this is a review surface, not the Files tab.
 */
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AlertTriangle, FileCode2, GitBranch, Loader } from 'lucide-react';
import type { RepoBlob, RepoTreeEntry } from '@runhq/server-protocol';
import { ReviewTabs } from './ReviewTabs';
import { QuickOpen } from './QuickOpen';
import { FileView, type FileViewHandle } from './FileView';
import { RepoTreeView } from './RepoTreeView';
import { useRepoTree } from './useRepoTree';
import { tabsReducer, emptyTabs } from './tabsModel';
import { languageLabel } from './languageLabel';

type BlobState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; blob: RepoBlob };

export interface CodeBrowserProps {
  /** The ref being browsed (branch, tag or sha). */
  gitRef: string;
  /** Branches offered in the picker. Empty hides the picker. */
  branches?: string[];
  onChangeRef?: (ref: string) => void;
  fetchTree: (ref: string, path: string) => Promise<{ entries: RepoTreeEntry[] } | null>;
  fetchBlob: (ref: string, path: string) => Promise<RepoBlob | null>;
  /** Every path in the repo, for quick open. Optional — quick open degrades to the open tabs. */
  fetchPaths?: (ref: string) => Promise<{ paths: string[] } | null>;
  /**
   * Lines to mark in the gutter, per path — used when the browser is opened
   * from a diff so "the whole file" still shows what the change touched.
   */
  changedLinesByPath?: Map<string, Set<number>>;
  /** Opened on mount (e.g. jumping to a file from a diff). */
  initialPath?: string;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const CodeBrowser: React.FC<CodeBrowserProps> = ({
  gitRef,
  branches = [],
  onChangeRef,
  fetchTree,
  fetchBlob,
  fetchPaths,
  changedLinesByPath,
  initialPath,
}) => {
  const [tabs, dispatch] = useReducer(tabsReducer, emptyTabs);
  // Keyed by `${gitRef}:${path}`, NOT by path. The ref can change while a read
  // is in flight, and the reset below runs after paint — so a path-keyed cache
  // served one branch's file under another branch's name for a render.
  const [blobs, setBlobs] = useState<Map<string, BlobState>>(new Map());
  const [paths, setPaths] = useState<string[]>([]);
  const [quickOpen, setQuickOpen] = useState(false);
  const tree = useRepoTree(gitRef, fetchTree);
  const viewRef = useRef<FileViewHandle>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Guards a response for a ref the user has already navigated away from.
  const refRef = useRef(gitRef);
  refRef.current = gitRef;

  const openFile = useCallback(
    (path: string, pin: boolean) => {
      dispatch({ type: pin ? 'pin' : 'preview', id: path });
      setQuickOpen(false);
      const forRef = gitRef;
      const key = `${forRef}:${path}`;
      setBlobs((prev) => {
        if (prev.has(key)) return prev;
        queueMicrotask(() => {
          fetchBlob(forRef, path)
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
        });
        return new Map(prev).set(key, { status: 'loading' });
      });
    },
    [gitRef, fetchBlob],
  );

  // A different ref is different content at the same paths: drop the cache and
  // the open tabs rather than showing one branch's file under another's name.
  useEffect(() => {
    setBlobs(new Map());
    dispatch({ type: 'closeAll' });
    setPaths([]);
  }, [gitRef]);

  // The quick-open index. One call per ref; failure just means quick open has
  // nothing to offer, which is not worth surfacing as an error.
  useEffect(() => {
    if (!fetchPaths || !gitRef) return;
    const forRef = gitRef;
    let cancelled = false;
    fetchPaths(forRef)
      .then((res) => {
        if (!cancelled && refRef.current === forRef) setPaths(res?.paths ?? []);
      })
      .catch(() => {
        if (!cancelled) setPaths([]);
      });
    return () => {
      cancelled = true;
    };
  }, [gitRef, fetchPaths]);

  // Open the requested file once, revealing it in the tree.
  const openedInitial = useRef<string | null>(null);
  useEffect(() => {
    if (!initialPath || openedInitial.current === initialPath) return;
    openedInitial.current = initialPath;
    tree.reveal(initialPath);
    openFile(initialPath, true);
  }, [initialPath, openFile, tree]);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const activePath = tabs.activeId;
  const active = activePath ? blobs.get(`${gitRef}:${activePath}`) : undefined;

  const quickOpenEntries = useMemo(() => {
    const candidates = paths.length > 0 ? paths : tabs.tabs.map((t) => t.id);
    return candidates.map((p) => ({ id: p, path: p }));
  }, [paths, tabs.tabs]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      setQuickOpen(true);
    } else if (e.key === 'Escape' && quickOpen) {
      e.preventDefault();
      setQuickOpen(false);
    }
  };

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="code-browser"
      className="relative flex-1 min-h-0 flex flex-col bg-slate-950 outline-none"
    >
      <div className="flex-1 min-h-0 flex">
        <aside className="w-64 shrink-0 border-r border-slate-800 bg-slate-900 flex flex-col min-h-0">
          <div className="px-3 pt-2 pb-1.5 shrink-0 flex items-center gap-1.5">
            <GitBranch aria-hidden="true" className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            {branches.length > 0 && onChangeRef ? (
              <select
                aria-label="Branch"
                value={branches.includes(gitRef) ? gitRef : ''}
                onChange={(e) => onChangeRef(e.target.value)}
                className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 text-[12px] text-slate-200"
              >
                {!branches.includes(gitRef) && <option value="">{gitRef}</option>}
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            ) : (
              <span className="truncate text-[12px] text-slate-300" title={gitRef}>
                {gitRef}
              </span>
            )}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto">
            <RepoTreeView
              tree={tree}
              activePath={activePath}
              onOpenFile={(entry) => openFile(entry.path, false)}
              onPinFile={(entry) => openFile(entry.path, true)}
            />
          </div>
        </aside>

        <div className="flex-1 min-w-0 flex flex-col">
          <ReviewTabs
            tabs={tabs.tabs}
            activeId={tabs.activeId}
            onActivate={(id) => dispatch({ type: 'activate', id })}
            onPin={(id) => dispatch({ type: 'pin', id })}
            onClose={(id) => dispatch({ type: 'close', id })}
          />

          {!activePath ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 text-slate-600">
              <FileCode2 className="w-7 h-7" aria-hidden="true" />
              <p className="text-[13px]">Select a file to read</p>
              <p className="text-[11px] text-slate-700">Cmd/Ctrl+P to go to a file</p>
            </div>
          ) : (
            <>
              <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-slate-800 bg-slate-900">
                <span className="font-mono text-[11px] text-slate-400 truncate flex-1 min-w-0">
                  {activePath}
                </span>
                {active?.status === 'ready' && (
                  <span className="shrink-0 text-[11px] text-slate-500">
                    {formatSize(active.blob.size)}
                  </span>
                )}
              </div>

              {!active || active.status === 'loading' ? (
                <div className="flex-1 flex items-center justify-center">
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading file…
                  </div>
                </div>
              ) : active.status === 'error' ? (
                <div className="flex-1 flex items-center justify-center px-6">
                  <div className="flex flex-col items-center gap-3 text-center max-w-sm">
                    <AlertTriangle className="w-7 h-7 text-amber-400" aria-hidden="true" />
                    <p className="text-sm text-slate-300">Couldn’t read this file</p>
                    <p className="text-[11px] text-slate-500 break-words">{active.message}</p>
                    <button
                      type="button"
                      onClick={() => {
                        setBlobs((m) => {
                          const next = new Map(m);
                          next.delete(`${gitRef}:${activePath}`);
                          return next;
                        });
                        openFile(activePath, true);
                      }}
                      className="px-3 py-1.5 rounded text-sm bg-blue-300 hover:bg-blue-200 text-slate-950"
                    >
                      Retry
                    </button>
                  </div>
                </div>
              ) : active.blob.isBinary ? (
                <div className="flex-1 flex items-center justify-center text-[12px] text-slate-500">
                  Binary file — not shown.
                </div>
              ) : active.blob.tooLarge ? (
                <div className="flex-1 flex items-center justify-center text-[12px] text-slate-500">
                  File is too large to display ({formatSize(active.blob.size)}).
                </div>
              ) : (
                <FileView
                  ref={viewRef}
                  key={`${gitRef}:${activePath}`}
                  content={active.blob.content}
                  path={activePath}
                  changedLines={changedLinesByPath?.get(activePath)}
                />
              )}
            </>
          )}
        </div>
      </div>

      <footer className="shrink-0 flex items-center gap-3 px-3 py-1 border-t border-slate-800 bg-slate-900 text-[11px] text-slate-500">
        <span className="font-mono truncate">{gitRef}</span>
        {activePath && <span>{languageLabel(activePath)}</span>}
        <span className="ml-auto">Read-only</span>
      </footer>

      {quickOpen && (
        <QuickOpen
          entries={quickOpenEntries}
          label="Go to file"
          onPick={(id) => {
            tree.reveal(id);
            openFile(id, true);
          }}
          onClose={() => setQuickOpen(false)}
        />
      )}
    </div>
  );
};

export default CodeBrowser;
