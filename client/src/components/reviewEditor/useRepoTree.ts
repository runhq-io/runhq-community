/**
 * useRepoTree — the lazily-expanded directory tree of a repository at a ref.
 *
 * A repository is far too big to send as one tree, so each directory is fetched
 * the first time it is opened and then cached. The cache is keyed by directory
 * path and thrown away whenever the ref changes, because "src/" on `main` and
 * "src/" on a feature branch are different listings.
 *
 * Directory state is tracked per directory (loading / ready / error) so one
 * failed listing shows an inline retry on that row instead of blanking the tree.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RepoTreeEntry } from '@runhq/server-protocol';

export type DirState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  /**
   * The workspace server has no `repo/tree` route — it predates this feature.
   * Distinguished from a plain error because "couldn't read this folder, retry"
   * is a lie there: retrying can never work, and what the reviewer needs to
   * know is that the server needs updating.
   */
  | { status: 'unsupported' }
  | { status: 'ready'; entries: RepoTreeEntry[] };

/** The repository root, whose path is the empty string. */
export const ROOT = '';

export interface RepoTreeApi {
  /** Directory path → its listing state. */
  dirs: Map<string, DirState>;
  /** Directory paths currently expanded. */
  expanded: Set<string>;
  /** Expand or collapse a directory, fetching it the first time. */
  toggle: (path: string) => void;
  /** Expand every ancestor of `path` so it becomes visible. */
  reveal: (path: string) => void;
  /** Re-fetch one directory after a failure. */
  retry: (path: string) => void;
}

/** Ancestor directories of a file path, outermost first: a/b/c.ts → ['a', 'a/b']. */
export function ancestorsOf(filePath: string): string[] {
  const segments = filePath.split('/');
  segments.pop();
  const out: string[] = [];
  let acc = '';
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    out.push(acc);
  }
  return out;
}

export function useRepoTree(
  ref: string | null,
  fetchTree: (ref: string, path: string) => Promise<{ entries: RepoTreeEntry[] } | null>,
): RepoTreeApi {
  const [dirs, setDirs] = useState<Map<string, DirState>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Guards against a response for a ref the user has already navigated away
  // from overwriting the tree of the ref now on screen.
  const refRef = useRef(ref);
  refRef.current = ref;

  const load = useCallback(
    (path: string) => {
      const forRef = ref;
      if (!forRef) return;
      setDirs((prev) => new Map(prev).set(path, { status: 'loading' }));
      fetchTree(forRef, path)
        .then((tree) => {
          if (refRef.current !== forRef) return;
          setDirs((prev) =>
            new Map(prev).set(path, { status: 'ready', entries: tree?.entries ?? [] }),
          );
        })
        .catch((err: unknown) => {
          if (refRef.current !== forRef) return;
          // A 404 with NO structured `code` on the root listing means the route
          // itself is absent — an older server. A current server answers a bad
          // ref with 404 AND `code: 'unknown_ref'`, which is a real error about
          // the reviewer's branch, not a reason to tell them to upgrade.
          const failure = err as { httpStatus?: number; code?: string } | undefined;
          if (path === ROOT && failure?.httpStatus === 404 && !failure.code) {
            setDirs((prev) => new Map(prev).set(path, { status: 'unsupported' }));
            return;
          }
          const message = err instanceof Error ? err.message : 'Could not read this folder';
          setDirs((prev) => new Map(prev).set(path, { status: 'error', message }));
        });
    },
    [ref, fetchTree],
  );

  // A new ref is a different repository state: drop every cached listing and
  // start again from the root. Expansion is dropped too — a directory that
  // exists on one branch may not exist on another.
  useEffect(() => {
    setDirs(new Map());
    setExpanded(new Set());
    if (ref) load(ROOT);
    // `load` changes with `ref`, which is the only dependency that should
    // re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);

  const ensureLoaded = useCallback(
    (path: string) => {
      setDirs((prev) => {
        if (prev.has(path)) return prev;
        // Fetch outside the updater (it is a side effect); the updater below
        // only marks it in-flight so a second call can't double-fetch.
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
    (path: string) => {
      const chain = ancestorsOf(path);
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const dir of chain) next.add(dir);
        return next;
      });
      for (const dir of chain) ensureLoaded(dir);
    },
    [ensureLoaded],
  );

  const retry = useCallback((path: string) => load(path), [load]);

  return { dirs, expanded, toggle, reveal, retry };
}
