import { useCallback, useEffect, useRef, useState } from 'react';
import { serverBridge } from '../api/bridge';
import type { ClaudeAccountsSettings, ClaudeAccountsSnapshot } from '@runhq/server-protocol';

export type ClaudeAccountsStatus =
  | { kind: 'loading' }
  | { kind: 'unsupported' }
  | { kind: 'forbidden' }
  | { kind: 'error'; message: string }
  | { kind: 'ready' };

/** Which action is under way: one at a time, named so its own button spins. */
export type ClaudeAccountsBusy = 'refresh' | 'settings' | 'add' | 'runhq' | `activate:${string}` | `remove:${string}` | null;

export interface ClaudeAccountsHook {
  status: ClaudeAccountsStatus;
  snapshot: ClaudeAccountsSnapshot | null;
  busy: ClaudeAccountsBusy;
  /** What the last action was refused with. */
  actionError: string | null;
  /** The clock the page's countdowns read; moves every 30s. */
  now: number;
  refresh(): Promise<void>;
  /** Make it the live account; true when it now is. */
  activate(accountId: string): Promise<boolean>;
  remove(accountId: string): Promise<void>;
  updateSettings(input: Partial<ClaudeAccountsSettings>): Promise<void>;
  startAdd(): Promise<void>;
  submitAddCode(code: string): Promise<boolean>;
  cancelAdd(): Promise<void>;
  /** Add the RunHQ pool: every Claude coder moves onto it. True when it did. */
  addRunhq(): Promise<boolean>;
  /** Back to the RunHQ pool, already added. True when it is live again. */
  activateRunhq(): Promise<boolean>;
  removeRunhq(): Promise<boolean>;
}

const CLOCK_MS = 30_000;

/**
 * Server settings › Inference's Claude data: the pool's snapshot, kept current
 * by its `claude-accounts:changed` push (coarse — re-read; the push carries
 * nothing, since account names are for manage_agent holders only) and a
 * re-read on every reconnect, because a push sent while the socket was down
 * is gone. Every action answers with a fresh snapshot, applied at once.
 */
export function useClaudeAccounts(): ClaudeAccountsHook {
  const [status, setStatus] = useState<ClaudeAccountsStatus>({ kind: 'loading' });
  const [snapshot, setSnapshot] = useState<ClaudeAccountsSnapshot | null>(null);
  const [busy, setBusy] = useState<ClaudeAccountsBusy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const mounted = useRef(true);
  const reading = useRef<Promise<void> | null>(null);
  const rereadAfter = useRef(false);

  const reload = useCallback((): Promise<void> => {
    // A push arriving mid-read re-reads once more after it, never in parallel.
    if (reading.current) {
      rereadAfter.current = true;
      return reading.current;
    }
    const api = serverBridge()?.claudeAccounts;
    if (!api) {
      setStatus({ kind: 'unsupported' });
      return Promise.resolve();
    }
    reading.current = (async () => {
      try {
        const next = await api.get();
        if (!mounted.current) return;
        setSnapshot(next);
        setStatus({ kind: 'ready' });
      } catch (err) {
        if (!mounted.current) return;
        const code = (err as { status?: number }).status;
        setStatus(code === 403 ? { kind: 'forbidden' } : { kind: 'error', message: err instanceof Error ? err.message : 'Could not read the accounts' });
      } finally {
        reading.current = null;
        if (rereadAfter.current && mounted.current) {
          rereadAfter.current = false;
          void reload();
        }
      }
    })();
    return reading.current;
  }, []);

  useEffect(() => {
    mounted.current = true;
    const bridge = serverBridge();
    const unsubChanged = bridge?.claudeAccounts?.onChanged?.(() => { void reload(); });
    const unsubConnected = bridge?.connection?.onConnected?.(() => { void reload(); });
    void reload();
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => {
      mounted.current = false;
      unsubChanged?.();
      unsubConnected?.();
      clearInterval(clock);
    };
  }, [reload]);

  const run = useCallback(async (key: Exclude<ClaudeAccountsBusy, null>, action: (api: NonNullable<ReturnType<typeof serverBridge>>['claudeAccounts']) => Promise<ClaudeAccountsSnapshot>): Promise<boolean> => {
    const api = serverBridge()?.claudeAccounts;
    if (!api) return false;
    setBusy(key);
    setActionError(null);
    try {
      const next = await action(api);
      if (mounted.current) setSnapshot(next);
      return true;
    } catch (err) {
      if (mounted.current) setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (mounted.current) {
        setBusy(null);
        setNow(Date.now());
      }
    }
  }, []);

  return {
    status,
    snapshot,
    busy,
    actionError,
    now,
    refresh: async () => { await run('refresh', (api) => api!.refresh()); },
    activate: (id) => run(`activate:${id}`, (api) => api!.activate(id)),
    remove: async (id) => { await run(`remove:${id}`, (api) => api!.remove(id)); },
    updateSettings: async (input) => { await run('settings', (api) => api!.updateSettings(input)); },
    startAdd: async () => { await run('add', (api) => api!.startAdd()); },
    submitAddCode: (code) => run('add', (api) => api!.submitAddCode(code.trim())),
    cancelAdd: async () => { await run('add', (api) => api!.cancelAdd()); },
    addRunhq: () => run('runhq', (api) => api!.addRunhq()),
    activateRunhq: () => run('runhq', (api) => api!.activateRunhq()),
    removeRunhq: () => run('runhq', (api) => api!.removeRunhq()),
  };
}
