import { ReactNode, useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';

export interface OverflowMenuItem {
  /** Stable id used as the React key. */
  id: string;
  /** Visible label. */
  label: string;
  /** Optional left-side icon. */
  icon?: ReactNode;
  /** Optional right-side hint, e.g. a keyboard shortcut. */
  hint?: string;
  /** When true, the item is rendered with destructive styling. */
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

interface Props {
  items: OverflowMenuItem[];
  /** Override the trigger button's aria-label (default: "More actions"). */
  ariaLabel?: string;
  /** Override the trigger button's title attribute. */
  title?: string;
  /** Tailwind class overrides for the trigger button. */
  buttonClassName?: string;
  /** Optional text label rendered next to the [⋯] icon in the trigger. When
   *  set, the trigger renders icon + label as a chip (caller is expected to
   *  pass a chip-shaped `buttonClassName`). */
  triggerLabel?: string;
  /** Horizontal alignment of the dropdown relative to the trigger. Default
   *  is `right` (dropdown's right edge aligns with trigger's right edge),
   *  preserving the original behavior. Pass `left` when the trigger lives
   *  near the left edge of the viewport. */
  align?: 'left' | 'right';
  /** When true, renders a small amber dot in the trigger's top-right corner.
   *  Used by the workflow graph toolbar to surface unsaved-changes state on
   *  the Menu chip itself rather than as a separate floating indicator. */
  showIndicator?: boolean;
}

/**
 * Reusable [⋯] overflow menu. Click-outside and Escape both close it. Arrow-key
 * navigation is intentionally out of scope until a use case requires it; the
 * codebase's prior dropdowns (TodoDetailPanel etc.) follow the same pattern.
 */
export function OverflowMenu({
  items,
  ariaLabel = 'More actions',
  title,
  buttonClassName = 'flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100',
  triggerLabel,
  align = 'right',
  showIndicator = false,
}: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current) return;
      if (!rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // Stopped so Server settings' page-level Escape doesn't also close the page.
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className={`relative ${buttonClassName}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title ?? ariaLabel}
      >
        <MoreHorizontal className="w-4 h-4" />
        {triggerLabel && <span>{triggerLabel}</span>}
        {showIndicator && (
          <span
            aria-hidden
            className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-300 ring-2 ring-slate-900"
          />
        )}
      </button>
      {open && (
        <div
          role="menu"
          className={`pointer-events-auto absolute top-full ${align === 'left' ? 'left-0' : 'right-0'} z-50 mt-1 min-w-[200px] rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl`}
        >
          {items.map(item => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick(); }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-sm transition-colors ${
                item.disabled
                  ? 'cursor-not-allowed text-slate-500'
                  : item.danger
                    ? 'text-rose-300 hover:bg-slate-700/60'
                    : 'text-slate-200 hover:bg-slate-700/60 hover:text-slate-100'
              }`}
            >
              {item.icon && <span className="shrink-0">{item.icon}</span>}
              <span className="flex-1 text-left">{item.label}</span>
              {item.hint && (
                <kbd className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-sans text-[11px] text-slate-400">
                  {item.hint}
                </kbd>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
