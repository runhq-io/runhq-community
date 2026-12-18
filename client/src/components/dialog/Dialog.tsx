/**
 * The app's one dialog idiom — every modal that asks something of the user
 * (create a workspace, invite people, confirm a delete, verify it's you)
 * reads the same way:
 *
 *   header  the title, one quiet line saying what the dialog is for, and ✕
 *   body    the controls (the settings kit's fields: INPUT, Select, FormRow)
 *   footer  a secondary Cancel, then the ONE primary action on the right —
 *           rose ({@link DANGER_BUTTON}) when the action destroys something
 *
 * The same look as the task dialogs (TodoModalShell + CreateTodoPanel): the
 * page surface on a scrim, a 17px title, roomy text. Escape and a click on the
 * scrim close it (through the shared Escape stack, so only the TOPMOST overlay
 * answers); while `busy` (a request in flight) nothing dismisses it. Focus is
 * trapped inside and handed back to whatever opened it.
 *
 * {@link ConfirmDialog} is the short form: a question, a sentence, two buttons.
 */
import React, { useEffect, useId, useRef, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, X } from 'lucide-react';
import { pushEscape, popEscape } from '../TodoModalShell';
import { useFocusTrap } from '../useFocusTrap';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../users/crmControls';

export { PRIMARY_BUTTON, SECONDARY_BUTTON };

/** A destructive primary: Delete, Leave, Ban, Kill. */
export const DANGER_BUTTON =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-rose-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-rose-200 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400';

/** A quiet text action inside a dialog's body: "Use a recovery code", "Back". */
export const QUIET_LINK =
  'inline-flex items-center gap-1.5 text-xs text-slate-400 transition-colors hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-50';

/** The spinner a busy button shows in place of its icon. */
export const ButtonSpinner: React.FC = () => <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />;

const WIDTHS = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-2xl',
  wide: 'max-w-4xl',
} as const;

export type DialogSize = keyof typeof WIDTHS;

export interface DialogProps {
  title: React.ReactNode;
  /** One line under the title — what the dialog is for. Omit when the title says it. */
  purpose?: React.ReactNode;
  /** Before the title: a back arrow. */
  leading?: React.ReactNode;
  onClose: () => void;
  /** A request is in flight: ✕, Escape and the scrim do nothing. */
  busy?: boolean;
  /** False while the user must act before leaving (recovery codes not yet saved). */
  dismissible?: boolean;
  /** Why ✕ is disabled, as its tooltip. */
  lockedReason?: string;
  size?: DialogSize;
  /** Between the header and the body, full width: tabs, a mode picker. */
  toolbar?: React.ReactNode;
  /** The buttons, Cancel first and the primary last. */
  footer?: React.ReactNode;
  /** The footer's left side: an error or what just happened. */
  footerStart?: React.ReactNode;
  /** `alertdialog` for a confirmation that interrupts. */
  role?: 'dialog' | 'alertdialog';
  /** The body takes a fixed tall height (a list that scrolls by itself) instead of its content's. */
  fill?: boolean;
  /** The body has no padding of its own (a table edge to edge). */
  flush?: boolean;
  /** Renders the dialog as a form: Enter in a field submits. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  /** Stacking, for a dialog opened over another dialog or over a z-[100] host. */
  layer?: 'base' | 'raised' | 'top';
  testId?: string;
  children?: React.ReactNode;
}

const LAYERS = { base: 'z-50', raised: 'z-[60]', top: 'z-[100]' } as const;

