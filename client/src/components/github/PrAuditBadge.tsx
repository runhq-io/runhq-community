import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Loader, Shield, ShieldAlert, ShieldCheck, ShieldX, ChevronDown, Wrench } from 'lucide-react';
import type { PrAudit } from '@runhq/server-protocol';
import { topIssuesBySeverity } from './auditSeverity';
import { useAuditFixActivity, type AuditFixActivity } from './auditFixActivity';
import { auditFixDisplay } from './auditFixDisplay';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';
import { TerminalToolIcon } from '../icons/TerminalToolIcon';
import { PrAuditTerminalModal } from './PrAuditTerminalModal';

/**
 * Audit badge + detail modal for the Pull Requests tab.
 *
 * The badge summarizes the latest AI audit of a PR (running / passed /
 * N issues / error) and opens the modal with the full verdict. PRs without
 * an audit get a quiet "Audit" run button instead.
 */

/**
 * Single source of truth for how an audit (or an expected-but-not-started
 * auto-audit) reads as a badge: icon, label, colour, and tooltip. Shared by
 * the interactive Pull Requests tab badge and the compact status indicator on
 * the "PR #N" chips in the job / task views, so the two never drift.
 */
type AuditVisual = {
  Icon: typeof Shield;
  spin: boolean;
  pulse?: boolean;
  label: string;
  title: string;
  className: string;
  /**
   * Foreground colour alone, for surfaces with no room for the pill's border and
   * fill — the job-list row indicator ({@link PrAuditRowIcon}). Kept beside
   * `className` rather than parsed out of it so the two can never drift.
   */
  iconClass: string;
  labelHidden?: boolean;
  /** The review is running in a terminal the user can open and watch. */
  watchable?: boolean;
};

/**
 * A running audit always reads "Auditing…", whichever engine is doing it.
 *
 * A CLI engine (claude / codex) carries the review out in a real terminal and
 * publishes its session; the API engine is an HTTP call with nothing to show.
 * That difference is real, but it is a difference in what you can DO with the
 * badge, not in what the badge is reporting — the audit is equally underway
 * either way. So the affordances differ (the watchable pill is a button, gains
 * a terminal glyph, and says what the click does in its tooltip) while the
 * label stays identical, rather than making the same state read as two
 * different things depending on a setting most users never touch.
 *
 * Shared because `PrAuditBadge` renders the running state itself instead of
 * going through `auditVisual`, and the two must never disagree.
 */
const RUNNING_LABEL = 'Auditing…';
const runningTitle = (watchable: boolean): string =>
  watchable ? 'The reviewer is running in a terminal — click to watch it work' : 'AI audit in progress';

/**
 * The fix-round states as a badge visual. All of the substance — the words, the
 * glyph, the emphasis, and the reasoning for reporting a handoff rather than
 * claiming progress — lives in {@link auditFixDisplay}, shared with the diff
 * view; this is only the adaptation to {@link AuditVisual}.
 */
const fixingVisual = (n: number, activity: AuditFixActivity): AuditVisual => {
  const d = auditFixDisplay(n, activity);
  return {
    Icon: d.Icon, spin: d.spin, label: d.label, title: d.detail,
    className: d.className, iconClass: d.iconClass,
  };
};

