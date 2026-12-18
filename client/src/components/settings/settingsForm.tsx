/**
 * The settings pages' form kit — what goes INSIDE a {@link SettingsSection}
 * card, so every settings form reads alike:
 *
 *   FormRow      the label on the left (with an optional one-line hint under
 *                it, or a "?" beside it), the control on the right; stacked
 *                on a phone.
 *   SwitchRow    an on/off: what it is on the left, the Switch on the right.
 *   UnitField    a whole number with its unit inside the field ("48  hours").
 *   FormActions  a form's buttons, lined up under the controls.
 *   INPUT/SELECT one field look (Select: the same, with its own chevron).
 *   OptionsMenu  a card's "⋯": its rare, destructive verbs.
 *   Said         the one line a write answers with (an error, or what it did).
 *   Disclosure   a quiet toggle that shows or hides what is rarely needed.
 */
import React, { useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, MoreHorizontal } from 'lucide-react';
import { HelpTip } from '../HelpTip';
import { Switch, useDismissOnOutsideClick } from '../users/crmControls';
import { NumberField } from './NumberField';

/** A field's frame; its height and width come from the caller. */
function field(opts: { mono?: boolean; invalid?: boolean } = {}): string {
  return [
    'rounded-lg border bg-slate-900 px-3 text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50',
    opts.invalid ? 'border-rose-400' : 'border-slate-600 focus:border-blue-300',
    // Code-ish values (URLs, slugs, claim names) in mono, a step smaller to sit level with prose.
    opts.mono ? 'font-mono text-xs' : 'text-sm',
  ].join(' ');
}

/** A text field. Width is the caller's (`w-56`, `w-full`). */
export const INPUT = `h-9 ${field()}`;

/** A full-width text field; `mono` for URLs and keys, `invalid` while it holds an error. */
export const inputClass = (opts: { mono?: boolean; invalid?: boolean } = {}): string => `h-9 w-full ${field(opts)}`;

/** A step smaller and sized by its caller — for a side panel's fields. */
export const INPUT_SM = `h-8 ${field()}`;
/** The same, in mono. */
export const INPUT_SM_MONO = `h-8 ${field({ mono: true })}`;

/** A native select, drawn like {@link INPUT}. */
export const SELECT = `${INPUT} pr-8 [color-scheme:dark]`;

/** A multi-line field. */
export const TEXTAREA =
  'rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50';

/** The label column: 10rem, then the gap. {@link FormActions} indents by both. */
const ROW = 'grid gap-x-6 gap-y-1.5 sm:grid-cols-[10rem_minmax(0,1fr)]';

export const FormRow: React.FC<{
  label: React.ReactNode;
  htmlFor?: string;
  /** Under the label, quiet: "Recipient’s own when known". One short line. */
  hint?: React.ReactNode;
  /** Under the control, quiet: what it does, when the label cannot say it. One short line. */
  note?: React.ReactNode;
  /** Beside the label, behind a "?": anything longer. */
  help?: React.ReactNode;
  /** The label's id — for a control a `<label>` cannot name (a radio group). */
  labelId?: string;
  /** Controls stack (a day-by-day editor) instead of flowing on one line. */
  stack?: boolean;
  testId?: string;
  className?: string;
  children: React.ReactNode;
}> = ({ label, htmlFor, hint, note, help, labelId, stack, testId, className, children }) => (
  <div className={`${ROW} ${className ?? ''}`} data-testid={testId}>
    {/* pt-2: the label's line sits level with an h-9 control's text. */}
    <div className="sm:pt-2">
      <div className="flex items-center gap-1.5">
        <label id={labelId} htmlFor={htmlFor} className="text-sm text-slate-200">{label}</label>
        {help && <HelpTip topic={typeof label === 'string' ? label : 'this setting'}>{help}</HelpTip>}
      </div>
      {hint && <p className="mt-0.5 text-xs text-slate-400">{hint}</p>}
    </div>
    <div className="min-w-0">
      <div className={stack ? 'space-y-3' : 'flex min-h-9 flex-wrap items-center gap-2'}>{children}</div>
      {note && <p className="mt-1.5 text-xs text-slate-400">{note}</p>}
    </div>
  </div>
);

/** A form's buttons, and what the last press answered, under the controls. */
export const FormActions: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex flex-wrap items-center gap-3 sm:pl-[11.5rem]">{children}</div>
);

