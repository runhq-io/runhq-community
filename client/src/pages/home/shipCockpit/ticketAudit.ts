/**
 * resolveTicketAudit — what audit state and job link a cockpit ticket shows.
 *
 * The mirrored overview payload is primary: it's cross-server, needs no
 * workspace call, and refreshes with the 30s overview poll. But the cloud
 * `pr_audits` mirror only fills as workspace servers running the mirror-push
 * build restart and backfill — a server on an older build never pushes, and
 * its tickets would silently lose their audit chip and View-job link (exactly
 * what happened when the mirror shipped ahead of any server deploy). So in
 * selected-project mode the workspace's own audit store fills any gap, the
 * same transitional-fallback role the overview's repo-link projectName plays
 * for the project-name mirror.
 *
 * The job link resolves the same way — the mirrored job (auditing job, else
 * the task-job mirror's session job — see ShipTicket.jobId), else the live
 * audit's job, else the ticket's own session job (jobsByTodo). The enrichment
 * fallbacks only matter for servers whose build predates the mirrors.
 */
import type { PrAudit } from '@runhq/server-protocol';
import type { ShipAudit, ShipTicket } from '@/lib/shipOverview';
import type { ProjectEnrichment } from './useProjectEnrichment';

export interface TicketAuditView {
  audit: ShipAudit | null;
  jobId: string | null;
  /**
   * The workspace's own audit record when the enrichment has it — the only
   * source that carries the per-issue findings (the mirror stores just
   * count + summary). Null in All-projects mode / before the surface loads.
   */
  live: PrAudit | null;
}

const toShipAudit = (a: PrAudit): ShipAudit => ({
  status: a.status,
  verdict: a.verdict,
  issueCount: a.issues.length,
  summary: a.summary,
});

export function resolveTicketAudit(ticket: ShipTicket, enrichment: ProjectEnrichment | null): TicketAuditView {
  const live =
    ticket.pr && enrichment?.audits.status === 'ready' ? enrichment.audits.data.get(ticket.pr.number) ?? null : null;
  const sessionJob =
    enrichment?.jobsByTodo.status === 'ready' ? enrichment.jobsByTodo.data.get(ticket.id) ?? null : null;
  return {
    audit: ticket.audit ?? (live ? toShipAudit(live) : null),
    jobId: ticket.jobId ?? live?.jobId ?? sessionJob?.id ?? null,
    live,
  };
}
