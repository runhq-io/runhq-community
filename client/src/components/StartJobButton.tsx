/**
 * A task's Start job: one click starts the job on the coder New job would open
 * on — the person's last pick, else Claude Code on its default — and the
 * attached menu starts it on any other coder and model instead. Whatever a job
 * starts on becomes the person's next default (server: newJobCoders.ts), here
 * and in New job alike.
 *
 * The pick is named on the button itself, so a click never runs a coder the
 * person cannot see. Without a picker (a workspace that cannot answer) it is a
 * plain Start job on the default coder.
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Play } from 'lucide-react';
import type { NewJobCoderChoice, NewJobCoderOptions } from '@runhq/server-protocol';
import { coderModelChoices, encodeCoderPick, resolveCoderPick, useNewJobCoderOptions } from '@runhq/ui';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import { PRIMARY_BUTTON } from './users/crmControls';

const MENU_WIDTH = 272;

/** The pick as the button names it: the coder, and the model when one was picked. */
export function coderPickLabel(options: NewJobCoderOptions, pick: NewJobCoderChoice): string {
  const coder = options.coders.find((c) => c.kind === pick.kind);
  const label = coder?.label ?? (pick.kind === 'codex' ? 'Codex' : 'Claude Code');
  if (!pick.model) return label;
  const model = coder?.models.find((m) => m.value === pick.model);
  return `${label} · ${model?.displayName || pick.model}`;
}

export const StartJobButton: React.FC<{
  disabled: boolean;
  /** Why it is disabled — its tooltip. */
  blockReason: string | null;
  onStart: (coder: NewJobCoderChoice | undefined) => void;
}> = ({ disabled, blockReason, onStart }) => {
  const options = useNewJobCoderOptions();
  const pick = options ? resolveCoderPick(options, null) : null;
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, anchorRef, menuRef, MENU_WIDTH, 'right');

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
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

  const start = (coder: NewJobCoderChoice | undefined) => {
    setOpen(false);
    if (!disabled) onStart(coder);
  };

  if (!options || !pick) {
    return (
      <button type="button" onClick={() => start(undefined)} disabled={disabled} title={blockReason ?? undefined} className={PRIMARY_BUTTON} data-testid="task-start-job">
        <Play className="w-3.5 h-3.5" aria-hidden />
        Start job
      </button>
    );
  }

  const pickLabel = coderPickLabel(options, pick);
  const current = encodeCoderPick(pick);
  return (
    <div ref={anchorRef} className="inline-flex shrink-0">
      <button
        type="button"
        onClick={() => start(pick)}
        disabled={disabled}
        title={blockReason ?? `Start the job with ${pickLabel}`}
        className={`${PRIMARY_BUTTON} rounded-r-none pr-2.5`}
        data-testid="task-start-job"
      >
        <Play className="w-3.5 h-3.5" aria-hidden />
        Start job
      </button>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        title={blockReason ?? 'Start with another coder or model'}
        aria-label={`Coder: ${pickLabel}. Choose another`}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`${PRIMARY_BUTTON} max-w-[13rem] rounded-l-none border-l border-slate-950/20 px-2 font-medium`}
        data-testid="task-start-job-coder"
      >
        <span className="truncate">{pickLabel}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="Start job with"
          className="z-50 max-h-[min(28rem,70vh)] overflow-y-auto rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl"
          style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width: MENU_WIDTH, visibility: pos ? undefined : 'hidden' }}
        >
          {options.coders.map((coder) => (
            <div key={coder.kind} role="group" aria-label={coder.label}>
              <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                {coder.loggedIn ? coder.label : `${coder.label} · not signed in`}
              </div>
              {coderModelChoices(coder).map((m) => {
                const choice: NewJobCoderChoice = { kind: coder.kind, model: m.value === 'default' ? null : m.value };
                const selected = encodeCoderPick(choice) === current;
                const description = coder.models.find((x) => x.value === m.value)?.description;
                return (
                  <button
                    key={m.value}
                    type="button"
                    role="menuitem"
                    onClick={() => start(choice)}
                    className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-slate-700/60"
                    data-testid={`task-start-job-with-${encodeCoderPick(choice)}`}
                  >
                    <Check className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${selected ? 'text-blue-300' : 'invisible'}`} aria-hidden />
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-slate-200">{m.label}</span>
                      {description && <span className="block truncate text-[11px] text-slate-400">{description}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
};
