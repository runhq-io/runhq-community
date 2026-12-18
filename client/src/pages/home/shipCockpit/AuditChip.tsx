/**
 * Audit-state chip for cockpit ticket rows: auditing / passed / N issues /
 * error. Fed by the resolved audit (mirrored payload first, live workspace
 * fallback — see ticketAudit.ts).
 *
 * A completed FAILING audit makes the chip a button that opens a popover with
 * the findings and a "Fix issues" action — the same interaction as the job
 * session's PR chip (PrAuditChip). When the live workspace audit is loaded the
 * popover reuses PrAuditPreview (summary + top issues by severity); with only
 * the mirrored data (All-projects mode) it shows the summary + count, since
 * per-issue findings aren't mirrored. Absent audit renders nothing (a PR that
 * was never audited is the common case, not a warning). The popover is a
 * portal so the scrolling ticket list can't clip it.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Loader2, Send, ShieldAlert, ShieldCheck, ShieldX, Wrench } from 'lucide-react';
import type { ShipAudit } from '@/lib/shipOverview';
import { PrAuditPreview } from '@/components/github/PrAuditBadge';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import type { TicketAuditView } from './ticketAudit';
import type { TicketFix } from './useTicketFix';

interface Props {
  audit: ShipAudit | null | undefined;
  /** Live workspace audit (per-issue findings) when the enrichment has it. */
  live?: TicketAuditView['live'];
  /** Fix affordance; omit to render a read-only chip. */
  fix?: TicketFix;
  /** Open the ticket's detail pane ("View ticket →" in the popover). */
  onOpenTicket?: () => void;
}

const POPOVER_WIDTH = 272;

export function AuditChip({ audit, live, fix, onOpenTicket }: Props) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  // Anchor the portal popover below the chip, flipped above it when a below
  // placement would run off the bottom of the viewport.
  const pos = useAnchoredPopover(open, btnRef, popRef, POPOVER_WIDTH);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node) || popRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!audit) return null;
  if (audit.status === 'running') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-slate-400">
        <Loader2 className="w-3 h-3 animate-spin" /> auditing…
      </span>
    );
  }
  if (audit.status === 'fixing') {
    // 'fixing' means the findings were DISPATCHED to a coder, not that one is
    // running — and the cockpit is cross-workspace, so unlike the badges in the
    // workspace itself there is no live job here to check against (see
    // `auditFixActivity`). Report the handoff, which is the part this row can
    // actually vouch for, and leave the spinner to states that are genuinely
    // in flight.
    return (
      <span
        className="inline-flex items-center gap-1 text-xs text-slate-400"
        title="The audit findings were sent to the ticket's coder — the audit re-runs when it finishes."
      >
        <Send className="w-3 h-3" /> fix sent
      </span>
    );
  }
  if (audit.status === 'error') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-slate-500">
        <ShieldX className="w-3 h-3" /> audit failed
      </span>
    );
  }
  if (!(audit.verdict === 'fail' && audit.issueCount > 0)) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
        <ShieldCheck className="w-3 h-3" /> audit passed
      </span>
    );
  }

  // Completed + failing: the chip expands into the findings/fix popover.
  const label = `${audit.issueCount} issue${audit.issueCount === 1 ? '' : 's'}`;
  const fixing = fix?.phase === 'busy';
  // The live record carries the per-issue findings only when it is itself the
  // failing audit (it can lag or disagree with the mirror — then it must not
  // illustrate the mirror's verdict with the wrong findings).
  const liveFindings =
    live && live.status === 'completed' && live.verdict === 'fail' && live.issues.length > 0 ? live : null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={audit.summary ?? `Audit found ${label}`}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-xs text-amber-300 rounded px-1 -mx-1 transition-colors hover:bg-amber-500/10"
      >
        <ShieldAlert className="w-3 h-3" /> {label}
        <ChevronDown aria-hidden="true" className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && createPortal(
        <div
          ref={popRef}
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            left: pos?.left ?? 0,
            width: POPOVER_WIDTH,
            // Rendered invisibly for one pre-paint frame so the hook can
            // measure its height before choosing below vs. above the chip.
            visibility: pos ? undefined : 'hidden',
          }}
          className="z-50 rounded-md border border-slate-700 bg-slate-900 shadow-xl p-2"
        >
          {liveFindings ? (
            <PrAuditPreview
              audit={liveFindings}
              onOpen={() => {
                setOpen(false);
                onOpenTicket?.();
              }}
              onFix={fix ? () => void fix.run() : undefined}
              fixing={fixing}
            />
          ) : (
            <div className="space-y-1">
              {audit.summary && <p className="text-xs text-slate-400">{audit.summary}</p>}
              <p className="text-xs text-slate-300">
                Audit found {label}.
                {onOpenTicket == null ? '' : ' Open the ticket for the full report.'}
              </p>
              <div className="mt-1.5 flex items-center gap-2.5">
                {fix && (
                  <button
                    type="button"
                    onClick={() => void fix.run()}
                    disabled={fixing}
                    title="Reopen the ticket's coder and have it fix these findings"
                    className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded bg-amber-500/90 text-slate-950 hover:bg-amber-400 disabled:opacity-60 transition-colors"
                  >
                    {fixing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3" />}
                    {fixing ? 'Fixing…' : 'Fix issues'}
                  </button>
                )}
                {onOpenTicket && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onOpenTicket();
                    }}
                    className="text-xs text-amber-300 hover:text-amber-200"
                  >
                    View ticket →
                  </button>
                )}
              </div>
            </div>
          )}
          {fix?.phase === 'started' && (
            <div className="mt-2 pt-2 text-xs text-emerald-300 border-t border-slate-700">
              Fix started — the coder is on it.
            </div>
          )}
          {fix?.phase === 'error' && fix.message && (
            <div className="mt-2 pt-2 text-xs text-red-300 border-t border-slate-700">{fix.message}</div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
