/**
 * The node inspector's form kit — the settings form look (crm-settings/
 * settingsForm), a step smaller for a side panel:
 *
 *   Field          a label over its control; an optional one-line hint
 *                  under it, and a "?" beside the label for anything longer.
 *   InspectorHint  that one quiet line, for a control without a Field.
 *   FIELD_*        the field looks (text, mono, multi-line).
 *   FieldSelect    a dropdown in the same look, with its own chevron.
 *   TAG            a small state chip beside a label ("Agent loop").
 */
import React from 'react';
import { ChevronDown } from 'lucide-react';
import { HelpTip } from '../../HelpTip';
import { INPUT_SM, INPUT_SM_MONO, TEXTAREA } from '../../settings/settingsForm';

export const FIELD_INPUT = `${INPUT_SM} w-full`;
export const FIELD_MONO = `${INPUT_SM_MONO} w-full`;
export const FIELD_TEXTAREA = `${TEXTAREA} w-full resize-y`;
export const FIELD_TEXTAREA_MONO = `${TEXTAREA} w-full resize-y font-mono !text-xs`;

/** A small chip beside a label; `accent` for a state worth noticing. */
export const tag = (accent?: boolean) =>
  `inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
    accent ? 'bg-amber-400/15 text-amber-300' : 'bg-slate-700/60 text-slate-300'
  }`;

export const InspectorHint: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <p className={`mt-1.5 text-xs text-slate-400 ${className ?? ''}`}>{children}</p>
);

export function Field({
  label,
  hint,
  help,
  aside,
  htmlFor,
  children,
}: {
  label: React.ReactNode;
  /** Under the control: one short line. */
  hint?: React.ReactNode;
  /** Behind a "?" beside the label: anything longer. */
  help?: React.ReactNode;
  /** Beside the label, e.g. a state chip. */
  aside?: React.ReactNode;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="mb-1.5 flex min-h-[20px] items-center gap-1.5">
        <label htmlFor={htmlFor} className="text-xs font-medium text-slate-300">{label}</label>
        {help && <HelpTip topic={typeof label === 'string' ? label : 'this field'}>{help}</HelpTip>}
        {aside && <span className="ml-auto flex items-center gap-1.5">{aside}</span>}
      </div>
      {children}
      {hint && <InspectorHint>{hint}</InspectorHint>}
    </div>
  );
}

/** A native dropdown in the field look, with its own chevron (the same in every browser and theme). */
export const FieldSelect: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = ({ className, children, ...props }) => (
  <span className={`relative block ${className ?? ''}`}>
    <select {...props} className={`${INPUT_SM} w-full appearance-none pr-8`}>
      {children}
    </select>
    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
  </span>
);
