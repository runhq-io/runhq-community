/**
 * The composer's small popover menus (attach, permission mode, model/effort).
 *
 * One component so the three read as one family: a muted trigger, a dark
 * panel above it, rows with an optional hint, a check on the current choice.
 * Opens upward because the composer sits at the bottom of the pane.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';

export interface ComposerMenuItem {
  key: string;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  selected?: boolean;
  disabled?: boolean;
  /** Styled as a warning. */
  danger?: boolean;
  /** Selecting does not close the menu (a two-step confirmation). */
  keepOpen?: boolean;
  onSelect: () => void;
}

export interface ComposerMenuSection {
  title: string;
  note?: string;
  items: ComposerMenuItem[];
}

export interface ComposerMenuProps {
  trigger: React.ReactNode;
  items?: ComposerMenuItem[];
  sections?: ComposerMenuSection[];
  align: 'left' | 'right';
  disabled?: boolean;
  onClose?: () => void;
  /**
   * The trigger gives width when its row runs short of it. The row holds
   * fixed buttons (Attach, Dictate, Send) and labelled chips; when the pane
   * is narrower than all of them, something must give or the last item —
   * Send — is drawn past the edge of the screen. A yielding trigger's label
   * must `truncate`: the ellipsis is what the reader loses. Off (the default)
   * for an icon button, which has no label to give.
   *
   * Yielding chips share a shortfall in proportion to their width, so two of
   * them truncate together. There is no "this one first": flex-shrink weights
   * leak a fraction of a pixel to the lighter chip, and an ellipsis fires on
   * any fraction — a 100:1 weight put "Fa…" on a chip that had lost 0.16px.
   * Keep a chip whole by not yielding it, or by not showing it at that width.
   */
  yields?: boolean;
  /** Classes for the trigger's box in the row — where a chip is shown, and when. */
  className?: string;
}

export const ComposerMenu: React.FC<ComposerMenuProps> = ({ trigger, items, sections, align, disabled, onClose, yields = false, className = '' }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    onClose?.();
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const groups: ComposerMenuSection[] = sections ?? [{ title: '', items: items ?? [] }];

  const renderItem = (item: ComposerMenuItem) => (
    <button
      key={item.key}
      type="button"
      role="menuitem"
      disabled={item.disabled}
      onClick={() => {
        item.onSelect();
        if (!item.keepOpen) close();
      }}
      className={`w-full flex items-start gap-2 px-3 py-1.5 text-left disabled:opacity-50 disabled:cursor-not-allowed ${
        item.danger ? 'hover:bg-red-950/50' : 'hover:bg-slate-700'
      }`}
    >
      {item.icon && <span className={`mt-0.5 shrink-0 ${item.danger ? 'text-red-400' : 'text-slate-400'}`}>{item.icon}</span>}
      <span className="min-w-0 flex-1">
        <span className={`block text-xs ${item.danger ? 'text-red-300' : 'text-slate-200'}`}>{item.label}</span>
        {item.hint && <span className="block text-[10.5px] leading-snug text-slate-500">{item.hint}</span>}
      </span>
      {item.selected && <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-violet-400" />}
    </button>
  );

  return (
    <div className={`relative ${yields ? 'shrink min-w-0' : 'shrink-0'} ${className}`} ref={ref}>
      {/* A button shrink-wraps its content whatever its wrapper does; capping it
          at the wrapper is what carries a squeeze down to the trigger's label. */}
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className="block max-w-full min-w-0 disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {trigger}
      </button>
      {open && (
        <div
          role="menu"
          className={`absolute bottom-full mb-1.5 z-30 w-72 max-w-[calc(100vw-2rem)] max-h-80 overflow-y-auto rounded-lg border border-slate-700 bg-slate-800 shadow-xl py-1 ${
            align === 'left' ? 'left-0' : 'right-0'
          }`}
        >
          {groups.map((group, gi) => (
            <div key={group.title || gi} className={gi > 0 ? 'mt-1 border-t border-slate-700/70 pt-1' : ''}>
              {group.title && <div className="px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">{group.title}</div>}
              {group.note && <div className="px-3 pb-1 text-[10.5px] text-slate-500">{group.note}</div>}
              {group.items.map(renderItem)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default ComposerMenu;
