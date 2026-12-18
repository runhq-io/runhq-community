import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkflowNode } from '@runhq/server-protocol';
import { X, Search } from 'lucide-react';
import { nodeDotClass } from './nodes/nodeStyles';
import { PALETTE_ITEMS, PALETTE_GROUPS, makePaletteNode } from './NodePalette';
import { inputClass } from '../settings/settingsForm';

interface Props {
  open: boolean;
  onClose: () => void;
  onAddNode: (node: WorkflowNode) => void;
}

export function NodePaletteModal({ open, onClose, onAddNode }: Props) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) { setQuery(''); return; }
    // Focus the search input on open and trap Escape to close.
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      // The topmost layer owns Escape: caught on the way down (capture) and
      // stopped, so a page-level Escape handler (Server settings closes on it)
      // doesn't also fire and tear down the page under this layer.
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => { clearTimeout(t); window.removeEventListener('keydown', onKey, true); };
  }, [open, onClose]);

  if (!open) return null;

  const filtered = PALETTE_ITEMS.filter(i =>
    !query.trim() || i.label.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const handlePick = (item: typeof PALETTE_ITEMS[number]) => {
    onAddNode(makePaletteNode(item));
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Add node"
    >
      <div
        className="flex max-h-[80vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-800 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-700/70 px-5 py-3.5">
          <h3 className="text-[15px] font-semibold text-slate-100">Add a node</h3>
          <button
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="shrink-0 px-5 pt-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search nodes…"
              className={`${inputClass()} pl-9`}
            />
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 pb-5 pt-4">
          {PALETTE_GROUPS.map(group => {
            const items = filtered.filter(i => i.group === group);
            if (items.length === 0) return null;
            return (
              <section key={group} className="space-y-1.5">
                <h4 className="text-xs font-medium text-slate-400">{group}</h4>
                <div className="grid grid-cols-2 gap-1.5">
                  {items.map(item => (
                    <button
                      key={`${item.type}-${item.label}`}
                      type="button"
                      onClick={() => handlePick(item)}
                      className="flex items-center gap-2.5 rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2.5 text-left text-sm text-slate-200 transition-colors hover:border-slate-500 hover:bg-slate-700/40"
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${nodeDotClass(item.type)}`} />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
          {filtered.length === 0 && (
            <p className="py-6 text-center text-sm text-slate-400">No nodes match "{query}".</p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
