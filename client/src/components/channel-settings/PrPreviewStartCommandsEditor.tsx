import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, X, GripVertical } from 'lucide-react';
import type { PrPreviewStartCommand } from '@runhq/server-protocol';
import { INPUT, TEXTAREA } from '../settings/settingsForm';
import { EditorButton } from '../users/crmControls';

interface Props {
  value: PrPreviewStartCommand[];
  onChange: (next: PrPreviewStartCommand[]) => void;
}

/**
 * Generates a fresh id for a new PR-preview start command row (also reused by
 * {@link AiPreviewSetup} to id each AI-suggested start command it prefills).
 */
export function makeId(): string {
  const cryptoObj = (typeof crypto !== 'undefined' ? crypto : undefined) as Crypto | undefined;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `cmd_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

/**
 * Editor for a project's PR-preview start commands.
 *
 * Mirrors the normal-preview {@link PreviewStartupListEditor} terminal rows, but
 * scoped to PR preview: every entry is a terminal command run in the PR's git
 * worktree, all sharing the allocated `$PORT`. Each row carries an optional name
 * (shown on its terminal tab) and the command. Rows reorder via native
 * drag-and-drop. Newly added rows land at the bottom so the list reads top-down.
 */
export const PrPreviewStartCommandsEditor: React.FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation('projects');
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const update = (index: number, patch: Partial<PrPreviewStartCommand>) => {
    const next = value.slice();
    next[index] = { ...next[index], ...patch };
    onChange(next);
  };

  const remove = (index: number) => {
    const next = value.slice();
    next.splice(index, 1);
    onChange(next);
  };

  const add = () => {
    onChange([...value, { id: makeId(), command: '' }]);
  };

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

  return (
    <div className="space-y-2">
      {value.length === 0 && (
        <p className="text-sm text-slate-400">{t('noPrPreviewStartCommands')}</p>
      )}

      {value.map((entry, index) => (
        <div
          key={entry.id}
          className={`space-y-2 rounded-lg border bg-slate-900/40 p-2.5 transition-colors ${
            dragIndex === index ? 'opacity-50 ' : ''
          }${
            dragOverIndex === index && dragIndex !== index ? 'border-blue-300' : 'border-slate-700/70'
          }`}
          {...rowDragProps(index)}
        >
          <div className="flex items-center gap-2">
            <span
              data-testid="drag-handle"
              title={t('dragToReorder')}
              aria-label={t('dragToReorder')}
              className="flex shrink-0 cursor-grab items-center text-slate-500 hover:text-slate-300 active:cursor-grabbing"
            >
              <GripVertical className="h-4 w-4" />
            </span>
            <input
              type="text"
              value={entry.name ?? ''}
              onChange={(e) => update(index, { name: e.target.value })}
              placeholder={t('prPreviewStartCommandNamePlaceholder')}
              aria-label={t('prPreviewStartCommandName')}
              className={`${INPUT} min-w-0 flex-1`}
            />
            <button
              type="button"
              onClick={() => remove(index)}
              title={t('removePrPreviewStartCommand')}
              aria-label={t('removePrPreviewStartCommand')}
              className="shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <textarea
            data-testid="pr-start-command"
            value={entry.command}
            onChange={(e) => update(index, { command: e.target.value })}
            rows={2}
            placeholder="cd client && npm run dev -- --port $PORT --host"
            aria-label={t('prPreviewStartCommandLabel')}
            className={`${TEXTAREA} w-full resize-y font-mono !text-xs`}
          />
        </div>
      ))}

      <EditorButton data-testid="add-pr-start-command" onClick={add}>
        <Plus className="h-3.5 w-3.5" /> {t('addPrPreviewStartCommand')}
      </EditorButton>
    </div>
  );
};
