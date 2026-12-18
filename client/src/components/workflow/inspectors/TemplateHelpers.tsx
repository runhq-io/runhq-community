import type { RefObject } from 'react';
import { useState } from 'react';
import { ChevronRight, ChevronDown } from 'lucide-react';

export interface TemplatePreset {
  label: string;
  value: string;
  hint: string;
}

export interface TemplateVariable {
  path: string;
  desc: string;
}

interface Props {
  value: string;
  onChange: (next: string) => void;
  inputRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  presets: ReadonlyArray<TemplatePreset>;
  variables: ReadonlyArray<TemplateVariable>;
  readOnly?: boolean;
}

// Collapsible "Presets & variables" affordance shared by inspector fields that
// accept `{{$job.foo}}` placeholders. Presets fully replace the field value;
// variables insert at the caret (or append) and auto-space at non-whitespace
// boundaries so shell tokenization stays intact for command-style inputs.
export function TemplateHelpers({
  value,
  onChange,
  inputRef,
  presets,
  variables,
  readOnly,
}: Props) {
  const [open, setOpen] = useState(false);

  const insertPlaceholder = (path: string) => {
    if (readOnly) return;
    const token = `{{${path}}}`;
    const el = inputRef.current;

    let nextValue: string;
    let nextCaret: number;
    if (el && document.activeElement === el) {
      const start = el.selectionStart ?? value.length;
      const end = el.selectionEnd ?? value.length;
      const needsLeadingSpace = start > 0 && !/\s/.test(value[start - 1] ?? ' ');
      const needsTrailingSpace = end < value.length && !/\s/.test(value[end] ?? ' ');
      const insert = `${needsLeadingSpace ? ' ' : ''}${token}${needsTrailingSpace ? ' ' : ''}`;
      nextValue = value.slice(0, start) + insert + value.slice(end);
      nextCaret = start + insert.length;
    } else {
      const sep = value.length === 0 || /\s$/.test(value) ? '' : ' ';
      nextValue = `${value}${sep}${token}`;
      nextCaret = nextValue.length;
    }

    onChange(nextValue);
    requestAnimationFrame(() => {
      const node = inputRef.current;
      if (node) {
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const applyPreset = (next: string) => {
    if (readOnly) return;
    onChange(next);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="mt-1.5 inline-flex items-center gap-1 text-xs text-slate-400 transition-colors hover:text-slate-200"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        Presets & variables
      </button>
      {open && (
        <div className="mt-2 space-y-3 rounded-lg border border-slate-700/70 bg-slate-900/60 p-3">
          {presets.length > 0 && (
            <section>
              <p className="mb-1.5 text-xs font-medium text-slate-400">Presets</p>
              <div className="flex flex-wrap gap-1.5">
                {presets.map(p => (
                  <button
                    key={p.label}
                    type="button"
                    title={`${p.hint}\n\n${p.value}`}
                    onClick={() => applyPreset(p.value)}
                    disabled={readOnly}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-600 bg-slate-800/60 px-2.5 font-mono text-xs text-slate-200 transition-colors hover:border-slate-500 hover:bg-slate-700/60 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    + {p.label}
                  </button>
                ))}
              </div>
            </section>
          )}

          <section>
            <p className="mb-1 text-xs font-medium text-slate-400">Variables <span className="font-normal text-slate-500">· click to insert</span></p>
            <ul className="-mx-1.5">
              {variables.map(v => (
                <li key={v.path}>
                  <button
                    type="button"
                    title={v.desc}
                    onClick={() => insertPlaceholder(v.path)}
                    disabled={readOnly}
                    className="group flex w-full items-baseline gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-slate-700/40 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <code className="shrink-0 font-mono text-xs text-blue-300 group-hover:text-blue-200">
                      {`{{${v.path}}}`}
                    </code>
                    <span className="truncate text-xs text-slate-400">{v.desc}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </>
  );
}
