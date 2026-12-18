import React, { useEffect, useId, useRef, useState } from 'react';
import { HelpCircle } from 'lucide-react';
import { InstantTooltip } from './InstantTooltip';

/**
 * A "?" after a setting, explaining it in a sentence or two (asked for as:
 * "add a ? after the field; hovering over it shortly, simply and clearly
 * explains it"). It replaces the grey help lines under a setting, so the form
 * stays short — which is only fair if what it holds is EXTRA: the setting's
 * own words must make sense without it.
 *
 * A toggletip, not just a tooltip: hover and keyboard focus show it, and a
 * click or tap pins it open until a tap elsewhere or Escape. The tap is what
 * a phone has — iOS Safari never focuses a tapped button and has no hover, so
 * a hover/focus-only "?" there did nothing. A screen reader
 * reads it as the button's description.
 */
export function HelpTip({ topic, children }: { topic: string; children: React.ReactNode }) {
  const id = useId();
  const [pinned, setPinned] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!pinned) return;
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setPinned(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setPinned(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [pinned]);

  return (
    <InstantTooltip label={children} open={pinned}>
      <button
        ref={ref}
        type="button"
        aria-label={`About “${topic}”`}
        aria-describedby={id}
        aria-expanded={pinned}
        onClick={() => setPinned((p) => !p)}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-slate-500 hover:text-slate-300 focus:text-slate-300 focus:outline-none focus-visible:ring-1 focus-visible:ring-sky-500"
      >
        <HelpCircle className="h-3.5 w-3.5" aria-hidden />
      </button>
      <span id={id} hidden>{children}</span>
    </InstantTooltip>
  );
}
