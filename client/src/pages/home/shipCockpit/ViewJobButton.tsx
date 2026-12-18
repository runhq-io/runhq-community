/**
 * ViewJobButton — jumps from a cockpit ticket to its job session
 * (/server/:id/project/:id/jobs/:jobId). Rendered wherever the ticket's job
 * is known (selected-project mode: enrichment.jobsByTodo), in both the ticket
 * row and the detail pane.
 *
 * Each server gets ONE dedicated browser tab: a plain click window.open()s the
 * session into a window named after the server, so clicking View job on
 * another ticket of the same server navigates and re-focuses that existing
 * tab instead of spawning a new one per click. It stays a real <a href> so
 * ctrl/cmd/middle-click and copy-link keep default browser behavior.
 */
import type { MouseEvent } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { buildTabPath } from '@/pages/serverPath';

interface Props {
  serverId: string;
  projectId: string;
  jobId: string;
}

/** Stable window name shared by every job link of one server. */
export function serverJobWindowName(serverId: string): string {
  return `runhq-server-${serverId}`;
}

export function ViewJobButton({ serverId, projectId, jobId }: Props) {
  const href = buildTabPath(serverId, projectId, 'jobs', jobId);
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    // focus() raises the tab when the browser reuses an existing named window
    // (window.open alone doesn't reliably switch to it); null when blocked.
    window.open(href, serverJobWindowName(serverId))?.focus();
  };
  return (
    <a
      href={href}
      onClick={onClick}
      className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-600 text-xs text-slate-300 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
      title="Open this ticket's job session in its server's tab"
    >
      View job
      <ArrowUpRight className="w-3 h-3" />
    </a>
  );
}