export const Dialog: React.FC<DialogProps> = ({
  title,
  purpose,
  leading,
  onClose,
  busy = false,
  dismissible = true,
  lockedReason,
  size = 'md',
  toolbar,
  footer,
  footerStart,
  role = 'dialog',
  fill = false,
  flush = false,
  onSubmit,
  layer = 'base',
  testId,
  children,
}) => {
  const titleId = useId();
  const purposeId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  useFocusTrap(panelRef, true);

  // Where focus starts: what the dialog asks for — a field marked
  // `data-autofocus`, else its first field, else its first control (a list of
  // choices), else the footer's first button (Cancel, for a confirmation).
  // Never ✕, and never the toolbar's tabs.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const pick = (root: HTMLElement | null, selector: string) =>
      root ? Array.from(root.querySelectorAll<HTMLElement>(selector)).find((el) => !el.hasAttribute('disabled') && el.tabIndex >= 0) : undefined;
    const target =
      pick(panel, '[data-autofocus]') ??
      pick(bodyRef.current, 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, select') ??
      pick(bodyRef.current, 'button, a[href], input, [tabindex]') ??
      pick(footerRef.current, 'button');
    target?.focus({ preventScroll: true });
  }, []);

  // One Escape handler for the dialog's whole life, reading the live values.
  const canClose = !busy && dismissible;
  const live = useRef({ canClose, onClose });
  live.current = { canClose, onClose };
  useEffect(() => {
    const onEscape = () => { if (live.current.canClose) live.current.onClose(); };
    pushEscape(onEscape);
    return () => popEscape(onEscape);
  }, []);


  const dialog = (
    // Clicks stay inside: a portal's events still bubble through the React
    // tree, and the row or card that opened the dialog must not hear them.
    <div className={`fixed inset-0 ${LAYERS[layer]} flex items-center justify-center p-4`} onClick={(e) => e.stopPropagation()}>
      <div className="absolute inset-0 bg-black/50" aria-hidden onClick={() => { if (canClose) onClose(); }} />
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={purpose ? purposeId : undefined}
        tabIndex={-1}
        data-testid={testId}
        className={`text-roomy relative flex w-full ${WIDTHS[size]} ${fill ? 'h-[85vh]' : ''} max-h-[90vh] flex-col overflow-hidden rounded-xl border border-slate-700/70 bg-slate-900 shadow-2xl outline-none`}
      >
        <PanelBody onSubmit={onSubmit}>
          <header className="flex shrink-0 items-start gap-3 py-5 pl-6 pr-14">
            {leading}
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="break-words text-[17px] font-semibold leading-snug tracking-tight text-slate-100">{title}</h2>
              {purpose && <p id={purposeId} className="mt-0.5 text-sm text-slate-400">{purpose}</p>}
            </div>
          </header>
          {toolbar && <div className="shrink-0 px-6">{toolbar}</div>}
          {React.Children.toArray(children).length > 0 && (
            <div ref={bodyRef} className={`min-h-0 flex-1 overflow-y-auto ${flush ? '' : 'px-6 pb-6'} ${toolbar && !flush ? 'pt-5' : ''}`}>
              {children}
            </div>
          )}
          {(footer || footerStart) && (
            <footer ref={footerRef} className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-700/70 px-6 py-4">
              {footerStart && <div className="mr-auto min-w-0 flex-1">{footerStart}</div>}
              {footer}
            </footer>
          )}
        </PanelBody>
        {/* Last in the DOM: Tab reaches the dialog's own controls first. */}
        <button
          type="button"
          onClick={onClose}
          disabled={!canClose}
          aria-label="Close"
          title={!dismissible ? lockedReason : undefined}
          className="absolute right-4 top-4 rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
  // On the document's body, above every stacking context; inline when there is
  // no document (server-rendered markup).
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
};

/** The dialog's column — a form when it submits, so Enter in a field does. */
const PanelBody: React.FC<{ onSubmit?: (event: FormEvent<HTMLFormElement>) => void; children: React.ReactNode }> = ({ onSubmit, children }) =>
  onSubmit ? (
    <form className="flex min-h-0 flex-1 flex-col" noValidate onSubmit={(e) => { e.preventDefault(); onSubmit(e); }}>
      {children}
    </form>
  ) : (
    <div className="flex min-h-0 flex-1 flex-col">{children}</div>
  );

/** A failure inside a dialog, said once, where the user is looking. */
export const DialogError: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <p role="alert" className={`text-sm text-rose-300 ${className ?? ''}`}>{children}</p>
);

