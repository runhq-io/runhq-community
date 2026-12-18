import { create } from 'zustand';
import { useJobStore } from '@runhq/ui';

/**
 * A request to put the cursor in a job's prompt once its view is up — what
 * the Alt+Up / Alt+Down job switch asks for, so the person can type the moment
 * the next job is on screen.
 *
 * The switch only selects a job; the prompt belongs to that job's coder pane,
 * which mounts afterwards and may not take focus yet (the Formatted composer
 * is disabled while its conversation connects). So the switch leaves the
 * request here, by job, and whichever prompt the job lands on — the Formatted
 * composer or the coder terminal — takes it when it can accept focus. One
 * slot, and only while that job is the selected one: selecting any other job
 * drops it, so a job passed over never pulls the cursor back later.
 */
interface JobPromptFocusState {
  /** The job whose prompt should take the cursor, or null. */
  jobId: string | null;
  /** Ask for job `jobId`'s prompt to take focus when it can. */
  request: (jobId: string) => void;
  /** Take — and clear — the request if it is for `jobId`. True when there was one. */
  take: (jobId: string) => boolean;
}

export const useJobPromptFocusStore = create<JobPromptFocusState>((set, get) => ({
  jobId: null,
  request: (jobId) => set({ jobId }),
  take: (jobId) => {
    if (!jobId || get().jobId !== jobId) return false;
    set({ jobId: null });
    return true;
  },
}));

// Selecting a different job (by any route) withdraws an untaken request.
useJobStore.subscribe((state) => {
  const pending = useJobPromptFocusStore.getState().jobId;
  if (pending !== null && state.selectedJobId !== pending) useJobPromptFocusStore.setState({ jobId: null });
});
