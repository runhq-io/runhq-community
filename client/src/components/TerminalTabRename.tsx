/**
 * Naming a terminal tab: the right-click menu on a job pane's terminal tab and
 * the in-place field that edits its name.
 *
 * The name is the session's `title` on the server (see
 * TerminalSessionManager.setTitle) — display only, so it never changes which
 * terminal a workflow or the chat surface talks to. Clearing it hands the tab
 * back to its automatic label (the running program, else "Terminal <n>").
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Pencil, RotateCcw } from 'lucide-react';
import { TERMINAL_TITLE_MAX_LENGTH } from '@runhq/server-protocol';
import { useDismissOnOutside } from '../hooks/useDismissOnOutside';

export interface TerminalTabMenuState {
  instanceId: string;
  x: number;
  y: number;
  /** The tab's current name, or null when it shows its automatic label. */
  title: string | null;
}

export function TerminalTabMenu({
  menu,
  onClose,
  onRename,
  onResetName,
}: {
  menu: TerminalTabMenuState;
  onClose: () => void;
  onRename: (instanceId: string) => void;
  onResetName: (instanceId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismissOnOutside(true, ref, onClose);
  const itemClass = 'w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-300 hover:bg-slate-600 transition-colors';

  // Portalled: the tab bar scrolls sideways and clips anything it contains.
  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label="Terminal tab actions"
      style={{ top: menu.y, left: menu.x }}
      className="fixed z-50 min-w-[10rem] bg-slate-700 rounded-lg shadow-lg overflow-hidden border border-slate-600"
    >
      <button type="button" role="menuitem" className={itemClass} onClick={() => { onClose(); onRename(menu.instanceId); }}>
        <Pencil className="w-3.5 h-3.5" /><span>Rename…</span>
      </button>
      {menu.title !== null && (
        <button type="button" role="menuitem" className={itemClass} onClick={() => { onClose(); onResetName(menu.instanceId); }}>
          <RotateCcw className="w-3.5 h-3.5" /><span>Reset name</span>
        </button>
      )}
    </div>,
    document.body,
  );
}

/**
 * The tab's name as an editable field. Enter or leaving the field saves,
 * Escape abandons; saving an empty field resets the name. `initial` is what
 * the tab shows right now, so editing starts from the familiar text.
 */
export function TerminalTabTitleInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter commits and unmounts the field, which blurs it — answer only once.
  const settled = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const commit = useCallback(() => {
    if (settled.current) return;
    settled.current = true;
    onCommit(value);
  }, [onCommit, value]);

  const cancel = useCallback(() => {
    if (settled.current) return;
    settled.current = true;
    onCancel();
  }, [onCancel]);

  return (
    <input
      ref={inputRef}
      aria-label="Terminal name"
      value={value}
      maxLength={TERMINAL_TITLE_MAX_LENGTH}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      }}
      onBlur={commit}
      className="w-28 bg-slate-800 border border-blue-500 rounded px-1 py-0 text-xs text-white outline-none"
    />
  );
}
