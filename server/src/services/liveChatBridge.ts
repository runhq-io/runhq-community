/**
 * liveChatBridge — the seam between a job's live chat and whatever outside
 * readers its edition mirrors it to.
 *
 * The job's chat channel is the single source of truth. An edition may keep a
 * synchronized view of it somewhere people outside the team read (the cloud:
 * the widget's live session on a ticket); it supplies that as `LiveSessions`.
 * Without one, a job's live chat is read by its team only.
 *
 * `jobHasChatMessageTrigger` — does this job's forked workflow contain a
 * `chat-message` trigger? Used by every human-message entrypoint (WS
 * chat:send, an edition's inbound route, HTTP chat dispatch) to decide whether
 * to drive the coder PTY via the broad trigger (and skip the default chat AI
 * inference) or fall through to legacy behavior.
 */

/** One workspace-side message for a job's live session. */
export interface LiveSessionMessage {
  /** The coder JOB's channel id. */
  channelId: string | null;
  /** Canonical task id — how a session is found when none is known for the channel yet. */
  canonicalTaskId: string | null;
  /** Outbound role: `agent_message` for the coder, `team_message` for a workspace member. */
  kind: 'agent_message' | 'team_message';
  /** The (already-screened where applicable) text to forward. */
  text: string;
  /**
   * Display name of the human author for a `team_message` — the workspace member
   * who typed, so a session with MULTIPLE staff attributes each reply to the
   * person who sent it rather than a generic "Team". Ignored for `agent_message`.
   */
  authorName?: string | null;
  /**
   * A STABLE, globally-unique id for THIS message — the origin DB row id where
   * one exists, else a per-call UUID. Re-sending the same message must dedup
   * (idempotent) and different messages must never collide.
   */
  originId: string;
}

/**
 * The live sessions an edition mirrors jobs' live chats to. Both methods are
 * best-effort: they never throw.
 */
export interface LiveSessions {
  /**
   * The session a job's live chat is mirrored to, or null when there is none —
   * i.e. nobody outside the team can read what is posted there.
   */
  find(args: { channelId: string | null; canonicalTaskId: string | null }): Promise<{ conversationId: string } | null>;
  /**
   * Mirror one message to the job's session. `conversationId` skips the lookup
   * for a caller that already found it. Returns true when it was sent.
   */
  forward(message: LiveSessionMessage & { conversationId?: string }): Promise<boolean>;
}

export interface ChatMessageTriggerDeps {
  forkForJob(jobId: string, agentId: string | null): { definition: { nodes: Array<{ type: string; data: unknown }> } };
}

/**
 * Does this job's forked workflow contain a `chat-message` trigger node? When it
 * does, human messages on the job's live chat should drive the coder PTY via the
 * broad trigger and the default conversational AI inference must be bypassed.
 */
export function jobHasChatMessageTrigger(
  workflowSvc: ChatMessageTriggerDeps,
  jobId: string,
  agentId: string | null,
): boolean {
  try {
    const jw = workflowSvc.forkForJob(jobId, agentId);
    return jw.definition.nodes.some(
      (n) => n.type === 'trigger' && (n.data as { kind?: string } | null)?.kind === 'chat-message',
    );
  } catch {
    return false;
  }
}
