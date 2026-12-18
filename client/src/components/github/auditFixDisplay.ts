import { Loader, Send } from 'lucide-react';
import type { AuditFixActivity } from './auditFixActivity';

/**
 * How a dispatched fix round reads — words, glyph and colours — given whether
 * anything is actually running it.
 *
 * `pr_audits.status === 'fixing'` means the findings were HANDED to a coder,
 * and that alone. It used to render everywhere as a spinning "Fixing…", which
 * asserts live work the row cannot vouch for: a user can stop their coder
 * session and the durable flag never moves. So the label now reports the
 * handoff (the fact we own) and upgrades to the progress claim only when a live
 * job backs it — see {@link AuditFixActivity}, which is that evidence.
 *
 * Every state stays in the same amber family: the difference between "being
 * worked on" and "waiting to be" is a difference in confidence, not a change of
 * subject, and re-colouring would make the badge flicker between two identities
 * each time the agent pauses. Only the emphasis moves — a state with nothing
 * happening in it is muted, and does not spin.
 *
 * Kept out of `PrAuditBadge` so the diff view can share it without pulling that
 * module's audit-terminal modal (xterm + WebGL) into its graph.
 */
export interface AuditFixDisplay {
  /** Compact pill label — PR tab badge, job header, task panel, sidebar row. */
  label: string;
  /** Short heading for a panel with room for the finding count (the diff view). */
  headline: string;
  /**
   * Self-contained sentence: what has happened, and what happens — or what the
   * user can do — next. Used verbatim as the pill's tooltip, so it must stand
   * alone rather than continue the label.
   */
  detail: string;
  /** `typeof Send` rather than lucide's `LucideIcon`, which 0.294 does not export. */
  Icon: typeof Send;
  spin: boolean;
  /** Pill border + fill + text. */
  className: string;
  /** Foreground alone, for surfaces that show the glyph without the pill. */
  iconClass: string;
}

const LIVE = {
  className: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  iconClass: 'text-amber-300',
} as const;
const RESTING = {
  className: 'border-amber-500/20 bg-amber-500/5 text-amber-300/80',
  iconClass: 'text-amber-300/80',
} as const;

const findings = (n: number): string => `${n} audit finding${n === 1 ? '' : 's'}`;

export function auditFixDisplay(n: number, activity: AuditFixActivity): AuditFixDisplay {
  switch (activity) {
    case 'working':
      return {
        label: 'Fixing…',
        headline: `Fixing ${findings(n)}…`,
        detail: `The agent is working on ${findings(n)} — the audit re-runs when it finishes.`,
        Icon: Loader, spin: true, ...LIVE,
      };
    case 'stopped':
      return {
        label: 'Fix sent',
        headline: `${findings(n)} sent for fix`,
        detail: `${findings(n)} sent to the agent — its session isn't running right now. Reply in the job to continue.`,
        Icon: Send, spin: false, ...RESTING,
      };
    default:
      return {
        label: 'Fix sent',
        headline: `${findings(n)} sent for fix`,
        detail: `${findings(n)} sent to the agent — the audit re-runs when it finishes.`,
        Icon: Send, spin: false, ...RESTING,
      };
  }
}
