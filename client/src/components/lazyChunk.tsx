/**
 * lazyChunk — build a code-split component that degrades safely.
 *
 * Five surfaces defer heavy modules (the review editor, the code browser, the
 * diff surfaces, and the two CodeMirror editors — together the ~950 KB of
 * grammars that used to sit in the entry chunk). All of them need the same
 * behaviours, and getting any of them wrong is the difference between "the
 * chunk is late" and "the tab is gone":
 *
 *  1. A loading state that occupies the same space the component will.
 *  2. An error boundary. A dynamic import rejects when a deploy replaces the
 *     assets mid-session or the network drops, and an uncaught rejection from
 *     `React.lazy` unmounts everything up to the nearest boundary — here, the
 *     whole tab.
 *  3. A fallback whose action can actually recover. A rejected `React.lazy`
 *     payload stays rejected for the life of that lazy component, so a new
 *     attempt means constructing a NEW lazy component (`retry`), which calls
 *     the import factory again. That recovers a component that THREW while
 *     rendering. It cannot recover a chunk that failed to FETCH: the browser
 *     memoises a failed module fetch in the document's module map, so
 *     importing the same URL again rejects at once even after the network is
 *     back (verified in Chromium: `fetch()` of the chunk returned JavaScript
 *     while `import()` of it still rejected). Only a reload clears that — the
 *     page does it by itself on the first failed chunk (`staleDeployReload`),
 *     and {@link ChunkLoadFailed} offers it by hand for the cases left: the
 *     user kept the page at the unload prompt over unsaved work, or the
 *     reloaded build fails too (offline, or the deploy itself is broken).
 *
 * A failure is also not allowed to OUTLIVE what failed. The boundary latches,
 * so without `resetKey` a component that threw for one file would keep the
 * error screen up for every file shown afterwards. A caller that can say what
 * it is showing (see {@link LazyChunkOptions.resetKey}) gets a fresh attempt
 * when that changes.
 *
 * The loader returns the component itself rather than a module namespace, so
 * callers resolve their NAMED export (`m => m.DiffDetail`) instead of depending
 * on a default that could drift.
 */
import { AlertTriangle } from 'lucide-react';
import React, { Suspense, useMemo, useState } from 'react';

interface ChunkBoundaryProps {
  /** Bumping this clears a previous failure so the retry can render. */
  resetKey: number;
  /** What the caller is showing; a change makes a held failure stale. */
  contentKey: unknown;
  /** Asks for a fresh import — the held failure no longer describes anything. */
  onStaleFailure: () => void;
  renderError: () => React.ReactNode;
  children: React.ReactNode;
}

class ChunkBoundary extends React.Component<ChunkBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prev: ChunkBoundaryProps) {
    if (!this.state.failed) return;
    // A new attempt is already mounted (Retry, or a stale failure cleared
    // below), so the error screen has served its purpose.
    if (prev.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
      return;
    }
    // Same attempt, different content: the rejected payload would only re-throw
    // the old error, so ask the owner for a new lazy component instead of
    // showing a failure that belongs to something the user has moved on from.
    if (!Object.is(prev.contentKey, this.props.contentKey)) {
      this.props.onStaleFailure();
    }
  }

  render() {
    return this.state.failed ? this.props.renderError() : this.props.children;
  }
}

export interface LazyChunkOptions<P> {
  /** Shown while the chunk is in flight. */
  renderLoading: () => React.ReactNode;
  /**
   * Shown when the chunk (or the component) failed. `retry` builds a new lazy
   * component and imports again — see (3) above for what that can and cannot
   * recover; the surfaces render {@link ChunkLoadFailed}, whose action is the
   * one that always works.
   */
  renderError: (retry: () => void) => React.ReactNode;
  /**
   * What the props are showing, e.g. `(p) => p.filename`. While the chunk is
   * healthy this changes nothing — the same component instance keeps its state
   * across the change. It only matters after a failure: a new value means the
   * held error describes content that is no longer on screen, and the chunk is
   * imported again rather than the error screen simply staying up.
   *
   * Omit it for a surface that shows one thing; then a failure is only cleared
   * by the retry — or, in practice, the reload.
   */
  resetKey?: (props: P) => unknown;
}

