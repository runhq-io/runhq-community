/**
 * A job's past conversation as a replay source — what the Formatted view
 * reads a conversation through — for a job with no live session.
 *
 * The view reads a live session (`window.server.claudeCode`): connect, then a
 * stream of events, with the transcript paged in above on request. An ended
 * job has no session, but its coder's transcript is on disk, and the server
 * reads it (`GET /api/jobs/:id/transcript`). This is the same source shape over
 * that read: the connect returns the conversation, nothing is ever streamed,
 * and paging back reads the same transcript further up. So the past is drawn
 * by the very renderer that draws the live chat — one look, never a second,
 * thinner copy of it.
 */
import type { ClaudeArchiveCursor } from '@runhq/server-protocol';
import type {
  ClaudeReplayArchiveResult,
  ClaudeReplayConnectResult,
  ClaudeReplayOutlineResult,
  ClaudeReplaySource,
} from './conversationReplay';
import type { ClaudeStreamEvent } from './reducer';
import type { CoderKind } from './terminalPane';

export type JobTranscriptResult =
  | { success: true; coder: CoderKind | null; sessionId: string | null; events: ClaudeStreamEvent[] }
  /** `refused`: the viewer may not open this job (not theirs, and no "See everyone's jobs"). */
  | { success: false; refused?: boolean; error: string };

export type JobTranscriptArchiveResult = ClaudeReplayArchiveResult;

/** The calls the source makes — `window.server.jobs`, or a stand-in in a test. */
export interface JobTranscriptCalls {
  transcript(jobId: string): Promise<JobTranscriptResult>;
  transcriptArchive(jobId: string, cursor: ClaudeArchiveCursor): Promise<JobTranscriptArchiveResult>;
  /** Absent on a host that has no jump rail to list it in. */
  transcriptOutline?(jobId: string, cursor: ClaudeArchiveCursor): Promise<ClaudeReplayOutlineResult>;
}

/** The id a job's past conversation is read under — never a live session's (those are server-minted). */
export function jobTranscriptInstanceId(jobId: string): string {
  return `transcript:${jobId}`;
}

/**
 * A replay source over `jobId`'s transcript. `onRead` hears each opening read
 * (the coder, or that there is nothing on file, or that it was refused), for a
 * host that words its surroundings by it.
 */
export function jobTranscriptSource(
  calls: JobTranscriptCalls,
  jobId: string,
  onRead?: (read: JobTranscriptResult) => void,
): ClaudeReplaySource {
  return {
    // A transcript is read, never streamed: nothing arrives after the connect.
    onEvent: () => undefined,
    async connect(): Promise<ClaudeReplayConnectResult> {
      const read = await calls.transcript(jobId);
      onRead?.(read);
      if (!read.success) return { success: false, error: read.error };
      return {
        success: true,
        // Not `exited`: there is no session to have ended. What the job's
        // state is (ended, archived, why) is said by the host, beside Resume.
        events: read.events,
        ...(read.sessionId ? { claudeSessionId: read.sessionId } : {}),
        ...(read.coder ? { coder: read.coder } : {}),
      };
    },
    archive: (_instanceId, cursor) => calls.transcriptArchive(jobId, cursor),
    ...(calls.transcriptOutline ? { outline: (_instanceId: string, cursor: ClaudeArchiveCursor) => calls.transcriptOutline!(jobId, cursor) } : {}),
  };
}
