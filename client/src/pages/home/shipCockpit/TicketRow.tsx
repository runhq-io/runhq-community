/**
 * One ticket row in the cockpit's middle pane. The row body opens the detail
 * pane; the trailing MergeButton merges in place. Merge works in both modes —
 * selected-project (enriched: draft/audit known) and All-projects (unenriched:
 * the button renders from the overview payload and mints the server session on
 * click). Merge state/logic is shared with the detail pane via useTicketMerge.
 * A merge refusal renders as MergeErrorChip — actionable like the audit chip:
 * when the refusal is a base conflict it offers "Resolve conflicts in a job"
 * (useTicketResolveConflicts).
 */
import { GitPullRequest } from 'lucide-react';
import {
  MergeButton,
  MergeErrorChip,
  mergeErrorIsConflict,
  DRAFT_PR_MERGE_DISABLED_REASON,
} from '@/components/github/MergeButton';
import type { ShipTicket } from '@/lib/shipOverview';
import { AuditChip } from './AuditChip';
import { TicketActionsMenu } from './TicketActionsMenu';
import { VoteTally } from './VoteTally';
import { resolveTicketAudit } from './ticketAudit';
import { ticketCreatedLine, ticketStatusLabel } from './shipGrouping';
import type { ProjectEnrichment } from './useProjectEnrichment';
import { useTicketFix } from './useTicketFix';
import { useTicketMerge } from './useTicketMerge';
import { useTicketResolveConflicts } from './useTicketResolveConflicts';
import { ViewJobButton } from './ViewJobButton';

interface Props {
  ticket: ShipTicket;
  active: boolean;
  serverId: string;
  projectId: string;
  /** Null in All-projects mode — no audit chip / draft badge, but merge still works. */
  enrichment: ProjectEnrichment | null;
  onOpen: () => void;
  onMerged: () => void;
  onRejected: () => void;
}

export function TicketRow({ ticket, active, serverId, projectId, enrichment, onOpen, onMerged, onRejected }: Props) {
  // Draft state is the only per-row bit that still needs the live PR (it refines
  // the merge button in selected mode); audit + job come from the mirrored
  // overview payload, so they render in every mode with no workspace call.
  const pullsReady = enrichment?.pulls.status === 'ready';
  const pull = ticket.pr && pullsReady ? enrichment?.pulls.data.get(ticket.pr.number) : undefined;
  // Mirrored payload first, live workspace fallback (audit + job link).
  const { audit, jobId, live } = resolveTicketAudit(ticket, enrichment);
  const createdLine = ticketCreatedLine(ticket);
  const merge = useTicketMerge(ticket, { serverId, projectId, pull, pullsReady }, onMerged);
  // "Fix issues" from the audit chip's popover: after dispatch the workspace
  // flips the audit to 'fixing' — refetch the overview and (when loaded) the
  // enrichment so the chip follows.
  const fix = useTicketFix(ticket, serverId, projectId, () => {
    onMerged();
    enrichment?.retry();
  });
  // "Resolve conflicts in a job" from the merge-refusal chip — the same
  // actionable treatment the audit chip gives failing findings. The enriched
  // PR refines the head/base refs; unenriched, the overview's repoBranch is
  // the head and the server falls back to the project's default base.
  const resolve = useTicketResolveConflicts(
    ticket,
    { serverId, projectId, branch: pull?.headRef ?? ticket.pr?.repoBranch ?? null, baseBranch: pull?.baseRef },
    () => {
      onMerged();
      enrichment?.retry();
    },
  );
  // A resolve failure replaces the merge refusal in the same chip (the message
  // now carries the guidance); a successful dispatch collapses it to a note.
  const mergeIssue = resolve.message ?? merge.error;

  if (merge.merged) {
    return (
      <div className="px-4 py-3 text-sm text-purple-300 flex items-center gap-2">
        <GitPullRequest className="w-4 h-4" /> {ticket.title} — merged ✓
      </div>
    );
  }

  return (
    <div className={`flex items-center gap-3 px-4 py-3 transition-colors ${active ? 'bg-slate-700/60' : 'hover:bg-slate-700/40'}`}>
      <button onClick={onOpen} className="flex items-center gap-3 min-w-0 flex-1 text-left">
        <VoteTally upvotes={ticket.upvotes} downvotes={ticket.downvotes} />
        <span className="min-w-0">
          <span className="block text-sm text-slate-100 truncate">
            {ticket.title}
            {ticket.pr && <span className="text-slate-500"> #{ticket.pr.number}</span>}
            {pull?.isDraft && (
              <span className="ml-2 text-xs text-slate-400 border border-slate-600 rounded px-1 py-0.5">
                Draft
              </span>
            )}
          </span>
          <span className="block text-xs text-slate-400 truncate">
            <span className={ticket.status === 'in_progress' ? 'text-blue-300' : 'text-emerald-300'}>
              {ticketStatusLabel(ticket.status)}
            </span>
            {createdLine ? ` · ${createdLine}` : ''}
          </span>
        </span>
      </button>
      {jobId && <ViewJobButton serverId={serverId} projectId={projectId} jobId={jobId} />}
      <AuditChip audit={audit} live={live} fix={fix} onOpenTicket={onOpen} />
      {resolve.phase === 'started' ? (
        <span className="text-xs text-emerald-300 shrink-0" title="A job was reopened to rebase the branch and resolve its conflicts">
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
      {merge.available && (
        <MergeButton
          busy={merge.busy}
          disabled={pull?.isDraft === true}
          disabledReason={pull?.isDraft ? DRAFT_PR_MERGE_DISABLED_REASON : undefined}
          onMerge={(m) => void merge.run(m)}
        />
      )}
      <TicketActionsMenu ticket={ticket} serverId={serverId} onChanged={onRejected} />
    </div>
  );
}