/**
 * Wrap a dynamically imported component in Suspense + an error boundary with a
 * working retry.
 *
 * @param load resolves the component itself, e.g.
 *             `() => import('./DiffDetail').then((m) => m.DiffDetail)`
 */
export function lazyChunk<P extends object>(
  load: () => Promise<React.ComponentType<P>>,
  { renderLoading, renderError, resetKey }: LazyChunkOptions<P>,
): React.FC<P> {
  // The cast states what React.lazy guarantees at runtime but cannot express
  // in types across a generic: the lazy wrapper renders exactly the component
  // `load` resolves, so it accepts exactly that component's props.
  const makeLazy = () =>
    React.lazy(() => load().then((c) => ({ default: c }))) as unknown as React.ComponentType<P>;
  // The first attempt is shared by every mount of this surface. A React.lazy
  // component suspends on its first render even when the module is already in
  // the module map, so a lazy component per mount flashed the loading state
  // each time the surface was shown again (every route change, for the
  // route-level pages). Shared, a loaded chunk renders synchronously from the
  // second mount on. Created on first use, so defining a surface fetches nothing.
  let first: React.ComponentType<P> | null = null;
  return function LazyChunk(props: P) {
    const [attempt, setAttempt] = useState(0);
    const retry = () => setAttempt((a) => a + 1);
    const Component = useMemo(
      () => (attempt === 0 ? (first ??= makeLazy()) : makeLazy()),
      // A new lazy component per retry — see (3) above.
      [attempt],
    );
    return (
      <ChunkBoundary
        resetKey={attempt}
        contentKey={resetKey?.(props)}
        onStaleFailure={retry}
        renderError={() => renderError(retry)}
      >
        <Suspense fallback={renderLoading()}>
          <Component {...props} />
        </Suspense>
      </ChunkBoundary>
    );
  };
}

export interface ChunkLoadFailedProps {
  /** What could not load, as it reads after "Couldn’t load": "the editor", "the changes". */
  what: string;
  /** The compact variant for a small pane (the file panel's editor). */
  dense?: boolean;
  /** How the fallback fills its parent: `flex-1` in a flex column (default) or `h-full` in a sized box. */
  fill?: 'flex-1' | 'h-full';
  /** Performs the reload. Default `window.location.reload()`. */
  onReload?: () => void;
}

/**
 * The fallback every lazy surface shows. Its one action is a page reload,
 * because that is the only action that recovers a lost chunk (see (3) in the
 * module comment); by the time a user sees this, the automatic reload has
 * either already been tried for this build or was declined at the unload
 * prompt over unsaved work.
 */
export const ChunkLoadFailed: React.FC<ChunkLoadFailedProps> = ({
  what,
  dense = false,
  fill = 'flex-1',
  onReload = () => window.location.reload(),
}) => (
  <div className={`${fill} flex items-center justify-center px-6`}>
    <div className={`flex flex-col items-center text-center max-w-sm ${dense ? 'gap-2' : 'gap-3'}`}>
      <AlertTriangle className={`${dense ? 'w-6 h-6' : 'w-7 h-7'} text-amber-400`} aria-hidden="true" />
      <p className={dense ? 'text-xs text-slate-400' : 'text-sm text-slate-300'}>Couldn’t load {what}</p>
      <button
        type="button"
        onClick={onReload}
        className={`rounded bg-blue-300 hover:bg-blue-200 text-slate-950 ${dense ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-sm'}`}
      >
        Reload page
      </button>
      <p className="text-[11px] text-slate-500 max-w-[16rem]">
        A newer deploy replaced the files this page was built with, or the
        network dropped while fetching them. Reloading picks up the current
        build; save any unsaved work first.
      </p>
    </div>
  </div>
);