const auditVisual = (
  audit: PrAudit | undefined,
  pending: boolean,
  /**
   * Defaults to 'dispatched' — the reading that claims nothing — so a caller
   * that has no job store to consult degrades to the honest handoff wording
   * rather than to a spinner it cannot justify.
   */
  fixActivity: AuditFixActivity = 'dispatched',
): AuditVisual | null => {
  if (!audit) {
    // No audit row yet and a job on this PR's branch is still on its way to the
    // completion that triggers one — see `isAutoAuditPending`, which owns this
    // condition. The pulse is a promise that a review is coming, so it must only
    // run when one actually is.
    if (pending) {
      return {
        Icon: Shield,
        spin: false,
        pulse: true,
        label: 'Auto-audit',
        title: 'Auto-audit is enabled — the AI review runs when the agent finishes',
        className: 'border-blue-500/30 bg-blue-500/10 text-blue-300',
        iconClass: 'text-blue-300',
      };
    }
    return null;
  }
  if (audit.status === 'running') {
    const watchable = !!audit.terminalSessionId;
    return {
      Icon: Loader,
      spin: true,
      watchable,
      label: RUNNING_LABEL,
      title: runningTitle(watchable),
      className: 'border-blue-500/30 bg-blue-500/10 text-blue-300',
      iconClass: 'text-blue-300',
    };
  }
  if (audit.status === 'fixing') {
    return fixingVisual(audit.issues.length, fixActivity);
  }
  if (audit.status === 'error') {
    return {
      Icon: ShieldX, spin: false, label: 'Audit error', title: audit.error ?? 'Audit failed',
      className: 'border-slate-600 bg-slate-700/40 text-slate-300',
      iconClass: 'text-slate-300',
    };
  }
  if (audit.verdict === 'fail') {
    const n = audit.issues.length;
    return {
      Icon: ShieldAlert, spin: false, label: `${n} issue${n === 1 ? '' : 's'}`,
      title: audit.summary ?? `Audit found ${n} issue${n === 1 ? '' : 's'}`,
      className: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
      iconClass: 'text-amber-300',
    };
  }
  return {
    // Passed audits read fine from the shield-check icon alone — hide the label
    // so the pill stays compact (the full text lives in the tooltip).
    Icon: ShieldCheck, spin: false, label: 'Audit passed', title: audit.summary ?? 'Audit passed',
    className: 'border-green-500/30 bg-green-500/10 text-green-300', iconClass: 'text-green-300', labelHidden: true,
  };
};

/**
 * Compact, read-only audit indicator for the "PR #N" chips in the job and
 * task views. Shows the same states as the Pull Requests tab badge but as a
 * small inline pill (label hidden on narrow widths); clicking through to the
 * Pull Requests tab is handled by the surrounding chip. Renders nothing when
 * there is no audit and none is pending.
 */
/**
 * Size scale for the audit pill. `sm` (default) is the compact form used in the
 * dense Pull Requests tab toolbar; `md` matches the taller `text-xs`/`py-1`
 * chips in the job-header and task-panel action rows so the pill lines up with
 * the branch / PR / Merge controls around it instead of reading a size smaller.
 */
export type PrAuditSize = 'sm' | 'md';
const auditSizeClass = (size: PrAuditSize): string =>
  size === 'md' ? 'text-xs px-1.5 py-1' : 'text-[10px] px-1.5 py-0.5';

/**
 * The "a review is coming" pulse, suppressed under `prefers-reduced-motion`.
 *
 * The blue pill still carries the state on its own (colour + tooltip), so
 * dropping the animation loses emphasis, not information — exactly the trade the
 * reduced-motion setting is asking for. The `Loader` spin is deliberately NOT
 * suppressed: it reports live progress ("Auditing…", "Fixing…") rather than
 * decorating a static state, and freezing it would read as a hung request.
 */
const pulseClass = (v: AuditVisual, reducedMotion: boolean): string =>
  v.pulse && !reducedMotion ? 'animate-pulse' : '';

/**
 * Owns the "watch this audit in a terminal" affordance for whichever badge is
 * rendering the running state.
 *
 * The modal lives HERE rather than in each consumer because the badge is drawn
 * in four different places (Pull Requests tab, job header, task panel, and the
 * chip's popover host) that share nothing but this component. Threading an
 * `onOpenAuditTerminal` prop through all of them would make every caller
 * re-implement the same modal wiring, and any caller that forgot would silently
 * render a dead badge.
 *
 * `open` is null unless the audit is running AND carries a session, which is
 * the same condition `auditVisual` marks `watchable` — so a pill that offers
 * the click always has something to open.
 */
