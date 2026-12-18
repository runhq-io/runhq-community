/**
 * What this person asked the coder pane to show on one job, as React sees it.
 * Kept in this browser (jobTabState) and ages out with the job. Without a
 * choice the pane opens on Formatted.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { getJobCoderPaneView, setJobCoderPaneView, type CoderPaneView } from '../utils/jobTabState';

let version = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const getVersion = () => version;

/** Record this person's choice for this job. A mounted pane follows it (a hand-back moves their view). */
export function rememberJobCoderPaneView(jobId: string, view: CoderPaneView): void {
  setJobCoderPaneView(jobId, view);
  version += 1;
  for (const listener of listeners) listener();
}

export function useJobCoderPaneChoice(jobId: string | null): CoderPaneView | null {
  const v = useSyncExternalStore(subscribe, getVersion, getVersion);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `v` is the store revision
  return useMemo(() => (jobId ? getJobCoderPaneView(jobId) : null), [jobId, v]);
}
