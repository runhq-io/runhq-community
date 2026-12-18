import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, GripVertical, Globe, Terminal, Folder, Activity, Wand2, Loader2, Sparkles } from 'lucide-react';
import type { ProjectTabEntry } from '@runhq/server-protocol';
import { usePreviewAutoDetect } from './usePreviewAutoDetect';
import { makeId } from './PrPreviewStartCommandsEditor';
import { usePublicLinkCopy } from './usePublicLinkCopy';

type LockedEntry = Extract<ProjectTabEntry, { type: 'folder' | 'activity' }>;
type BrowserEntry = Extract<ProjectTabEntry, { type: 'browser' }>;

interface Props<T extends ProjectTabEntry = ProjectTabEntry> {
  value: T[];
  onChange: (next: T[]) => void;
  /**
   * When set, a magic-wand button is shown that asks the server to investigate
   * this project and pre-fill the list with suggested terminal/browser startups.
   */
  projectId?: string;
}

const isLocked = (e: ProjectTabEntry): e is LockedEntry => e.type === 'folder' || e.type === 'activity';

export const PreviewStartupListEditor = <T extends ProjectTabEntry = ProjectTabEntry>({ value, onChange, projectId }: Props<T>): React.ReactElement => {
  const { t } = useTranslation('channels');
  const [addOpen, setAddOpen] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const { copiedId, copy: copyPublicLink } = usePublicLinkCopy();
  // Magic wand: suggested startups are PREPENDED (never replacing what's
  // there) so the user can review, tweak, or drag/remove before saving.
  // Safe `as T`: browser/terminal literals satisfy the constrained type param
  // (same reason addTerminal casts below).
  const { busy: wandBusy, note: wandNote, error: wandError, run: runMagicSetup } = usePreviewAutoDetect(
    projectId,
    (additions) => onChange([...(additions as T[]), ...value]),
  );

  const update = (index: number, patch: Partial<Extract<ProjectTabEntry, { type: 'browser' | 'terminal' }>>) => {
    const next = value.slice();
    // Safe: the spread produces a valid browser/terminal ProjectTabEntry; `as T` only works around
    // TS not narrowing a union merge to the constrained type param (T extends ProjectTabEntry).
    next[index] = { ...next[index], ...patch } as T;
    onChange(next);
  };

  const remove = (index: number) => {
    const next = value.slice();
    next.splice(index, 1);
    onChange(next);
  };

  // Native HTML5 drag-and-drop reordering (matches KanbanBoard).
  // All rows are draggable, including the locked folder/activity intrinsics;
  // locked rows just remain non-removable (no X button below).
  const handleDragStart = (index: number) => (e: React.DragEvent) => {
    setDragIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  };
  const handleDragOver = (index: number) => (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverIndex(index);
  };
  const handleDrop = (index: number) => (e: React.DragEvent) => {
    e.preventDefault();
    const from = dragIndex;
    setDragIndex(null);
    setDragOverIndex(null);
    if (from === null || from === index) return;
    // Stable splice-and-insert: pull the dragged item out, then reinsert.
    // The drop target index is used as-is: when dragging forward the array has
    // already shrunk by one (from's removal), so inserting at `index` places
    // the moved item after the target row. When dragging backward `from` was
    // beyond `index`, so the array length at positions < from is unchanged and
    // inserting at `index` places the item before the target row.
    const next = value.slice();
    const [moved] = next.splice(from, 1);
    next.splice(index, 0, moved);
    onChange(next);
  };
  const handleDragEnd = () => {
    setDragIndex(null);
    setDragOverIndex(null);
  };

  const rowDragProps = (index: number) => ({
    draggable: true,
    onDragStart: handleDragStart(index),
    onDragOver: handleDragOver(index),
    onDrop: handleDrop(index),
    onDragEnd: handleDragEnd,
  });

  const rowClass = (index: number, extra = '') =>
    `rounded-lg border bg-slate-800/50 p-3 ${extra} ${
      dragIndex === index ? 'opacity-50 ' : ''
    }${
      dragOverIndex === index && dragIndex !== index
        ? 'border-blue-500 border-t-2'
        : 'border-slate-700'
    }`;

  const DragHandle = (): React.ReactElement => (
    <span
      data-testid="drag-handle"
      title={t('dragToReorder')}
      aria-label={t('dragToReorder')}
      className="flex items-center text-slate-500 hover:text-slate-300 cursor-grab active:cursor-grabbing shrink-0"
    >
      <GripVertical className="w-4 h-4" />
    </span>
  );

  // Newly added entries land at the top so the user sees them right under the
  // Add button; they can then drag them wherever they prefer.
  const addBrowser = () => {
    // Safe: literal satisfies the browser branch of ProjectTabEntry; `as T` only works around
    // TS not narrowing a literal to the constrained type param (T extends ProjectTabEntry).
    onChange([{ id: makeId(), type: 'browser', url: '' } as T, ...value]);
    setAddOpen(false);
  };
  const addTerminal = () => {
    // Safe: literal satisfies the terminal branch of ProjectTabEntry; `as T` only works around
    // TS not narrowing a literal to the constrained type param (T extends ProjectTabEntry).
    onChange([{ id: makeId(), type: 'terminal', command: '' } as T, ...value]);
    setAddOpen(false);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
      <div className="relative inline-block">
        <button
          type="button"
          data-testid="add-startup"
          onClick={() => setAddOpen((v) => !v)}
          className="px-3 py-1.5 text-sm text-slate-300 border border-slate-700 rounded-lg hover:bg-slate-800 hover:text-white transition-colors"
        >
          {t('addStartCommand')}
        </button>
        {addOpen && (
          <div className="absolute z-10 mt-1 left-0 bg-slate-800 border border-slate-700 rounded-lg shadow-lg overflow-hidden">
            <button
              type="button"
              data-testid="add-browser"
              onClick={addBrowser}
              className="flex items-center gap-2 w-full px-3 py-2 text-sm text-slate-200 hover:bg-slate-700"
            >
              <Globe className="w-3.5 h-3.5" />
              {t('addBrowserStartup')}
            </button>
            <button
              type="button"
              data-testid="add-terminal"
              onClick={addTerminal}
              className="flex items-center gap-2 w-full px-3 py-2 text-sm text-slate-200 hover:bg-slate-700"
            >
              <Terminal className="w-3.5 h-3.5" />
              {t('addTerminalStartup')}
            </button>
          </div>
        )}
      </div>

        {projectId && (
          <button
            type="button"
            data-testid="magic-setup-preview"
            onClick={runMagicSetup}
            disabled={wandBusy}
            title={t('magicSetupPreviewTitle')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-violet-500/40 bg-violet-500/10 text-violet-200 hover:bg-violet-500/20 hover:text-white transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {wandBusy
              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
              : <Wand2 className="w-3.5 h-3.5" />}
            {wandBusy ? t('magicSetupBusy') : t('magicSetupPreview')}
          </button>
        )}
      </div>

      {wandNote && (
        <div className="flex items-start gap-2 rounded-lg border border-violet-500/30 bg-violet-500/5 px-3 py-2 text-xs text-violet-200">
          <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{wandNote}</span>
        </div>
      )}
      {wandError && (
        <p className="text-xs text-amber-400/90" data-testid="magic-setup-error">{wandError}</p>
      )}

      {value.length === 0 && (
        <p className="text-xs text-slate-500">{t('noStartCommands')}</p>
      )}

      {value.map((entry, index) => {
        if (isLocked(entry)) {
          const LockedIcon = entry.type === 'folder' ? Folder : Activity;
          const lockedLabel = entry.type === 'folder' ? t('folderTab') : t('activityTab');
          return (
            <div key={entry.id} className={rowClass(index)} {...rowDragProps(index)}>
              <div className="flex items-center gap-2">
                <DragHandle />
                <div
                  data-testid={`type-badge-${entry.type}`}
                  className="flex items-center gap-1 px-2 py-1 rounded-md bg-slate-700/60 border border-slate-700 text-xs text-slate-300 shrink-0"
                >
                  <LockedIcon className="w-3 h-3" />
                  {lockedLabel}
                </div>
                <div className="flex-1" />
              </div>
            </div>
          );
        }

        const TypeIcon = entry.type === 'browser' ? Globe : Terminal;
        const typeLabel = entry.type === 'browser' ? t('startupTypeBrowser') : t('startupTypeTerminal');
        return (
          <div key={entry.id} className={rowClass(index, 'space-y-2')} {...rowDragProps(index)}>
            <div className="flex items-center gap-2">
              <DragHandle />
              <div
                data-testid={`type-badge-${entry.type}`}
                className="flex items-center gap-1 px-2 py-1 rounded-md bg-slate-700/60 border border-slate-700 text-xs text-slate-300 shrink-0"
              >
                <TypeIcon className="w-3 h-3" />
                {typeLabel}
              </div>

              <input
                type="text"
                value={entry.name ?? ''}
                onChange={(e) => update(index, { name: e.target.value })}
                placeholder={t('startCommandNamePlaceholder')}
                aria-label={t('startCommandName')}
                className="flex-1 px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none"
              />

              <button
                type="button"
                onClick={() => remove(index)}
                title={t('removeStartCommand')}
                aria-label={t('removeStartCommand')}
                className="p-1.5 rounded text-slate-400 hover:bg-red-600/20 hover:text-red-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {entry.type === 'browser' ? (() => {
              // Safe: discriminant check above guarantees this is a BrowserEntry.
              // T's generic constraint prevents TS from narrowing the union on the
              // type param (same reason `as T` is used in update/addBrowser above).
              const bEntry = entry as unknown as BrowserEntry;
              return (
                <div className="space-y-2">
                  <input
                    type="text"
                    data-testid="startup-url"
                    value={bEntry.url}
                    onChange={(e) => update(index, { url: e.target.value })}
                    placeholder="http://localhost:3000"
                    aria-label={t('startupUrl')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none font-mono"
                  />
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={bEntry.public === true}
                      data-testid={`public-toggle-${bEntry.id}`}
                      onClick={() => update(index, { public: !bEntry.public })}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        bEntry.public ? 'bg-blue-600' : 'bg-slate-600'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                          bEntry.public ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                    <span className="text-xs text-slate-300">{t('publicPreviewToggle')}</span>
                    {bEntry.public && (
                      <button
                        type="button"
                        data-testid={`copy-public-link-${bEntry.id}`}
                        onClick={() => copyPublicLink(bEntry.id, bEntry.url)}
                        className="ml-auto px-2 py-1 text-xs text-slate-300 border border-slate-700 rounded hover:bg-slate-800 hover:text-white"
                      >
                        {copiedId === bEntry.id ? t('publicLinkCopied') : t('copyPublicLink')}
                      </button>
                    )}
                  </div>
                  {bEntry.public && (
                    <p className="text-xs text-amber-400/80">{t('publicPreviewHint')}</p>
                  )}
                </div>
              );
            })() : (
              <textarea
                data-testid="startup-command"
                value={entry.command}
                onChange={(e) => update(index, { command: e.target.value })}
                rows={4}
                placeholder={t('startCommandPlaceholder')}
                aria-label={t('startCommand')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none resize-y font-mono"
              />
            )}
          </div>
        );
      })}
    </div>
  );
};
