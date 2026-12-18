/**
 * The approval gates waiting for a person:
 * every one the signed-in member may answer on the connected server, or only
 * a project's or a job's.
 *
 * Kept current by the server's `agent-approvals:changed` push (it carries
 * nothing — the list answers each reader only what they may answer — so a
 * push means "re-read") and by a re-read on every reconnect, since a push sent
 * while the socket was down is gone. An approval past its `expiresAt` is a
 * denial on the server; it leaves the list here on the clock, without waiting
 * for the push.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentApproval, AgentApprovalDecision } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';

export interface AgentApprovalsFilter {
  projectId?: string | null;
  jobId?: string | null;
}

export interface AgentApprovalsHook {
  /** Waiting and not yet expired, oldest first. */
  approvals: AgentApproval[];
  /** The clock the countdowns read (epoch ms). */
  now: number;
  /** Ids whose answer is on its way. */
  busy: ReadonlySet<string>;
  /** What the last answer was refused with. */
  actionError: string | null;
  decide(id: string, decision: AgentApprovalDecision): Promise<boolean>;
}

/** Ticks while something waits, so "time left" moves and expired ones drop. */
export const AGENT_APPROVALS_CLOCK_MS = 1_000;

/** The still-waiting ones at `now`, oldest first. */
export function pendingApprovals(list: readonly AgentApproval[], now: number): AgentApproval[] {
  return list.filter((a) => a.expiresAt > now).sort((a, b) => a.createdAt - b.createdAt);
}

export function useAgentApprovals(filter: AgentApprovalsFilter = {}): AgentApprovalsHook {
  const projectId = filter.projectId ?? undefined;
  const jobId = filter.jobId ?? undefined;
  const [list, setList] = useState<AgentApproval[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const mounted = useRef(true);
  const reading = useRef<Promise<void> | null>(null);
  const rereadAfter = useRef(false);

  const reload = useCallback((): Promise<void> => {
    // A push arriving mid-read re-reads once more after it, never in parallel.
    if (reading.current) {
      rereadAfter.current = true;
      return reading.current;
    }
    const api = serverBridge()?.agentApprovals;
    if (!api) return Promise.resolve();
    reading.current = (async () => {
      try {
        const next = await api.list({ ...(projectId ? { projectId } : {}), ...(jobId ? { jobId } : {}) });
        if (!mounted.current) return;
        setList(next);
        setNow(Date.now());
      } catch {
        // A server without approval gates (404) or a dropped connection: nothing is known to wait.
        if (mounted.current) setList([]);
      } finally {
        reading.current = null;
        if (rereadAfter.current && mounted.current) {
          rereadAfter.current = false;
          void reload();
        }
      }
    })();
    return reading.current;
  }, [projectId, jobId]);

  useEffect(() => {
    mounted.current = true;
    const bridge = serverBridge();
    const unsubChanged = bridge?.agentApprovals?.onChanged?.(() => { void reload(); });
    const unsubConnected = bridge?.connection?.onConnected?.(() => { void reload(); });
    void reload();
    return () => {
      mounted.current = false;
      unsubChanged?.();
      unsubConnected?.();
    };
  }, [reload]);

  const waiting = list.length > 0;
  useEffect(() => {
    if (!waiting) return;
    const clock = setInterval(() => setNow(Date.now()), AGENT_APPROVALS_CLOCK_MS);
    return () => clearInterval(clock);
  }, [waiting]);

  const decide = useCallback(async (id: string, decision: AgentApprovalDecision): Promise<boolean> => {
    const api = serverBridge()?.agentApprovals;
    if (!api) return false;
    setBusy((b) => new Set(b).add(id));
    setActionError(null);
    try {
      await api.answer(id, decision);
      if (mounted.current) setList((l) => l.filter((a) => a.id !== id));
      return true;
    } catch (err) {
      if (!mounted.current) return false;
      if ((err as { status?: number }).status === 404) {
        // Answered elsewhere, expired, or its job ended: it is no longer waiting.
        void reload();
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (mounted.current) {
        setBusy((b) => {
          const next = new Set(b);
          next.delete(id);
          return next;
        });
      }
    }
  }, [reload]);

  return { approvals: pendingApprovals(list, now), now, busy, actionError, decide };
}
