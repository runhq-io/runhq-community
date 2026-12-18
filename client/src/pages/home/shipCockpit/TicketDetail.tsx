/**
 * TicketDetail — the cockpit's right pane: what was done (the ticket
 * description), what the audit found, what the session looks like, and a
 * prominent Merge at the end of that read → decide flow.
 */
import { ExternalLink, GitPullRequest, Loader2, Wrench, X } from 'lucide-react';
import {
  MergeButton,
  MergeErrorChip,
  mergeErrorIsConflict,
  DRAFT_PR_MERGE_DISABLED_REASON,
} from '@/components/github/MergeButton';
import type { ShipProject, ShipTicket } from '@/lib/shipOverview';
import { TicketActionsMenu } from './TicketActionsMenu';
import { resolveTicketAudit } from './ticketAudit';
import { ticketCreatedLine, ticketStatusLabel } from './shipGrouping';
import type { ProjectEnrichment } from './useProjectEnrichment';
import { SessionTranscript } from './SessionTranscript';
import { useTicketFix } from './useTicketFix';
import { useTicketMerge } from './useTicketMerge';
import { useTicketResolveConflicts } from './useTicketResolveConflicts';
import { ViewJobButton } from './ViewJobButton';

interface Props {
  project: ShipProject;
  ticket: ShipTicket;
  enrichment: ProjectEnrichment;
  onClose: () => void;
  onMerged: () => void;
}

const SectionTitle = ({ children }: { children: React.ReactNode }) => (
  <h3 className="text-xs font-semibold text-slate-400">{children}</h3>
);

