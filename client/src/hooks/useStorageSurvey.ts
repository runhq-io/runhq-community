import { useCallback, useEffect, useRef, useState } from 'react';
import { serverBridge } from '@runhq/ui';
import { applyStorageWorktreeMetrics, type StorageSurvey, type StorageVolume } from '@runhq/server-protocol';

export type StorageSurveyStatus =
  | { kind: 'loading' }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string }
  | { kind: 'ready' };

export interface StorageSurveyHook {
  status: StorageSurveyStatus;
  /** The last survey the server holds, or null before the first one finishes. */
  survey: StorageSurvey | null;
  /** True while the server is surveying — the page says so instead of showing nothing. */
  surveying: boolean;
  /** Start a new survey. The result arrives as a push; the page re-reads then. */
  rescan: () => Promise<void>;
  /** Re-read the server's held survey (after an action pruned it). */
  reload: () => Promise<void>;
  /** Apply a mutation's fresh volume reading to what is shown, without a re-read. */
  setVolume: (volume: StorageVolume | null) => void;
}

/**
 * The Storage section's data: the server's held survey, kept current three
 * ways — a `storage:changed` push when a survey finishes (coarse: re-read),
 * a `worktree-metrics:updated` push when a worktree's size or divergence
 * lands (applied to the row, verdict re-derived), and a re-read on every
 * reconnect, because a push that fired while the socket was down is gone.
 *
 * A survey walks every worktree and cache on the disk and can take a minute,
 * so it only ever starts when asked (`rescan`). Opening the page reads what
 * the server already holds and nothing more: someone who came to grow a full
 * disk must not wait on a scan they did not ask for.
 */
export function useStorageSurvey(): StorageSurveyHook {
  const [status, setStatus] = useState<StorageSurveyStatus>({ kind: 'loading' });
  const [survey, setSurvey] = useState<StorageSurvey | null>(null);
  const [surveying, setSurveying] = useState(false);
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    const api = serverBridge()?.storage;
    if (!api) {
      setStatus({ kind: 'unsupported' });
      return;
    }
    try {
      const state = await api.get();
      if (!mounted.current) return;
      setSurvey(state.survey);
      setSurveying(state.surveying);
      setStatus({ kind: 'ready' });
    } catch (err) {
      if (!mounted.current) return;
      setStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Could not read storage' });
    }
  }, []);

  const rescan = useCallback(async () => {
    const api = serverBridge()?.storage;
    if (!api) return;
    setSurveying(true);
    try {
      await api.survey();
    } catch (err) {
      if (!mounted.current) return;
      setSurveying(false);
      setStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Could not start the survey' });
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const bridge = serverBridge();
    const unsubChanged = bridge?.storage?.onChanged?.(() => { void reload(); });
    const unsubMetrics = bridge?.github?.onWorktreeMetricsUpdated?.((push) => {
      setSurvey((prev) => {
        if (!prev) return prev;
        const worktrees = applyStorageWorktreeMetrics(prev.worktrees, push);
        return worktrees === prev.worktrees ? prev : { ...prev, worktrees };
      });
    });
    const unsubConnected = bridge?.connection?.onConnected?.(() => { void reload(); });
    void reload();
    return () => {
      mounted.current = false;
      unsubChanged?.();
      unsubMetrics?.();
      unsubConnected?.();
    };
  }, [reload]);

  const setVolume = useCallback((volume: StorageVolume | null) => {
    if (!volume) return;
    setSurvey((prev) => (prev ? { ...prev, volume } : prev));
  }, []);

  return { status, survey, surveying, rescan, reload, setVolume };
}
