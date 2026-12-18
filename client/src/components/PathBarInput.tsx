import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText, FolderOpen, X } from 'lucide-react';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import type { RecentFileLocation } from '../api/fileLocations';

interface PathBarInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Locations to suggest, best first. */
  recents: RecentFileLocation[];
  /** A suggestion was picked: fill the bar and go there. */
  onPick: (path: string) => void;
  /** Remove one suggestion. */
  onForget: (path: string) => void;
  placeholder?: string;
  className?: string;
}

const LISTBOX_ID = 'files-path-recents';

/**
 * The Files path bar's text box, with the recently visited locations offered
 * beneath it while it has focus. Until something is typed every recent is
 * shown; typing narrows them to paths containing the text. ↑/↓ move through
 * them, Enter goes to the highlighted one (or, with none highlighted, submits
 * what is typed as before), Escape closes the list.
 */
export const PathBarInput: React.FC<PathBarInputProps> = ({
  value, onChange, recents, onPick, onForget, placeholder, className,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  /** Typed since focus — until then the bar shows where you are, not a query. */
  const [edited, setEdited] = useState(false);
  const [active, setActive] = useState(-1);

  const query = edited ? value.trim().toLowerCase() : '';
  const options = query ? recents.filter((r) => r.path.toLowerCase().includes(query)) : recents;
  const shown = open && options.length > 0;

  const width = inputRef.current?.offsetWidth ?? 0;
  const pos = useAnchoredPopover(shown, inputRef, popoverRef, width);

  const close = useCallback(() => { setOpen(false); setActive(-1); }, []);

  const pick = (path: string) => {
    close();
    setEdited(false);
    onPick(path);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, options.length - 1));
    } else if (e.key === 'ArrowUp') {
      if (!shown) return;
      e.preventDefault();
      setActive((i) => Math.max(i - 1, -1));
    } else if (e.key === 'Enter') {
      if (shown && active >= 0 && options[active]) {
        e.preventDefault();
        pick(options[active].path);
      } else {
        close();
        setEdited(false);
      }
    } else if (e.key === 'Escape' && shown) {
      e.preventDefault();
      close();
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => { onChange(e.target.value); setEdited(true); setOpen(true); setActive(-1); }}
        onFocus={() => { setEdited(false); setOpen(true); setActive(-1); }}
        onBlur={close}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={LISTBOX_ID}
        aria-activedescendant={shown && active >= 0 ? `${LISTBOX_ID}-${active}` : undefined}
        className={className}
      />
      {shown && createPortal(
        <div
          ref={popoverRef}
          style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width, visibility: pos ? undefined : 'hidden' }}
          className="z-50 rounded-lg border border-slate-700 bg-slate-800 p-1 shadow-xl shadow-black/30"
          // Keep focus in the bar: a press here must not blur it before the click lands.
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="px-2 pt-1 pb-0.5 text-[11px] font-semibold text-slate-400">Recent</div>
          <ul id={LISTBOX_ID} role="listbox" aria-label="Recent locations" className="max-h-72 overflow-y-auto">
            {options.map((r, i) => {
              const Icon = r.isDirectory ? FolderOpen : FileText;
              return (
                <li
                  key={r.path}
                  id={`${LISTBOX_ID}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(r.path)}
                  className={`group flex items-center gap-2 rounded px-2 py-1.5 cursor-pointer text-xs text-slate-200 ${i === active ? 'bg-slate-700/70' : ''}`}
                >
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${r.isDirectory ? 'text-amber-300/80' : 'text-slate-400'}`} />
                  <span className="min-w-0 flex-1 truncate" title={r.path}>{r.path}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${r.path} from recent`}
                    title="Remove from recent"
                    onClick={(e) => { e.stopPropagation(); onForget(r.path); }}
                    className="p-0.5 rounded text-slate-500 hover:text-slate-100 hover:bg-slate-600 opacity-0 group-hover:opacity-100 focus:opacity-100 max-lg:opacity-100"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>,
        document.body,
      )}
    </>
  );
};
