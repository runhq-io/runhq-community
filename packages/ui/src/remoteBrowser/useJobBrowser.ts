import { useCallback, useEffect, useRef, useState } from 'react';
import { serverBridge } from '../api/bridge';
import type { JobBrowser } from '@runhq/server-protocol';

/**
 * A job's browser: read on mount, again on every `remote-browser:changed` for this job (sent to its member only), on
 * every step of its browser work (sent to the whole team: how a teammate learns the job opened its window, asks its
 * member something or waits for their OK) and every reconnect. A teammate gets it without the member's computer
 * (`browser: null`). Null for a job with no browser, for anyone who may not read the job, and while it loads the first
 * time: a job opened again shows what was last read of it at once (its page beside the chat stays where it was) and
 * reads it again behind that.
 */
const lastViews = new Map<string, JobBrowser>();

export function useJobBrowser(jobId: string | null | undefined): JobBrowser | null {
  const [view, setView] = useState<JobBrowser | null>(() => (jobId ? lastViews.get(jobId) ?? null : null));
  const current = useRef(jobId);
  current.current = jobId;

  const reload = useCallback(async () => {
    const api = serverBridge()?.remoteBrowser;
    const id = current.current;
    if (!api || !id) {
      setView(null);
      return;
    }
    try {
      const next = await api.forJob(id);
      if (next) lastViews.set(id, next);
      else lastViews.delete(id);
      if (current.current === id) setView(next);
    } catch {
      lastViews.delete(id);
      if (current.current === id) setView(null);
    }
  }, []);

  useEffect(() => {
    setView(jobId ? lastViews.get(jobId) ?? null : null);
    if (!jobId) return;
    const bridge = serverBridge();
    const offChanged = bridge?.remoteBrowser?.onChanged?.((d) => {
      if (d.jobId === jobId) void reload();
    });
    const offStep = bridge?.remoteBrowser?.onStep?.((d) => {
      if (d.jobId === jobId) void reload();
    });
    const offConnected = bridge?.connection?.onConnected?.(() => void reload());
    void reload();
    return () => {
      offChanged?.();
      offStep?.();
      offConnected?.();
    };
  }, [jobId, reload]);

  return view;
}