function useAuditTerminal(audit: PrAudit | undefined): {
  open: (() => void) | null;
  modal: React.ReactNode;
} {
  const [showing, setShowing] = useState(false);
  const sessionId = audit?.status === 'running' ? audit.terminalSessionId ?? null : null;

  // The session dies with the CLI process, which is the same instant the audit
  // stops being 'running'. Closing on our own rather than leaving a modal bound
  // to a dead session id — which would sit there showing a "session not found"
  // terminal — is what makes the verdict land as the natural end of watching.
  useEffect(() => {
    if (!sessionId) setShowing(false);
  }, [sessionId]);

  useEffect(() => {
    if (!showing) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowing(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [showing]);

  return {
    open: sessionId ? () => setShowing(true) : null,
    modal: showing && sessionId && audit
      ? createPortal(
          <PrAuditTerminalModal
            prNumber={audit.prNumber}
            sessionId={sessionId}
            engineLabel={audit.model}
            onClose={() => setShowing(false)}
          />,
          document.body,
        )
      : null,
  };
}

/**
 * Icon-only audit indicator for a dense list row (the sidebar's job list).
 *
 * Same states, same icons, same colours and same tooltip text as every other
 * audit badge — it IS `auditVisual` — with the pill's border/fill and label
 * dropped, because a sidebar row has room for a glyph and nothing more. The
 * label is not lost: `title` carries it, and clicking the row opens the job
 * whose header shows the full pill.
 *
 * Deliberately not interactive: the row itself is the link, and a nested button
 * would swallow the click that opens the job.
 */
export const PrAuditRowIcon: React.FC<{
  audit: PrAudit | undefined;
  pending?: boolean;
  /**
   * Resolved by the row, which reads it once for both this glyph and the tooltip
   * wrapped around it ({@link prAuditRowTooltip}) — two derivations of "is that
   * fix round actually running?" is how an icon ends up contradicting its own
   * words. Taken as a prop rather than read here for the same reason it is not
   * read twice: one subscription per row, not two.
   */
  fixActivity?: AuditFixActivity;
}> = ({ audit, pending = false, fixActivity = 'dispatched' }) => {
  const v = auditVisual(audit, pending, fixActivity);
  const still = usePrefersReducedMotion();
  if (!v) return null;
  return (
    <v.Icon
      role="img"
      aria-label={v.label}
      className={`shrink-0 w-3.5 h-3.5 ${v.iconClass} ${v.spin ? 'animate-spin' : ''} ${pulseClass(v, still)}`}
    />
  );
};

/**
 * The tooltip content {@link PrAuditRowIcon} carries, exported so a row that
 * hosts the icon inside its own tooltip primitive (rather than a native `title`)
 * shows exactly the same words in the same colours as the pill everywhere else.
 * Null when there is nothing to report.
 */
export const prAuditRowTooltip = (
  audit: PrAudit | undefined,
  pending = false,
  fixActivity: AuditFixActivity = 'dispatched',
): { label: string; title: string; badgeClass: string } | null => {
  const v = auditVisual(audit, pending, fixActivity);
  return v ? { label: v.label, title: v.title, badgeClass: v.className } : null;
};

export const PrAuditStatus: React.FC<{ audit: PrAudit | undefined; pending?: boolean; size?: PrAuditSize }> = ({ audit, pending = false, size = 'sm' }) => {
  const fixActivity = useAuditFixActivity(audit);
  const v = auditVisual(audit, pending, fixActivity);
  const still = usePrefersReducedMotion();
  const terminal = useAuditTerminal(audit);
  if (!v) return null;
  const shape = `flex items-center gap-1 ${auditSizeClass(size)} rounded border shrink-0 ${v.className} ${pulseClass(v, still)}`;
  const face = (
    <>
      {/* The label is dropped below `sm` (and always, for a passed audit), which
          leaves the glyph carrying the state alone — and a `title` reaches
          neither a touch user nor a screen reader. Naming the icon puts the
          state in the accessibility tree at every width. It matters more since
          the resting fix states are a send arrow rather than a spinner: "not
          running" is not something an unlabelled glyph conveys. */}
      <v.Icon role="img" aria-label={v.label} className={`w-3 h-3 ${v.spin ? 'animate-spin' : ''}`} />
      {!v.labelHidden && <span aria-hidden="true" className="hidden sm:inline">{v.label}</span>}
    </>
  );

  // A watchable review turns this otherwise read-only indicator into a button —
  // this is the pill the job header and task panel render, i.e. the one in the
  // screenshot that had nothing to click.
  if (v.watchable && terminal.open) {
    return (
      <>
        <button
          type="button"
          onClick={terminal.open}
          title={v.title}
          className={`${shape} transition-[filter] hover:brightness-110`}
        >
          {face}
          <TerminalToolIcon aria-hidden="true" className="w-3 h-3" />
        </button>
        {terminal.modal}
      </>
    );
  }

  return (
    <span title={v.title} className={shape}>
      {face}
    </span>
  );
};

const SEVERITY_DOT: Record<string, string> = {
  critical: 'text-red-400',
  major: 'text-amber-400',
  minor: 'text-slate-400',
};

/**
 * Compact result-preview shown beneath the "PR #N" chip in the job and task
 * views. A failing audit shows the summary plus the top-3 issues by severity,
 * with a "+N more" link into the Pull Requests tab; a passed audit shows just
 * the verdict + summary (the summary IS the result — there are no issues to
 * list and nothing further to view). Renders nothing unless the audit completed.
 */
export const PrAuditPreview: React.FC<{
  audit: PrAudit;
  onOpen: () => void;
  /**
   * Dispatch the coder to fix these findings, in place — omit to hide the
   * button (e.g. a server without job dispatch). Lets the user act on the audit
   * straight from the job/task chip instead of routing through the PR tab.
   * Ignored on a passed audit — there is nothing to fix.
   */
  onFix?: () => void;
  /** A fix dispatch is in flight — shows a spinner on the button. */
  fixing?: boolean;
}> = ({ audit, onOpen, onFix, fixing }) => {
  if (audit.status !== 'completed') return null;
  if (audit.verdict === 'pass') {
    // The verdict + summary is the whole result — no onward "View audit" link
    // and no fix affordance; the popover answers the question in place.
    return (
      <div className="space-y-1">
        <p className="flex items-center gap-1.5 text-[11px] font-medium text-green-300">
          <ShieldCheck className="w-3 h-3 shrink-0" /> Audit passed
        </p>
        {audit.summary && <p className="text-[11px] text-slate-400">{audit.summary}</p>}
      </div>
    );
  }
  if (audit.verdict !== 'fail' || audit.issues.length === 0) return null;
  const { shown, remainder } = topIssuesBySeverity(audit.issues);
  return (
    <div className="space-y-1">
      {audit.summary && <p className="text-[11px] text-slate-400 line-clamp-2">{audit.summary}</p>}
      <ul className="mt-1 space-y-0.5">
        {shown.map((issue, i) => (
          <li key={i} className="flex items-center gap-1.5 text-[11px] min-w-0">
            <span className={`uppercase text-[9px] tracking-wide shrink-0 ${SEVERITY_DOT[issue.severity] ?? SEVERITY_DOT.minor}`}>
              {issue.severity}
            </span>
            <span className="text-slate-300 truncate">{issue.title}</span>
            {issue.file && <span className="font-mono text-slate-500 truncate">{issue.file}</span>}
          </li>
        ))}
      </ul>
      <div className="mt-1.5 flex items-center gap-2.5">
        {onFix && (
          <button
            type="button"
            onClick={onFix}
            disabled={fixing}
            title="Reopen the job and have the agent fix these findings"
            className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded bg-amber-500/90 text-slate-950 hover:bg-amber-400 disabled:opacity-60 disabled:hover:bg-amber-500/90 transition-colors"
          >
            {fixing ? <Loader className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3" />}
            {fixing ? 'Fixing…' : 'Fix issues'}
          </button>
        )}
        <button
          type="button"
          onClick={onOpen}
          className="text-[11px] text-amber-300 hover:text-amber-200"
        >
          {remainder > 0 ? `+${remainder} more` : 'View audit →'}
        </button>
      </div>
    </div>
  );
};

const POPOVER_WIDTH = 272;

/**
 * Audit pill for the "PR #N" chip in the job/task toolbars. For a COMPLETED
 * audit the pill becomes a button that opens a result popover anchored beneath
 * it — those toolbars are a single row, so the result reveals in a floating
 * card instead of pushing the row taller. Failing audits show the summary +
 * top-3 issues + "View audit"; passed audits show the verdict + summary (the
 * PR page's badge already opens the report on click — this gives the job/task
 * chips the same affordance). For running / error / pending it is the same
 * compact, non-interactive pill as before (delegates to PrAuditStatus).
 */
export const PrAuditChip: React.FC<{
  audit: PrAudit | undefined;
  pending?: boolean;
  /** Navigate to the PR's diff in the Pull Requests tab (full audit surface). */
  onOpen: () => void;
  /**
   * Dispatch the coder to fix the findings from the popover, without leaving
   * the current view. Omit to hide the button (falls back to "View audit →"
   * only) — e.g. a server without job dispatch.
   */
  onFix?: () => void;
  /** A fix dispatch is in flight — shows a spinner on the popover button. */
  fixing?: boolean;
  /** Pill scale — `md` aligns with the taller chips in header/action rows. */
  size?: PrAuditSize;
}> = ({ audit, pending = false, onOpen, onFix, fixing, size = 'sm' }) => {
  const fixActivity = useAuditFixActivity(audit);
  const v = auditVisual(audit, pending, fixActivity);
  // What PrAuditPreview can render — a completed verdict: failing findings or
  // the pass summary. Anything else stays the read-only status pill.
  const expandable =
    !!audit &&
    audit.status === 'completed' &&
    (audit.verdict === 'pass' || (audit.verdict === 'fail' && audit.issues.length > 0));
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  // Anchor the portal popover below the pill, clamped inside the viewport so a
  // right-aligned pill (TodoDetailPanel) doesn't overflow off-screen and a
  // pill near the bottom of the viewport flips the popover above itself.
  const pos = useAnchoredPopover(open, btnRef, popRef, POPOVER_WIDTH);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node) || popRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!v) return null;
  // Nothing to expand → the existing compact, read-only pill.
  if (!expandable) return <PrAuditStatus audit={audit} pending={pending} size={size} />;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={v.title}
        aria-expanded={open}
        className={`flex items-center gap-1 ${auditSizeClass(size)} rounded border shrink-0 transition-[filter] hover:brightness-110 ${v.className}`}
      >
        <v.Icon className="w-3 h-3" />
        {!v.labelHidden && <span className="hidden sm:inline">{v.label}</span>}
        <ChevronDown aria-hidden="true" className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && audit && createPortal(
        <div
          ref={popRef}
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            left: pos?.left ?? 0,
            width: POPOVER_WIDTH,
            // Rendered invisibly for one pre-paint frame so the hook can
            // measure its height before choosing below vs. above the pill.
            visibility: pos ? undefined : 'hidden',
          }}
          className="z-50 rounded-md border border-slate-700 bg-slate-900 shadow-xl p-2"
        >
          <PrAuditPreview
            audit={audit}
            onOpen={() => { setOpen(false); onOpen(); }}
            onFix={onFix ? () => { setOpen(false); onFix(); } : undefined}
            fixing={fixing}
          />
        </div>,
        document.body,
      )}
    </>
  );
};