export type NoticeTone = 'warn' | 'bad' | 'good' | 'info';

const NOTICE_TONES: Record<NoticeTone, string> = {
  warn: 'border-amber-800/60 bg-amber-950/40 text-amber-200',
  bad: 'border-rose-800/60 bg-rose-950/40 text-rose-200',
  good: 'border-emerald-800/60 bg-emerald-950/40 text-emerald-200',
  info: 'border-slate-700/70 bg-slate-800/50 text-slate-300',
};

/** A boxed line that must not be missed: "This can't be undone", "Connected". */
export const Notice: React.FC<{
  tone: NoticeTone;
  icon?: React.ReactNode;
  role?: 'alert' | 'status' | 'note';
  testId?: string;
  children: React.ReactNode;
}> = ({ tone, icon, role, testId, children }) => (
  <div role={role} data-testid={testId} className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm ${NOTICE_TONES[tone]}`}>
    {icon && <span className="mt-0.5 shrink-0 [&>svg]:h-4 [&>svg]:w-4">{icon}</span>}
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

/** A field's label above it — for a dialog's one or two fields (FormRow is for longer forms). */
export const Field: React.FC<{
  label: React.ReactNode;
  htmlFor?: string;
  /** Under the field, quiet. One line. */
  note?: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, htmlFor, note, children }) => (
  <div>
    <label htmlFor={htmlFor} className="mb-1.5 block text-sm text-slate-200">{label}</label>
    {children}
    {note && <p className="mt-1.5 text-xs text-slate-400">{note}</p>}
  </div>
);

export interface ConfirmDialogProps {
  title: React.ReactNode;
  /** The one or two sentences that make the choice clear. */
  children?: React.ReactNode;
  confirmLabel: React.ReactNode;
  cancelLabel?: React.ReactNode;
  /** `danger` for a destructive confirm. */
  tone?: 'primary' | 'danger';
  /** A leading icon on the confirm button. */
  confirmIcon?: React.ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  disabled?: boolean;
  confirmRef?: React.Ref<HTMLButtonElement>;
  layer?: DialogProps['layer'];
  testId?: string;
}

/** "Delete this agent?" — a question, a sentence, Cancel and the answer. */
export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  title,
  children,
  confirmLabel,
  cancelLabel = 'Cancel',
  tone = 'primary',
  confirmIcon,
  onConfirm,
  onCancel,
  busy = false,
  disabled = false,
  confirmRef,
  layer,
  testId,
}) => (
  <Dialog
    title={title}
    onClose={onCancel}
    busy={busy}
    size="sm"
    role="alertdialog"
    layer={layer}
    testId={testId}
    footer={
      <>
        <button type="button" onClick={onCancel} disabled={busy} className={SECONDARY_BUTTON}>{cancelLabel}</button>
        <button
          type="button"
          ref={confirmRef}
          onClick={onConfirm}
          disabled={busy || disabled}
          className={tone === 'danger' ? DANGER_BUTTON : PRIMARY_BUTTON}
        >
          {busy ? <ButtonSpinner /> : confirmIcon}
          {confirmLabel}
        </button>
      </>
    }
  >
    {children && <div className="space-y-3 text-sm leading-relaxed text-slate-300">{children}</div>}
  </Dialog>
);

/**
 * The friction before an irreversible delete: the prompt ("Type Acme to
 * confirm") over a field the user must fill with the exact name.
 */
export const TypeToConfirm: React.FC<{
  prompt: React.ReactNode;
  /** The field's accessible name: "Project name". */
  label: string;
  expected: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}> = ({ prompt, label, expected, value, onChange, disabled }) => {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm text-slate-300 [&_strong]:font-semibold [&_strong]:text-slate-100">{prompt}</label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={expected}
        aria-label={label}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        className="h-9 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-rose-300 focus:outline-none disabled:opacity-50"
      />
    </div>
  );
};
