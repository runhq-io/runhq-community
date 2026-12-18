/**
 * useWorkspaceTree — the lazily-expanded directory tree of the WORKING TREE.
 *
 * Sibling of `reviewEditor/useRepoTree`, and deliberately not shared with it:
 * that one reads directories out of a git revision (immutable, keyed by ref),
 * this one reads the live filesystem (mutable, absolute paths, and a directory
 * can change under you between two expansions). The shapes rhyme; the
 * invariants don't.
 *
 * Entries carry ABSOLUTE paths because that is what the workspace file API
 * takes — the same contract the Files tab already uses.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface WorkspaceEntry {
  name: string;
  /** Absolute path on the workspace server. */
  path: string;
  isDirectory: boolean;
  size?: number;
}

export type DirState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; entries: WorkspaceEntry[] };

export interface WorkspaceTreeApi {
  dirs: Map<string, DirState>;
  expanded: Set<string>;
  toggle: (path: string) => void;
  /** Expand every ancestor of an absolute file path so it becomes visible. */
  reveal: (filePath: string) => void;
  /** Re-read one directory — after a failure, or to pick up outside changes. */
  refresh: (path: string) => void;
}

/**
 * Directories that are never worth expanding in an editor and are expensive to
 * list. Mirrors the ignores the server's own file search applies, so the tree
 * and the search results agree about what the project contains.
 */
const HIDDEN_DIRS = new Set(['node_modules', '.git']);

/** Ancestor directories of an absolute file path, outermost first. */
export function ancestorsOf(filePath: string, root: string): string[] {
  if (!filePath.startsWith(root)) return [];
  const rel = filePath.slice(root.length).replace(/^\//, '');
  const segments = rel.split('/');
  segments.pop();
  const out: string[] = [];
  let acc = root.replace(/\/$/, '');
  for (const seg of segments) {
    acc = `${acc}/${seg}`;
    out.push(acc);
  }
  return out;
}

export function useWorkspaceTree(
  root: string | null,
  listDir: (path: string) => Promise<{ success: boolean; files?: WorkspaceEntry[]; error?: string }>,
): WorkspaceTreeApi {
  const [dirs, setDirs] = useState<Map<string, DirState>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Guards a response for a root the user has already navigated away from.
  const rootRef = useRef(root);
  rootRef.current = root;

  const load = useCallback(
    (path: string) => {
      const forRoot = rootRef.current;
      setDirs((prev) => new Map(prev).set(path, { status: 'loading' }));
      listDir(path)
        .then((res) => {
          if (rootRef.current !== forRoot) return;
          if (!res.success) {
            setDirs((prev) =>
              new Map(prev).set(path, { status: 'error', message: res.error || 'Could not read this folder' }),
            );
            return;
          }
          const entries = (res.files ?? [])
            .filter((e) => !(e.isDirectory && HIDDEN_DIRS.has(e.name)))
            .sort((a, b) =>
              a.isDirectory === b.isDirectory
                ? a.name.localeCompare(b.name)
                : a.isDirectory
                  ? -1
                  : 1,
            );
          setDirs((prev) => new Map(prev).set(path, { status: 'ready', entries }));
        })
        .catch((err: unknown) => {
          if (rootRef.current !== forRoot) return;
          const message = err instanceof Error ? err.message : 'Could not read this folder';
          setDirs((prev) => new Map(prev).set(path, { status: 'error', message }));
        });
    },
    [listDir],
  );

  // A new root is a different project folder: start over.
  useEffect(() => {
    setDirs(new Map());
    setExpanded(new Set());
    if (root) load(root);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  const ensureLoaded = useCallback(
    (path: string) => {
      setDirs((prev) => {
        if (prev.has(path)) return prev;
        // The fetch is a side effect; the updater only marks it in-flight so a
        // second call can't double-fetch.
        queueMicrotask(() => load(path));
        return new Map(prev).set(path, { status: 'loading' });
      });
    },
    [load],
  );

  const toggle = useCallback(
    (path: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else {
          next.add(path);
          ensureLoaded(path);
        }
        return next;
      });
    },
    [ensureLoaded],
  );

  const reveal = useCallback(
    (filePath: string) => {
      if (!rootRef.current) return;
      const chain = ancestorsOf(filePath, rootRef.current);
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const dir of chain) next.add(dir);
        return next;
      });
      for (const dir of chain) ensureLoaded(dir);
    },
    [ensureLoaded],
  );

  return { dirs, expanded, toggle, reveal, refresh: load };
}
