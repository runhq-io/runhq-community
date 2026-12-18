import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import { useDismissOnOutside, type DismissReason } from '../hooks/useDismissOnOutside';

/**
 * The job header's own controls — the task status, Open PR, this menu's [⋯]:
 * one height and one quiet outlined look, so the row reads as a single set
 * rather than a run of differently sized chips.
 */
export const HEADER_CONTROL =
  'inline-flex h-7 shrink-0 items-center rounded-lg border border-slate-700 text-[13px] transition-colors hover:border-slate-600 hover:bg-slate-800';

/**
 * One row of a header's [⋯] menu — the job header's, and the task modal's.
 *
 * Three shapes, because the header's secondary affordances are genuinely of
 * three kinds and flattening them would mean re-implementing (i.e. faking)
 * behaviour that already exists:
 *
 * - `action` — a plain one-shot command (refresh, navigate). The row IS the
 *   button, and running it closes the menu.
 * - `control` — a live control that owns its own state, popovers and
 *   dialogs (the PR-audit chip, the preview start/stop control). The row
 *   HOSTS the real component rather than a lookalike, so it keeps every
 *   behaviour it has anywhere else. Clicking inside such a row never closes
 *   the menu — the control decides what its own click means.
 * - `info` — a read-only reading (the job's API cost). Not focusable.
 */
export type JobHeaderMenuItem =
  | {
      kind: 'action';
      id: string;
      label: string;
      icon?: React.ReactNode;
      onClick: () => void;
      disabled?: boolean;
      /** Hover text; defaults to the label. */
      title?: string;
      /** `danger` for the destructive rows (Delete). */
      tone?: 'danger';
      /**
       * Leave the menu open after running — for a row whose result is its
       * own relabelling ("Copy link" → "Copied!"), which a closed menu hides.
       */
      keepOpen?: boolean;
    }
  | {
      kind: 'control';
      id: string;
      /** What the hosted control is about, e.g. "PR audit". */
      label: string;
      control: React.ReactNode;
    }
  | {
      kind: 'info';
      id: string;
      label: string;
      value: string;
      title?: string;
      /** Set the value in monospace (default) — for costs and branch names, not prose like an agent's name. */
      mono?: boolean;
    };

/**
 * Fixed width so {@link useAnchoredPopover} can place the panel before it has
 * been measured. Wide enough for a hosted control beside its label
 * ("Preview" + the preview chip) and for the longest action label
 * ("Refresh merge status").
 */
const MENU_WIDTH = 280;

