import { useEffect, useState, useCallback } from 'react';
import type { SandboxStateDTO } from '../../types/sandbox';

/**
 * Read-only subscription to a project's sandbox state.
 *
 * Fetches the current state via `window.server.sandbox.getState` on mount and
 * subscribes to `project:sandbox-changed` to keep the local snapshot in sync
 * when another tab toggles flags or edits the allowlist.
 *
 * Intended for callers that only need to *observe* the state (e.g. the General
 * tab's "sandbox available" banner). `SandboxSection` keeps its own copy
 * because it owns the mutation flow — sharing one cache between the two would
 * require lifting all of that mutation state up, which isn't worth the churn
 * for a read-only consumer.
 */
export interface UseSandboxStateResult {
  state: SandboxStateDTO | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useSandboxState(projectId: string): UseSandboxStateResult {
  const [state, setState] = useState<SandboxStateDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const data = await window.server.sandbox.getState(projectId);
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live updates: the server emits `project:sandbox-changed` with the full
  // next state after any mutation. Apply only when the change matches the
  // project we're observing — other tabs may receive events for siblings.
  useEffect(() => {
    const unsub = window.server.sandbox.onChanged((next) => {
      if (next?.projectId === projectId) setState(next);
    });
    return unsub;
  }, [projectId]);

  return { state, loading, error, refresh };
}