export function TicketDetail({ project, ticket, enrichment, onClose, onMerged }: Props) {
  const pullsReady = enrichment.pulls.status === 'ready';
  const pull = ticket.pr && pullsReady ? enrichment.pulls.data.get(ticket.pr.number) : undefined;
  // Mirrored payload first (instant), live workspace audit as the fallback.
  const { audit, jobId } = resolveTicketAudit(ticket, enrichment);
  const createdLine = ticketCreatedLine(ticket);
  const merge = useTicketMerge(
    ticket,
    { serverId: project.serverId, projectId: project.projectId, pull, pullsReady },
    onMerged,
  );
  // "Fix issues" under the audit verdict — same dispatch as the row chip's
  // popover; the enrichment reload flips the audit to 'fixing'.
  const fix = useTicketFix(ticket, project.serverId, project.projectId, () => {
    onMerged();
    enrichment.retry();
  });
  // "Resolve conflicts in a job" on a conflicting merge refusal — same
  // actionable chip as the row (and the job header's merge flow).
  const resolve = useTicketResolveConflicts(
    ticket,
    {
      serverId: project.serverId,
      projectId: project.projectId,
      branch: pull?.headRef ?? ticket.pr?.repoBranch ?? null,
      baseBranch: pull?.baseRef,
    },
    () => {
      onMerged();
      enrichment.retry();
    },
  );
  const mergeIssue = resolve.message ?? merge.error;

  return (
    <div className="p-4 space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-100 break-words">{ticket.title}</h2>
          <div className="mt-1 text-xs text-slate-400">
            <span className={ticket.status === 'in_progress' ? 'text-blue-300' : 'text-emerald-300'}>
              {ticketStatusLabel(ticket.status)}
            </span>
            {createdLine ? ` · ${createdLine}` : ''}
          </div>
          <div className="mt-1.5 flex items-center gap-3">
            {ticket.pr && (
              <a
                href={ticket.pr.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-blue-300 hover:text-blue-300"
              >
                <GitPullRequest className="w-3.5 h-3.5" /> PR #{ticket.pr.number}
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
            {jobId && <ViewJobButton serverId={project.serverId} projectId={project.projectId} jobId={jobId} />}
          </div>
        </div>
        <button
          onClick={onClose}
          aria-label="Close details"
          className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <section>
        <SectionTitle>Summary</SectionTitle>
        <p className="mt-2 text-sm text-slate-200 whitespace-pre-wrap break-words">
          {ticket.description?.trim() || 'No summary provided.'}
        </p>
      </section>

      <section>
        <SectionTitle>Audit</SectionTitle>
        <div className="mt-2 text-sm">
          {!ticket.pr ? (
            <span className="text-slate-500 text-xs">No PR to audit.</span>
          ) : !audit ? (
            <span className="text-slate-500 text-xs">No audit has been run for this PR.</span>
          ) : audit.status === 'running' ? (
            <span className="text-slate-400 text-xs">Audit running…</span>
          ) : audit.status === 'fixing' ? (
            // 'fixing' says the findings were DISPATCHED, never that a coder is
            // working them — and the cockpit is cross-workspace, so there is no
            // live job here to check against (see components/github/
            // auditFixActivity). Report the hand-off, which is what this row can
            // actually vouch for. Matches the cockpit's AuditChip.
            <span className="text-slate-400 text-xs" title="The audit findings were sent to the ticket's coder — the audit re-runs when it finishes.">
              Fix sent to the coder
            </span>
          ) : audit.status === 'error' ? (
            <span className="text-red-300 text-xs">Audit failed.</span>
          ) : (
            <div className={`rounded-lg border p-3 ${audit.verdict === 'fail' ? 'border-amber-500/40 bg-amber-500/5' : 'border-emerald-500/40 bg-emerald-500/5'}`}>
              <div className={`text-xs font-medium ${audit.verdict === 'fail' ? 'text-amber-300' : 'text-emerald-300'}`}>
                {audit.verdict === 'fail' ? `${audit.issueCount} issue${audit.issueCount === 1 ? '' : 's'} found` : 'Passed'}
              </div>
              {audit.summary && <p className="mt-1.5 text-xs text-slate-300 whitespace-pre-wrap">{audit.summary}</p>}
              {audit.verdict === 'fail' && audit.issueCount > 0 && (
                <div className="mt-2">
                  {fix.phase === 'started' ? (
                    <span className="text-xs text-emerald-300">Fix started — the coder is on it.</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void fix.run()}
                      disabled={fix.phase === 'busy'}
                      title="Reopen the ticket's coder and have it fix these findings"
                      className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded bg-amber-500/90 text-slate-950 hover:bg-amber-400 disabled:opacity-60 transition-colors"
                    >
                      {fix.phase === 'busy' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3" />}
                      {fix.phase === 'busy' ? 'Fixing…' : 'Fix issues'}
                    </button>
                  )}
                  {fix.phase === 'error' && fix.message && (
                    <p className="mt-1.5 text-xs text-red-300">{fix.message}</p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      <SessionTranscript enrichment={enrichment} ticketId={ticket.id} />

      <section className="pt-2 border-t border-slate-700 flex items-center justify-between gap-2">
        <div className="min-w-0">
          {merge.merged ? (
            <div className="text-sm text-purple-300">Merged ✓</div>
          ) : merge.available ? (
            <div className="flex items-center gap-2">
              <MergeButton
                size="md"
                busy={merge.busy}
                disabled={pull?.isDraft === true}
                disabledReason={pull?.isDraft ? DRAFT_PR_MERGE_DISABLED_REASON : undefined}
                onMerge={(m) => void merge.run(m)}
              />
              {resolve.phase === 'started' ? (
                <span className="text-xs text-emerald-300" title="A job was reopened to rebase the branch and resolve its conflicts">
                  Resolution started — the coder is on it.
                </span>
              ) : (
                mergeIssue && (
                  <MergeErrorChip
                    message={mergeIssue}
                    onDismiss={() => {
                      merge.dismissError();
                      resolve.reset();
                    }}
                    prUrl={ticket.pr?.url}
                    onResolveConflicts={
                      resolve.available && mergeErrorIsConflict(mergeIssue) ? () => void resolve.run() : undefined
                    }
                    resolving={resolve.phase === 'busy'}
                    unconfirmed={!resolve.message && merge.unconfirmed}
                  />
                )
              )}
            </div>
          ) : (
            <div className="text-xs text-slate-500">
              {/* Merge falls back to the mirrored payload when the live PR
                  list is unavailable, so the only other way to get here is a
                  loaded list that no longer contains the PR as open. */}
              {!ticket.pr ? 'No open pull request — nothing to merge.' : 'The PR is no longer open on GitHub.'}
            </div>
          )}
        </div>
        {!merge.merged && (
          <TicketActionsMenu ticket={ticket} serverId={project.serverId} size="md" onChanged={onMerged} />
        )}
      </section>
    </div>
  );
}
