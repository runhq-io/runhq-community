/**
 * MentionPicker — the popover under the composer while an `@query` is typed.
 *
 * Presentational: candidates and the highlighted index come in, a pick goes
 * out. Keyboard handling (↑/↓/Enter/Tab/Esc) stays with the textarea that
 * owns focus — the panel wires it — so this is only the list.
 */
import { useEffect, useRef } from 'react';
import type { MentionableMember } from './mentions';

export interface MentionPickerProps {
  candidates: readonly MentionableMember[];
  activeIndex: number;
  onPick: (member: MentionableMember) => void;
  onHover: (index: number) => void;
}

export function MentionPicker({ candidates, activeIndex, onPick, onHover }: MentionPickerProps) {
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const el = listRef.current?.children[activeIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  if (candidates.length === 0) return null;
  return (
    <ul
      ref={listRef}
      role="listbox"
      aria-label="Mention a member"
      data-testid="mention-picker"
      className="absolute left-0 right-0 bottom-full mb-1 z-30 max-h-56 overflow-y-auto bg-slate-800 border border-slate-600 rounded-lg shadow-xl py-1"
    >
      {candidates.map((m, i) => {
        const handle = m.username ?? m.name ?? m.id;
        const active = i === activeIndex;
        return (
          <li
            key={m.id}
            role="option"
            aria-selected={active}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => { e.preventDefault(); onPick(m); }}
            className={`flex items-center gap-2 px-3 py-1.5 cursor-pointer text-sm ${
              active ? 'bg-slate-700 text-white' : 'text-slate-300'
            }`}
          >
            {m.avatarUrl ? (
              <img src={m.avatarUrl} alt="" className="w-5 h-5 rounded-full shrink-0" />
            ) : (
              <span className="w-5 h-5 rounded-full bg-slate-600 text-[10px] flex items-center justify-center shrink-0 text-white">
                {handle.charAt(0).toUpperCase()}
              </span>
            )}
            <span className="font-medium truncate">@{handle}</span>
            {m.name && m.username && m.name !== m.username && (
              <span className="text-xs text-slate-500 truncate">{m.name}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
