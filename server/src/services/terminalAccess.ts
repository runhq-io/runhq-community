/**
 * Who may reach a terminal session — the one rule every terminal path asks (HTTP `/agents/:id/terminal/:sessionId/*`
 * and the WebSocket's `terminal:*` frames).
 *
 * A session is authorized as ITSELF: the agent it runs under and the job it belongs to, never an agent id the caller
 * named beside it. A route that names an agent and a session (`/agents/:id/terminal/:sessionId`) gets "not found"
 * unless the session really is that agent's, so permission on one's own job never reaches into someone else's
 * terminal. Session ids are random, but nothing here depends on that.
 *
 * Privacy (services/privacy/JobPrivacy.ts) is applied by every id the session is known by — the session's own, its
 * agent's and its job's — and the strictest wins: a browser job's terminal is its member's to type into; the team may
 * read its output (never type, never size the PTY). A teammate's attempt to type is refused and reported
 * (TerminalCaller.refuseAct: JobPrivacy.canAct with the attempt).
 */
import type { PermissionFlag } from '@runhq/server-protocol';

export interface TerminalSessionRef {
  id: string;
  agentId: string;
  jobId?: string | null;
}

/** The caller's view of the workspace, already bound to who is asking. */
export interface TerminalCaller {
  hasAgentPermission(agentId: string, permission: PermissionFlag): boolean;
  /** JobPrivacy.accessOf for this caller ('all' when nothing is private). */
  privateAccess(id: string): 'all' | 'read' | 'none';
  /** The caller tried to type into (act on) a browser job's terminal they may only read: refused, and reported. */
  refuseAct?(ids: string[]): void;
}

/**
 * What the caller wants: to type into it (`type`: an instruction, whose refusal on a browser job is reported), to
 * resize / close it (`act`), or to read the output (`read`).
 */
export type TerminalNeed = 'type' | 'act' | 'read';

export type TerminalVerdict =
  | { ok: true; readOnly: boolean }
  | { ok: false; status: 403 | 404; error: string };

const NOT_FOUND = { ok: false, status: 404, error: 'Session not found' } as const;
const DENIED = { ok: false, status: 403, error: 'Permission denied' } as const;

function strictest(levels: ('all' | 'read' | 'none')[]): 'all' | 'read' | 'none' {
  if (levels.includes('none')) return 'none';
  if (levels.includes('read')) return 'read';
  return 'all';
}

export function authorizeTerminalSession(
  session: TerminalSessionRef | null | undefined,
  need: TerminalNeed,
  caller: TerminalCaller,
  /** The agent the request named the session under, when it named one. */
  claimedAgentId?: string,
): TerminalVerdict {
  if (!session) return NOT_FOUND;
  if (claimedAgentId !== undefined && session.agentId !== claimedAgentId) return NOT_FOUND;
  const ids = [session.id, session.agentId, ...(session.jobId ? [session.jobId] : [])];
  const privacy = strictest(ids.map((id) => caller.privateAccess(id)));
  if (privacy === 'none') return DENIED;
  if (privacy === 'all' && caller.hasAgentPermission(session.agentId, 'interact_agent')) return { ok: true, readOnly: false };
  // Reading the output is anyone's who may read the job (`view_agent`: its own people, "See everyone's jobs", a shared
  // browser job) — read-only, never typing, never sizing the PTY.
  if (need === 'read' && caller.hasAgentPermission(session.agentId, 'view_agent')) return { ok: true, readOnly: true };
  if (need === 'type' && privacy === 'read') caller.refuseAct?.(ids);
  return DENIED;
}

/**
 * A typing attempt into a browser job's terminal, refused by authorizeTerminalSession: JobPrivacy decides it once more
 * for the job behind the session (canAct with the attempt), which reports it (remoteBrowser/refusedActs.ts).
 */
export function refuseTyping(
  privacy: { privateJobOf?(id: string | null | undefined): string | null; canAct?(userId: string | null | undefined, jobId: string, attempt?: 'terminal'): boolean } | null | undefined,
  userId: string | null,
  ids: string[],
): void {
  for (const id of ids) {
    const jobId = privacy?.privateJobOf?.(id);
    if (jobId) {
      privacy?.canAct?.(userId, jobId, 'terminal');
      return;
    }
  }
}
