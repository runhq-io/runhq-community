/**
 * attachLiveChatBridge
 *
 * Keeps a coding agent's workspace live chat and its edition's live session
 * (cloud: the widget's, `LiveSessions`) in sync, and drives the coder PTY from
 * human messages on EITHER surface.
 *
 * Subscribes to `chat:human-message` (emitted by the WS `chat:send` handler when
 * a workspace member types in a channel's live chat). For each job on that
 * channel whose forked workflow has a `chat-message` trigger (i.e. a coding
 * agent), it:
 *   1. fires the `chat-message` trigger → the terminal node injects the message
 *      into the live coder PTY (the broad, origin-agnostic inbound path); and
 *   2. mirrors the message OUT to the job's live session, when the edition has
 *      one, as a `team` message, so the external reporter sees what the team said.
 *
 * Echo-safety: this listens ONLY to WS `chat:send` (workspace members). Widget
 * messages reach the job channel via the inbound HTTP route and the agent's own
 * messages via `/say` — neither goes through `chat:send`, so neither is mirrored
 * here twice. Member messages are NOT screened (teammates are trusted).
 */

import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { TriggerRouter } from '../workflow/triggerRouter.js';
import type { ChatMessageTriggerDeps, LiveSessions } from './liveChatBridge.js';
import { jobHasChatMessageTrigger } from './liveChatBridge.js';

export interface AttachLiveChatBridgeDeps {
  eventBus: ServerEventBus;
  triggerRouter: Pick<TriggerRouter, 'fireChatMessage'>;
  workflowSvc: ChatMessageTriggerDeps;
  jobService: {
    listByChannel(channelId: string, opts?: { includeArchived?: boolean }): Array<{
      id: string;
      agentId?: string | null;
      channelId?: string | null;
      todoId?: string | null;
    }>;
  };
  /** The edition's live sessions; absent: the live chat is mirrored nowhere. */
  liveSessions?: LiveSessions;
  /**
   * Resolve a job's LOCAL todo id → its CANONICAL task id. Required so the
   * mirror can find the session when none is known for the channel yet (e.g.
   * after a server restart): sessions are keyed on the canonical task id, NOT
   * the local todo id. Without it the mirror drops member messages post-restart.
   */
  resolveCanonicalTaskId?: (todoId: string) => string | null;
}

/**
 * Wire the bridge. Returns a cleanup that removes the listener.
 */
export function attachLiveChatBridge(deps: AttachLiveChatBridgeDeps): () => void {
  const { eventBus, triggerRouter, workflowSvc, jobService, liveSessions, resolveCanonicalTaskId } = deps;

  const handler = (payload: { channelId: string; text: string; userId: string; userName: string; messageId: string }): void => {
    void (async () => {
      let jobs: ReturnType<typeof jobService.listByChannel>;
      try {
        jobs = jobService.listByChannel(payload.channelId, { includeArchived: true });
      } catch {
        return;
      }
      for (const job of jobs) {
        if (!jobHasChatMessageTrigger(workflowSvc, job.id, job.agentId ?? null)) continue;

        // 1. Drive the coder PTY via the broad chat-message trigger.
        try {
          await triggerRouter.fireChatMessage({
            jobId: job.id,
            agentId: job.agentId ?? null,
            message: payload.text,
            origin: 'member',
            actor: { externalUserId: payload.userId, name: payload.userName },
            actingUserId: payload.userId,
          });
        } catch (err) {
          console.warn(`[live-chat-bridge] fireChatMessage failed for job ${job.id}:`, err);
        }

        // 2. Mirror the member message out to the job's live session. The chat
        //    message id is the stable dedup key for the forward. Resolve the
        //    CANONICAL task id (not the local todo id) so the session can be
        //    found when none is known for the channel yet.
        if (liveSessions) {
          const canonicalTaskId = (job.todoId && resolveCanonicalTaskId)
            ? resolveCanonicalTaskId(job.todoId)
            : null;
          await liveSessions.forward(
            { channelId: job.channelId ?? payload.channelId, canonicalTaskId, kind: 'team_message', text: payload.text, authorName: payload.userName, originId: payload.messageId },
          );
        }

        // Only one coding job per channel — stop after the first match.
        break;
      }
    })();
  };

  eventBus.on('chat:human-message', handler);
  return () => {
    eventBus.off('chat:human-message', handler);
  };
}