/** What the keyboard can land on inside the panel. */
const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * The job header's [⋯] menu: everything that is not the task status or the
 * merge status. The task modal (TodoDetailPanel) mounts the same menu under
 * the same rule, so the two headers read alike.
 *
 * The header used to lay all of it out as chips — task status, branch,
 * refresh, audit, merge state, view task, preview — which on any pane
 * narrower than ~850px wrapped into a second (sometimes third) row and spent
 * a third of the job pane's height saying things nobody was reading. The two
 * decisions a job header exists for are "what is this task's status" and
 * "can this land"; those keep their chips. Everything else lives here, one
 * row of header again.
 *
 * The panel is portalled to <body> and fixed-positioned, like every other
 * popover in this header: the header is a `container-type: inline-size`
 * query container (see JobView's HEADER_QUERY_CONTAINER), which is a
 * containing block and a stacking context of its own, so an absolutely
 * positioned panel would be trapped under the panes below it.
 *
 * (That, and hosting live controls, is why this is not
 * `workflow/OverflowMenu`: that one is a list of plain actions positioned
 * `absolute` inside its own row, which is right where it lives and wrong
 * here — it would be clipped under the chat, and a press in a hosted
 * control's popover would dismiss it mid-click.)
 */
export const JobHeaderMenu: React.FC<{
  items: JobHeaderMenuItem[];
  /** Override the trigger's accessible name (default: "More job actions"). */
  ariaLabel?: string;
}> = ({ items, ariaLabel = 'More job actions' }) => {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, btnRef, panelRef, MENU_WIDTH, 'right');
  // Closing always hands focus back to the trigger: the panel is portalled to
  // <body>, so focus left inside it when it unmounts goes to <body> and the
  // keyboard user loses their place in the header.
  const close = useCallback(() => {
    setOpen(false);
    btnRef.current?.focus();
  }, []);
  // Escape came from the keyboard, so focus goes home with it; an outside
  // press must leave focus wherever the user just put it.
  const dismiss = useCallback(
    (reason: DismissReason) => (reason === 'escape' ? close() : setOpen(false)),
    [close],
  );
  // Stable across renders (both refs are), so the dismissal listener is
  // subscribed once per open rather than on every parent re-render — and the
  // header re-renders on every branch/PR poll.
  const insideRefs = useMemo(() => [btnRef, panelRef], []);
  // `ignoreOverlaysAbove`: a hosted control's own popover (the audit
  // chip's report, portalled to <body>) is painted ABOVE this panel. A press
  // in there is a press on a surface this menu opened, not a press outside
  // it — dismissing would unmount the control mid-press and the click would
  // never land. See useDismissOnOutside.
  useDismissOnOutside(open, insideRefs, dismiss, { ignoreOverlaysAbove: true });

  // Tab does not reach a panel portalled to the end of <body>, so opening the
  // menu moves focus into it — once per open (`pos` changes again whenever the
  // panel is re-measured, and re-focusing then would yank the keyboard back to
  // the first row), and only once it HAS a position: until then it is rendered
  // `visibility: hidden`, which cannot take focus.
  const focusedThisOpen = useRef(false);
  useEffect(() => {
    if (!open) { focusedThisOpen.current = false; return; }
    if (focusedThisOpen.current || !pos) return;
    focusedThisOpen.current = true;
    panelRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [open, pos]);

  // Nothing to put in it — no trigger either. A [⋯] that opens an empty panel
  // is worse than no [⋯].
  if (items.length === 0) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={ariaLabel}
        data-testid="job-header-menu-trigger"
        className={`${HEADER_CONTROL} w-7 justify-center ${open ? 'border-slate-600 bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-100'}`}
      >
        <MoreHorizontal className="w-4 h-4" />
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label={ariaLabel}
          data-testid="job-header-menu"
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            left: pos?.left ?? 0,
            width: MENU_WIDTH,
            // Rendered invisibly for one pre-paint frame so the hook can
            // measure the panel's height before placing it.
            visibility: pos ? undefined : 'hidden',
          }}
          className="z-50 rounded-xl border border-slate-700 bg-slate-800 shadow-xl py-1.5"
        >
          {items.map((item, i) => (
            <React.Fragment key={item.id}>
              {/* A rule wherever the kind changes: commands, live controls and
                  readings are three different things to a reader. */}
              {i > 0 && items[i - 1].kind !== item.kind && (
                <div className="my-1.5 border-t border-slate-700/70" aria-hidden />
              )}
              {item.kind === 'action' ? (
                <button
                  type="button"
                  disabled={item.disabled}
                  title={item.title ?? item.label}
                  onClick={() => { if (!item.keepOpen) close(); item.onClick(); }}
                  className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] text-left transition-colors ${
                    item.disabled
                      ? 'text-slate-500 cursor-not-allowed'
                      : item.tone === 'danger'
                        ? 'text-rose-300 hover:bg-slate-700/60'
                        : 'text-slate-200 hover:bg-slate-700/60 hover:text-slate-100'
                  }`}
                >
                  {item.icon && <span className="shrink-0 flex items-center text-slate-400">{item.icon}</span>}
                  <span className="min-w-0 truncate">{item.label}</span>
                </button>
              ) : item.kind === 'control' ? (
                <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                  <span className="text-[13px] text-slate-400 shrink-0">{item.label}</span>
                  {/* The real control, with everything it renders beside
                      itself (the preview's occupant pill, "Notify me", an
                      error) allowed to wrap rather than widen the panel. */}
                  <div className="min-w-0 flex flex-wrap items-center justify-end gap-1">
                    {item.control}
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 px-3 py-1.5" title={item.title}>
                  <span className="text-[13px] text-slate-400 shrink-0">{item.label}</span>
                  <span className={`text-[13px] text-slate-200 truncate ${item.mono === false ? '' : 'font-mono'}`}>{item.value}</span>
                </div>
              )}
            </React.Fragment>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
};

export default JobHeaderMenu;
