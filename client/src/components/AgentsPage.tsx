import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bot, Plus, MoreHorizontal, AlertCircle, X, Loader2, GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgentEntity } from '@runhq/server-protocol';
import { useAgentEntityList, useAgentEntityStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { AgentSprite } from './AgentSprite';
import { ConfirmDialog } from './agent/ConfirmDialog';
import { PRIMARY_BUTTON } from './users/crmControls';
import { PAGE } from './settings/SettingsSection';
import { MENU_ITEM, MENU_ITEM_DANGER, MENU_SURFACE } from './shell/shellStyles';

interface AgentsPageProps {
  /**
   * Navigates out of the agents list. Omit it where the list is the
   * top-level surface (e.g. the desktop tab shell), where "back" has
   * nowhere to go — the back arrow is then hidden entirely.
   */
  onBack?: () => void;
  onCreateAgent: () => void;
  onSelectAgent: (agentId: string) => void;
}

const STATUS_COLORS: Record<string, string> = {
  idle: 'text-slate-400',
  working: 'text-emerald-300',
  needs_help: 'text-amber-300',
};

const STATUS_DOT_COLORS: Record<string, string> = {
  idle: 'bg-slate-500',
  working: 'bg-emerald-300',
  needs_help: 'bg-amber-300',
};

export function AgentsPage({ onBack, onCreateAgent, onSelectAgent }: AgentsPageProps) {
  const { t } = useTranslation('agents');
  const agents = useAgentEntityList();
  const cloneEntity = useAgentEntityStore((s) => s.cloneEntity);
  const deleteEntity = useAgentEntityStore((s) => s.deleteEntity);
  const updateEntity = useAgentEntityStore((s) => s.updateEntity);
  const reorderEntities = useAgentEntityStore((s) => s.reorderEntities);
  const selectAgentEntity = useAgentEntityStore((s) => s.selectAgentEntity);
  const setCurrentPage = useAppStore((s) => s.setCurrentPage);

  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const [savingDescId, setSavingDescId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AgentEntity | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const STATUS_LABELS: Record<string, string> = {
    idle: t('statusIdle'),
    working: t('statusWorking'),
    needs_help: t('statusNeedsHelp'),
  };

  // Close dropdown on outside click / Escape
  useEffect(() => {
    if (!openMenuId) return;
    const onDocClick = () => setOpenMenuId(null);
    // Capture on window and stop it there: Escape closes the menu, not the
    // settings page this list sits in (it closes on any Escape that reaches it).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpenMenuId(null);
    };
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [openMenuId]);

  // Auto-dismiss the inline error banner after 4 seconds
  useEffect(() => {
    if (!actionError) return;
    const timer = window.setTimeout(() => setActionError(null), 4000);
    return () => window.clearTimeout(timer);
  }, [actionError]);

  const openGraph = (agent: AgentEntity) => {
    onSelectAgent(agent.id); // existing prop handles selectAgentEntity + setCurrentPage('home')
  };

  const openSettings = (agent: AgentEntity) => {
    selectAgentEntity(agent.id);
    setCurrentPage('agent-entity-settings');
  };

  const handleClone = async (agent: AgentEntity) => {
    setOpenMenuId(null);
    setActionError(null);
    setCloningId(agent.id);
    try {
      const newId = await cloneEntity(agent.id);
      if (newId) {
        selectAgentEntity(newId);
        setCurrentPage('agent-entity-settings');
      } else {
        setActionError(t('cloneFailed'));
      }
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : t('cloneFailed');
      setActionError(msg);
    } finally {
      setCloningId(null);
    }
  };

  const handleSaveDescription = async (agent: AgentEntity, value: string) => {
    const next = value.trim();
    if (next === (agent.description || '').trim()) return;
    setActionError(null);
    setSavingDescId(agent.id);
    try {
      await updateEntity(agent.id, { description: next || null });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : t('descriptionSaveFailed');
      setActionError(msg);
    } finally {
      setSavingDescId((cur) => (cur === agent.id ? null : cur));
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteEntity(pendingDelete.id);
      setPendingDelete(null);
    } catch (err) {
      setDeleteError(err instanceof Error && err.message ? err.message : t('deleteFailed'));
    } finally {
      setDeleting(false);
    }
  };

  // Native HTML5 drag-and-drop reordering (matches PreviewStartupListEditor/
  // KanbanBoard). Only the grip handle is draggable so the per-row description
  // textarea keeps normal text selection; the whole row is the drop target.
  const handleDragStart = (index: number) => (e: React.DragEvent) => {
    setOpenMenuId(null);
    setDragIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  };
  const handleDragOver = (index: number) => (e: React.DragEvent) => {
    if (dragIndex === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverIndex(index);
  };
  const handleDrop = (index: number) => async (e: React.DragEvent) => {
    e.preventDefault();
    const from = dragIndex;
    setDragIndex(null);
    setDragOverIndex(null);
    if (from === null || from === index) return;
    // Stable splice-and-insert against the sortOrder-sorted list, then persist
    // the new order. reorderEntities optimistically rewrites sortOrder locally
    // and PATCHes each agent, so the change survives a reload.
    const next = agents.slice();
    const [moved] = next.splice(from, 1);
    next.splice(index, 0, moved);
    setActionError(null);
    try {
      await reorderEntities(next.map((a) => a.id));
    } catch {
      setActionError(t('reorderFailed'));
    }
  };
  const handleDragEnd = () => {
    setDragIndex(null);
    setDragOverIndex(null);
  };

  return (
    <div className="text-roomy h-full overflow-y-auto bg-slate-900">
      <div className={PAGE}>
        <header className="mb-6 flex flex-wrap items-end gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="-ml-2 mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
                aria-label="Back"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <div className="min-w-0">
              <h2 className="text-[22px] font-semibold tracking-tight text-slate-100">{t('title')}</h2>
              <p className="mt-1 text-sm text-slate-400">{t('listPurpose')}</p>
            </div>
          </div>
          {agents.length > 0 && (
            <button type="button" onClick={onCreateAgent} className={PRIMARY_BUTTON}>
              <Plus className="h-3.5 w-3.5" />
              {t('addAgent')}
            </button>
          )}
        </header>

        {actionError && (
          <div
            role="alert"
            className="mb-4 flex items-center gap-2 rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="flex-1 truncate">{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-rose-300 hover:text-rose-100"
              aria-label={t('close')}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {agents.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-700/70 bg-slate-800/50 px-6 py-12 text-center">
            <Bot className="h-6 w-6 text-slate-500" aria-hidden />
            <p className="text-sm font-semibold text-slate-100">{t('noAgents')}</p>
            <button type="button" onClick={onCreateAgent} className={PRIMARY_BUTTON}>
              <Plus className="h-3.5 w-3.5" />
              {t('addAgent')}
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-slate-700/60 rounded-xl border border-slate-700/70 bg-slate-800/50">
            {agents.map((agent, index) => (
              <AgentRow
                key={agent.id}
                agent={agent}
                statusLabels={STATUS_LABELS}
                isCloning={cloningId === agent.id}
                isSavingDesc={savingDescId === agent.id}
                isMenuOpen={openMenuId === agent.id}
                isDragging={dragIndex === index}
                isDragOver={dragOverIndex === index && dragIndex !== index}
                onOpenGraph={openGraph}
                onOpenSettings={openSettings}
                onToggleMenu={(id) => setOpenMenuId((cur) => (cur === id ? null : id))}
                onClone={handleClone}
                onSaveDescription={handleSaveDescription}
                onRequestDelete={(a) => { setOpenMenuId(null); setDeleteError(null); setPendingDelete(a); }}
                onDragStart={handleDragStart(index)}
                onDragOver={handleDragOver(index)}
                onDrop={handleDrop(index)}
                onDragEnd={handleDragEnd}
                t={t}
              />
            ))}
          </ul>
        )}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title={t('deleteAgentNamed', { name: pendingDelete.name })}
          confirmLabel={deleting ? t('deleting') : t('actionDelete')}
          cancelLabel={t('cancel')}
          danger
          busy={deleting}
          error={deleteError}
          onCancel={() => setPendingDelete(null)}
          onConfirm={handleConfirmDelete}
        >
          {t('confirmDeleteAgentShort', { name: pendingDelete.name })}
        </ConfirmDialog>
      )}
    </div>
  );
}

interface AgentRowProps {
  agent: AgentEntity;
  statusLabels: Record<string, string>;
  isCloning: boolean;
  isSavingDesc: boolean;
  isMenuOpen: boolean;
  isDragging: boolean;
  isDragOver: boolean;
  onOpenGraph: (a: AgentEntity) => void;
  onOpenSettings: (a: AgentEntity) => void;
  onToggleMenu: (id: string) => void;
  onClone: (a: AgentEntity) => void;
  onSaveDescription: (a: AgentEntity, value: string) => void;
  onRequestDelete: (a: AgentEntity) => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function AgentRow({
  agent,
  statusLabels,
  isCloning,
  isSavingDesc,
  isMenuOpen,
  isDragging,
  isDragOver,
  onOpenGraph,
  onOpenSettings,
  onToggleMenu,
  onClone,
  onSaveDescription,
  onRequestDelete,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  t,
}: AgentRowProps) {
  const status = agent.currentStatus || 'idle';
  const statusLabel = statusLabels[status] ?? status;
  const statusColor = STATUS_COLORS[status] ?? 'text-slate-400';
  const dotColor = STATUS_DOT_COLORS[status] ?? 'bg-slate-500';
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Local draft so typing doesn't dispatch on every keystroke; persists on blur.
  const [descDraft, setDescDraft] = useState(agent.description || '');
  useEffect(() => {
    setDescDraft(agent.description || '');
  }, [agent.description]);

  const stop = (e: React.MouseEvent | React.KeyboardEvent) => e.stopPropagation();

  const onIdentityKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpenGraph(agent);
    }
  };

  return (
    <li
      onDragOver={onDragOver}
      onDrop={onDrop}
      className={`group relative flex items-center gap-3 px-3 py-3 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-slate-700/20 ${
        isDragging ? 'opacity-50' : ''
      } ${isDragOver ? "before:absolute before:inset-x-3 before:-top-px before:h-0.5 before:rounded-full before:bg-blue-300 before:content-['']" : ''}`}
    >
      {/* Drag handle — only the grip starts a drag so the description field keeps text selection */}
      <span
        draggable
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        data-testid="agent-drag-handle"
        title={t('dragToReorder')}
        aria-label={t('dragToReorder')}
        className="flex h-9 w-5 shrink-0 cursor-grab items-center justify-center text-slate-500 opacity-0 transition-opacity hover:text-slate-300 focus-visible:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
      >
        <GripVertical className="h-4 w-4" />
      </span>

      {/* Identity — click opens the agent's editor */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpenGraph(agent)}
        onKeyDown={onIdentityKey}
        className="-my-1 flex w-52 shrink-0 cursor-pointer items-center gap-3 rounded-lg px-2 py-1 transition-colors hover:bg-slate-700/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300"
        aria-label={`Open ${agent.name} graph`}
      >
        <AgentSprite
          character={agent.character}
          status={status as 'idle' | 'working' | 'needs_help'}
          size={36}
          className="shrink-0"
        />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-slate-100">{agent.name}</div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} aria-hidden />
            <span className={`text-xs ${statusColor}`}>{statusLabel}</span>
          </div>
        </div>
      </div>

      {/* When to use it — edited in place, saved on blur */}
      <div className="relative min-w-0 flex-1">
        <textarea
          value={descDraft}
          onChange={(e) => setDescDraft(e.target.value)}
          onBlur={() => onSaveDescription(agent, descDraft)}
          rows={2}
          placeholder={t('invokeCriteriaPlaceholder')}
          aria-label={t('invokeCriteriaPlaceholder')}
          className="block w-full resize-none rounded-lg border border-transparent bg-transparent px-3 py-1.5 text-sm leading-snug text-slate-300 placeholder:text-slate-500 transition-colors hover:border-slate-700 focus:border-blue-300 focus:bg-slate-900 focus:text-slate-100 focus:outline-none"
        />
        {isSavingDesc && (
          <Loader2 className="absolute right-2 top-2 h-3.5 w-3.5 animate-spin text-slate-400" aria-hidden />
        )}
      </div>

      {/* Actions */}
      <div ref={menuRef} className="relative flex shrink-0 items-center">
        <button
          type="button"
          onClick={(e) => { stop(e); onToggleMenu(agent.id); }}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
          title={t('actionMore')}
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
          aria-label={t('actionMore')}
          disabled={isCloning}
        >
          {isCloning ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
        </button>
        {isMenuOpen && (
          <div
            role="menu"
            onClick={stop}
            onMouseDown={stop}
            className={`absolute right-0 top-full z-30 mt-1 min-w-[10rem] ${MENU_SURFACE}`}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => { onToggleMenu(agent.id); onOpenSettings(agent); }}
              className={MENU_ITEM}
            >
              {t('actionSettings')}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => onClone(agent)}
              className={MENU_ITEM}
            >
              {t('actionClone')}
            </button>
            {!agent.undeletable && (
              <button
                type="button"
                role="menuitem"
                onClick={() => onRequestDelete(agent)}
                className={MENU_ITEM_DANGER}
              >
                {t('actionDelete')}
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
