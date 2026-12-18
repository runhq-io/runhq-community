import { create } from 'zustand';

/**
 * Text someone wrote for a job ELSEWHERE — a notification's "Answer" field in
 * the RunHQ app — waiting for that job's composer to take it. The web gets it
 * as `…/jobs/:jobId?reply=<text>`; the native app as its job route's `reply`
 * param (apps/mobile/src/push/target.ts). Both hand it here.
 *
 * The URL only names the job; the composer's draft is keyed by the job's coder
 * pane, which is not known until the job's view mounts (and may not be on
 * screen yet: the job can open on its terminal). So the routing hands the text
 * here, by job, and the job's chat composer takes it into its own draft — the
 * existing `useComposerDraft` mechanism — the moment it is mounted. Taking it
 * removes it, so it lands in exactly one composer, once. Never sent for the
 * person: it only ever becomes draft text.
 */
interface JobReplyState {
  /** Pending text, by job id. */
  replies: Record<string, string>;
  /** Hand `text` to job `jobId`'s composer (a second offer before it is taken is appended). */
  offer: (jobId: string, text: string) => void;
  /** Take — and clear — the text waiting for `jobId`, or null. */
  take: (jobId: string) => string | null;
}

export const useJobReplyStore = create<JobReplyState>((set, get) => ({
  replies: {},
  offer: (jobId, text) => {
    const trimmed = text.trim();
    if (!jobId || !trimmed) return;
    set((s) => {
      const prev = s.replies[jobId];
      return { replies: { ...s.replies, [jobId]: prev ? `${prev}\n\n${trimmed}` : trimmed } };
    });
  },
  take: (jobId) => {
    const text = get().replies[jobId];
    if (text === undefined) return null;
    set((s) => {
      const { [jobId]: _taken, ...rest } = s.replies;
      return { replies: rest };
    });
    return text;
  },
}));

/** The query parameter a job URL carries the reply in. */
export const JOB_REPLY_PARAM = 'reply';
