/**
 * SessionTranscript — a minimal read-only view of the coder session behind a
 * ticket, straight from the owning workspace. The transcript lives in the
 * job's backing agent channel (`GET /api/channels/:id/agent/messages` — the
 * agent-conversation store); the legacy `/api/jobs/:id/messages` store is
 * empty for real jobs, which is why the old poll always showed nothing.
 *
 * Expanded by default so what happened is immediately readable; collapsing
 * stops the 3s poll (as does unmount). "See what's going on", not a full
 * console.
 */
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { fetchJobTranscript, type ShipJobMessage } from '@/lib/workspaceShip';
import type { ProjectEnrichment } from './useProjectEnrichment';

const POLL_MS = 3000;
const MAX_MESSAGES = 100;

interface Props {
  enrichment: ProjectEnrichment;
  /** Canonical ticket id — resolved to its most recent job. */
  ticketId: string;
}

/** Who to attribute a message to: explicit sender, else the role. */
function senderLabel(m: ShipJobMessage): string {
  if (m.senderName) return m.senderName;
  return m.role === 'user' ? 'user' : 'agent';
}

export function SessionTranscript({ enrichment, ticketId }: Props) {
  const [open, setOpen] = useState(true);
  const [messages, setMessages] = useState<ShipJobMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const jobs = enrichment.jobsByTodo;
  const job = jobs.status === 'ready' ? jobs.data.get(ticketId) ?? null : null;
  const conn = enrichment.conn;
  const channelId = job?.channelId ?? null;

  useEffect(() => {
    setMessages(null);
    setError(null);
    if (!open || !conn || !channelId) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const all = await fetchJobTranscript(conn, channelId);
        if (cancelled) return;
        // System rows are runner-internal (prompts/guardrails), not part of
        // the conversation a reviewer reads.
        setMessages(all.filter((m) => m.role !== 'system').slice(-MAX_MESSAGES));
        setError(null);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Failed to load session');
      }
      if (!cancelled) timer.current = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [open, conn, channelId]);

  return (
    <section>
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-1.5 text-xs font-semibold text-slate-400 hover:text-slate-200"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        Session
      </button>
      {open && (
        <div className="mt-2 rounded-lg border border-slate-700 bg-slate-800/60 max-h-80 overflow-y-auto">
          {!job ? (
            <div className="p-3 text-xs text-slate-500">
              {jobs.status === 'ready' ? (
                'No session found for this ticket.'
              ) : jobs.status === 'error' ? (
                // The jobs surface carries the session-mint error too, so this
                // reads "server unreachable" or the actual fetch failure.
                `Session unavailable — ${jobs.error}`
              ) : (
                <span className="flex items-center gap-2 text-slate-400">
                  <Loader2 className="w-3 h-3 animate-spin" /> Loading session…
                </span>
              )}
            </div>
          ) : !channelId ? (
            <div className="p-3 text-xs text-slate-500">This job has no chat transcript.</div>
          ) : error ? (
            <div className="p-3 text-xs text-red-300">{error}</div>
          ) : messages === null ? (
            <div className="p-3 text-xs text-slate-400 flex items-center gap-2">
              <Loader2 className="w-3 h-3 animate-spin" /> Loading session…
            </div>
          ) : messages.length === 0 ? (
            <div className="p-3 text-xs text-slate-500">No messages yet.</div>
          ) : (
            <ul className="divide-y divide-slate-700/60">
              {messages.map((m) => (
                <li key={m.id} className="px-3 py-2">
                  <div className="text-xs text-slate-500">{senderLabel(m)}</div>
                  <div className="text-xs text-slate-200 whitespace-pre-wrap break-words">{m.content ?? ''}</div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
