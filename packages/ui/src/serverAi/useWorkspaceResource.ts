import { useCallback, useEffect, useRef, useState } from 'react';
import { serverBridge } from '../api/bridge';

/** How a read of one workspace resource stands. */
export type WorkspaceResourceStatus =
  | { kind: 'loading' }
  /** The connected server has no such API (older, or another edition). */
  | { kind: 'unsupported' }
  /** The server refused the reader (owner / administrators only). */
  | { kind: 'forbidden' }
  | { kind: 'error'; message: string }
  | { kind: 'ready' };

export interface WorkspaceResource<T, B extends string> {
  status: WorkspaceResourceStatus;
  data: T | null;
  /** Which action is under way: one at a time, named so its own button spins. */
  busy: B | null;
  /** What the last action was refused with, in the server's words. */
  actionError: string | null;
  /** The action `actionError` is about, so the error shows beside its own button. */
  failedAction: B | null;
  reload(): Promise<void>;
  /** Run an action; its answer folds into `data`. Resolves whether it succeeded. */
  run<R>(key: B, action: () => Promise<R>, apply: (answer: R, current: T | null) => T | null): Promise<boolean>;
  clearActionError(): void;
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number } | null)?.status;
}

/**
 * One owner-only resource on the connected workspace (Settings › AI models,
 * Settings › GitHub, a project's coder gateway): read on mount and on every
 * reconnect (a change made while the socket was down is otherwise missed),
 * written through actions whose answer replaces what is shown.
 *
 * `read` returns null when the bridge has no such API — the server predates it.
 */
export function useWorkspaceResource<T, B extends string>(
  read: (() => Promise<T>) | null,
  deps: readonly unknown[],
): WorkspaceResource<T, B> {
  const [status, setStatus] = useState<WorkspaceResourceStatus>({ kind: 'loading' });
  const [data, setData] = useState<T | null>(null);
  const [busy, setBusy] = useState<B | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [failedAction, setFailedAction] = useState<B | null>(null);
  const mounted = useRef(true);
  const readRef = useRef(read);
  readRef.current = read;

  const reload = useCallback(async (): Promise<void> => {
    const fn = readRef.current;
    if (!fn) {
      setStatus({ kind: 'unsupported' });
      return;
    }
    try {
      const next = await fn();
      if (!mounted.current) return;
      setData(next);
      setStatus({ kind: 'ready' });
    } catch (err) {
      if (!mounted.current) return;
      const code = statusOf(err);
      setStatus(
        code === 403 ? { kind: 'forbidden' }
          : code === 404 || code === 501 ? { kind: 'unsupported' }
            : { kind: 'error', message: err instanceof Error ? err.message : String(err) },
      );
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    setStatus({ kind: 'loading' });
    setData(null);
    void reload();
    const unsubConnected = serverBridge()?.connection?.onConnected?.(() => { void reload(); });
    return () => {
      mounted.current = false;
      unsubConnected?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload, ...deps]);

  const run = useCallback(async <R,>(key: B, action: () => Promise<R>, apply: (answer: R, current: T | null) => T | null): Promise<boolean> => {
    setBusy(key);
    setActionError(null);
    setFailedAction(null);
    try {
      const answer = await action();
      if (mounted.current) setData((current) => apply(answer, current));
      return true;
    } catch (err) {
      if (mounted.current) {
        setActionError(err instanceof Error ? err.message : String(err));
        setFailedAction(key);
      }
      return false;
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, []);

  return {
    status,
    data,
    busy,
    actionError,
    failedAction,
    reload,
    run,
    clearActionError: useCallback(() => { setActionError(null); setFailedAction(null); }, []),
  };
}