/** What a write answered: its refusal (an alert) or, quietly, what it did. */
export const Said: React.FC<{ error?: string | null; ok?: React.ReactNode; testId?: string }> = ({ error, ok, testId }) =>
  error ? (
    <span className="text-xs text-rose-300" role="alert" data-testid={testId}>{error}</span>
  ) : ok ? (
    <span className="text-xs text-emerald-300" role="status" data-testid={testId}>{ok}</span>
  ) : null;

/** A card's "⋯": the verbs too rare (or too final) to sit on the card. */
export const OptionsMenu: React.FC<{
  label: string;
  items: readonly { label: string; danger?: boolean; onSelect: () => void }[];
}> = ({ label, items }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismissOnOutsideClick(ref, open, () => setOpen(false));
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-20 mt-1 min-w-[10rem] rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); item.onSelect(); }}
              className={`block w-full whitespace-nowrap px-3 py-1.5 text-left text-sm hover:bg-slate-700/60 ${item.danger ? 'text-rose-300' : 'text-slate-200'}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * A quiet toggle for what is rarely needed ("Edit matching", "Advanced"):
 * its label and a chevron that turns when open. The caller renders what it
 * shows, under `id` (`aria-controls`), only while `open`.
 */
export const Disclosure: React.FC<{
  label: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  /** The id of what it shows. */
  controls: string;
  testId?: string;
}> = ({ label, open, onToggle, controls, testId }) => (
  <button
    type="button"
    onClick={onToggle}
    aria-expanded={open}
    aria-controls={controls}
    data-testid={testId}
    className="-ml-1 inline-flex h-8 items-center gap-1 rounded-lg px-1 text-xs font-medium text-slate-400 transition-colors hover:text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300"
  >
    <ChevronRight className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} aria-hidden />
    {label}
  </button>
);

/** A quiet text button for a card's secondary verbs: "Replace key", "Disconnect". */
export const LinkButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { danger?: boolean }> = ({ danger, className, ...props }) => (
  <button
    type="button"
    {...props}
    className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
      danger ? 'text-rose-300 enabled:hover:bg-rose-500/10' : 'text-slate-300 enabled:hover:bg-slate-700/60 enabled:hover:text-slate-100'
    } ${className ?? ''}`}
  />
);

/** An on/off setting: what it is (and one plain line) on the left, the Switch on the right. */
export const SwitchRow: React.FC<{
  label: string;
  hint?: React.ReactNode;
  help?: React.ReactNode;
  on: boolean;
  disabled?: boolean;
  onToggle: (on: boolean) => void;
}> = ({ label, hint, help, on, disabled, onToggle }) => {
  const hintId = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <span className="flex items-center gap-1.5">
          <span className="text-sm text-slate-200">{label}</span>
          {help && <HelpTip topic={label}>{help}</HelpTip>}
        </span>
        {hint && <p id={hintId} className="mt-0.5 text-xs text-slate-400">{hint}</p>}
      </div>
      <span className="pt-0.5">
        <Switch on={on} disabled={disabled} label={label} describedBy={hint ? hintId : undefined} onToggle={() => onToggle(!on)} />
      </span>
    </div>
  );
};

/** Hides a number field's spin buttons — the unit sits where they would. */
const NO_SPINNER = '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

/** A whole-number setting with its unit inside the field, clamped on blur. */
export const UnitField: React.FC<{
  id?: string;
  unit?: string;
  min: number;
  max: number;
  value: number;
  onCommit: (n: number) => void;
  /** The field's accessible name when no FormRow label points at it. */
  label?: string;
}> = ({ id, unit, min, max, value, onCommit, label }) => (
  <span className="relative inline-flex w-32">
    <NumberField
      id={id}
      ariaLabel={label}
      min={min}
      max={max}
      value={value}
      onCommit={onCommit}
      className={`${inputClass()} ${NO_SPINNER} tabular-nums ${unit ? 'pr-16' : ''}`}
    />
    {unit && (
      <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-slate-400">{unit}</span>
    )}
  </span>
);

/** The same, for a raw text-backed number (an empty field means "none"). */
export const UNIT_INPUT = `${inputClass()} ${NO_SPINNER} tabular-nums pr-16`;

/** A dropdown in the field look, with its own chevron. */
export const Select: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = ({ className, children, ...props }) => (
  <span className={`relative block ${className ?? ''}`}>
    <select {...props} className={`${inputClass()} appearance-none pr-9`}>
      {children}
    </select>
    <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
  </span>
);