export const PrAuditBadge: React.FC<{
  audit: PrAudit | undefined;
  /** Toggle the audit report panel (only meaningful when an audit exists). */
  onOpen: () => void;
  /**
   * Whether the report panel this badge toggles is currently open. When set on a
   * completed/fixing audit the badge shows a chevron that rotates open, so it
   * reads as the control that reveals the report. Omit where there is no panel.
   */
  expanded?: boolean;
  /** Start a first audit — rendered as the badge when none exists yet. Omit to hide. */
  onRun?: () => void;
  unavailableReason?: string;
  starting?: boolean;
  /**
   * An auto-audit is genuinely on its way for this PR — a job on its branch is
   * still working toward the completion that triggers one. Computed by
   * {@link isAutoAuditPending}; do NOT pass "auto-audit is enabled", which is a
   * different (and much weaker) claim and leaves the badge pulsing at PRs that
   * will never be reviewed.
   */
  autoAuditPending?: boolean;
}> = ({ audit, onOpen, expanded, onRun, unavailableReason, starting, autoAuditPending }) => {
  const still = usePrefersReducedMotion();
  const terminal = useAuditTerminal(audit);
  const fixActivity = useAuditFixActivity(audit);
  if (!audit) {
    if (!onRun) {
      if (!unavailableReason) return null;
      return (
        <button
          type="button"
          disabled
          title={unavailableReason}
          className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-slate-700 text-slate-500 disabled:opacity-70 transition-colors shrink-0"
        >
          <Shield className="w-3 h-3" /> Audit unavailable
        </button>
      );
    }
    // A review really is coming (the branch's agent is still working toward the
    // completion that fires it): show a pending affordance, still clickable to
    // run one immediately, so it never looks like nothing is happening.
    //
    // `starting` keeps the SAME blue pill and swaps the pulse for a spinner
    // rather than falling through to the grey manual button below — dropping to
    // grey and back to blue made clicking the badge flash three colours.
    if (autoAuditPending) {
      return (
        <button
          type="button"
          disabled={starting}
          onClick={onRun}
          title="Auto-audit is enabled — the AI review runs when the agent finishes. Click to run it now."
          className={`flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-blue-500/30 bg-blue-500/10 text-blue-300 hover:bg-blue-500/20 transition-colors shrink-0 ${starting || still ? '' : 'animate-pulse'}`}
        >
          {starting ? <Loader className="w-3 h-3 animate-spin" /> : <Shield className="w-3 h-3" />} Auto-audit
        </button>
      );
    }
    return (
      <button
        type="button"
        disabled={starting}
        onClick={onRun}
        title="Run an AI audit of this pull request"
        className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-slate-700 text-slate-400 hover:text-slate-200 hover:border-slate-500 disabled:opacity-50 transition-colors shrink-0"
      >
        {starting ? <Loader className="w-3 h-3 animate-spin" /> : <Shield className="w-3 h-3" />} Audit
      </button>
    );
  }

  if (audit.status === 'running') {
    // Watchable (a coder CLI is reviewing in a terminal) → the badge opens that
    // terminal, which is the only thing there is to see while a review runs.
    // Otherwise it keeps toggling the report panel as before.
    const watchable = !!terminal.open;
    return (
      <>
        <button
          type="button"
          onClick={terminal.open ?? onOpen}
          title={runningTitle(watchable)}
          className={`flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-blue-500/30 bg-blue-500/10 text-blue-300 shrink-0 ${watchable ? 'hover:bg-blue-500/20 transition-colors' : ''}`}
        >
          <Loader className="w-3 h-3 animate-spin" /> {RUNNING_LABEL}
          {watchable && <TerminalToolIcon aria-hidden="true" className="w-3 h-3" />}
        </button>
        {terminal.modal}
      </>
    );
  }

  if (audit.status === 'fixing') {
    // Same words, icon and colours as every other surface — this branch exists
    // only because the PR tab's badge is a button with a chevron, not because
    // the state it reports is any different. See {@link fixingVisual}.
    const v = fixingVisual(audit.issues.length, fixActivity);
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-expanded={expanded}
        title={v.title}
        className={`flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border hover:brightness-110 shrink-0 ${v.className}`}
      >
        <v.Icon className={`w-3 h-3 ${v.spin ? 'animate-spin' : ''}`} /> {v.label}
        {expanded !== undefined && (
          <ChevronDown aria-hidden="true" className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        )}
      </button>
    );
  }

  if (audit.status === 'error') {
    return (
      <button
        type="button"
        onClick={onOpen}
        title={audit.error ?? 'Audit failed'}
        className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-slate-600 bg-slate-700/40 text-slate-300 hover:text-white shrink-0"
      >
        <ShieldX className="w-3 h-3" /> Audit error
      </button>
    );
  }

  const failed = audit.verdict === 'fail';
  const issueCount = audit.issues.length;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-expanded={expanded}
      title={audit.summary ?? (failed ? undefined : 'Audit passed')}
      className={`flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border shrink-0 transition-colors ${
        failed
          ? 'border-amber-500/30 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
          : 'border-green-500/30 bg-green-500/10 text-green-300 hover:bg-green-500/20'
      }`}
    >
      {failed ? <ShieldAlert className="w-3 h-3" /> : <ShieldCheck className="w-3 h-3" />}
      {/* Passed audits show the shield-check icon only; the summary is in the tooltip. */}
      {failed ? `Audit: ${issueCount} issue${issueCount === 1 ? '' : 's'}` : null}
      {expanded !== undefined && (
        <ChevronDown aria-hidden="true" className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      )}
    </button>
  );
};

