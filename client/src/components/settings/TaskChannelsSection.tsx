/**
 * TaskChannelsSection — project-settings home for managing todo ("task")
 * channels: list existing channels and add new ones via a source picker.
 * Widget + Manual are live; Sentry/Discord/Slack are "Coming soon" placeholders.
 * One settings card: the channels, with "Add channel" as its one action; the
 * source picker opens inside it.
 */
import React, { useMemo, useState } from 'react';
import { useChannelStore } from '@runhq/ui';
import { CheckSquare, Plus, Settings2, Pencil, Trash2, Check, X } from 'lucide-react';
import { dedupeChannelName } from './channelName';
import { SECTIONS, SettingsSection } from './SettingsSection';
import { INPUT_SM } from './settingsForm';
import { PRIMARY_BUTTON, StatusChip } from '../users/crmControls';

type SourceId = 'manual' | 'widget' | 'sentry' | 'discord' | 'slack';
const SOURCES: { id: SourceId; label: string; live: boolean }[] = [
  { id: 'manual', label: 'Manual', live: true },
  { id: 'widget', label: 'Widget', live: true },
  { id: 'sentry', label: 'Sentry', live: false },
  { id: 'discord', label: 'Discord', live: false },
  { id: 'slack', label: 'Slack', live: false },
];

// todo channels are created with type 'todo' and these enabled features —
// mirrors CHANNEL_TYPE_FEATURES['todo'] in SidebarModals.tsx (the existing
// channel-create path) so the channel is indistinguishable from one made there.
const TODO_FEATURES = ['chat'];

export const TaskChannelsSection: React.FC<{
  projectId: string;
  isAdmin?: boolean;
  // Opens the configuration UI for a channel (currently the embeddable-widget
  // settings). Each channel source will get its own config surface over time.
  onConfigure?: (channelId: string) => void;
}> = ({ projectId, isAdmin, onConfigure }) => {
  const channelsMap = useChannelStore((s) => s.channels);
  const createChannel = useChannelStore((s) => s.createChannel);
  const updateChannel = useChannelStore((s) => s.updateChannel);
  const deleteChannel = useChannelStore((s) => s.deleteChannel);

  const todoChannels = useMemo(() => {
    const out: { id: string; name: string }[] = [];
    for (const ch of channelsMap.values()) {
      if (ch.projectId !== projectId) continue;
      // Canonical todo-channel predicate — must match channelMatchesTab/TodoSidebar so the settings list and the Todo tab agree.
      if (ch.type === 'todo' || (ch.type === 'chat' && ch.name === 'todo')) out.push({ id: ch.id, name: ch.name });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [channelsMap, projectId]);

  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<SourceId | null>(null);

  // Per-row edit/delete state, keyed by channel id.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [rowBusy, setRowBusy] = useState<string | null>(null);

  const reset = () => { setAdding(false); };

  const startRename = (id: string, current: string) => {
    setConfirmDeleteId(null);
    setEditingId(id);
    setEditName(current);
  };

  const saveRename = async (id: string, current: string) => {
    const next = editName.trim();
    if (!next) return;
    // Skip the round-trip when nothing changed.
    if (next !== current) {
      setRowBusy(id);
      try { await updateChannel(id, { name: next }); } finally { setRowBusy(null); }
    }
    setEditingId(null);
  };

  const confirmDelete = async (id: string) => {
    setRowBusy(id);
    try { await deleteChannel(id); } finally {
      setRowBusy(null);
      setConfirmDeleteId(null);
    }
  };

  // Pick a source → create immediately with a source-derived, deduped name
  // (no name prompt). For the Widget source, open the channel's config surface
  // right after so the user lands on the widget settings; rename happens later
  // from the row. createChannel returns the new channel id.
  const handlePickSource = async (src: SourceId) => {
    if (busy) return;
    const base = SOURCES.find((s) => s.id === src)?.label ?? 'Todo';
    const name = dedupeChannelName(base, todoChannels.map((c) => c.name));
    setBusy(src);
    try {
      const id = await createChannel({ name, projectId, type: 'todo', enabledFeatures: TODO_FEATURES });
      reset();
      if (id && src === 'widget') onConfigure?.(id);
    } finally {
      setBusy(null);
    }
  };

  const iconButton = 'shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100 disabled:opacity-50';

  return (
    <div className={SECTIONS}>
      <SettingsSection
        title="Channels"
        action={isAdmin && !adding && (
          <button type="button" data-testid="add-task-channel" onClick={() => setAdding(true)} className={PRIMARY_BUTTON}>
            <Plus className="h-3.5 w-3.5" /> Add channel
          </button>
        )}
      >
        {adding && (
          <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-3">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <p className="text-xs text-slate-400">Pick a source. You can rename it later.</p>
              <button type="button" data-testid="cancel-add-channel" onClick={reset}
                className="rounded-md px-2 py-1 text-xs text-slate-300 transition-colors hover:bg-slate-700/60 hover:text-slate-100">Cancel</button>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {SOURCES.map((s) => (
                <button key={s.id} type="button" data-testid={`source-${s.id}`} disabled={!s.live || busy !== null}
                  onClick={() => handlePickSource(s.id)}
                  className={`flex h-16 flex-col items-start justify-between rounded-lg border border-slate-700/70 bg-slate-800/60 px-3 py-2 text-left transition-colors enabled:hover:border-slate-500 enabled:hover:bg-slate-700/40 disabled:cursor-not-allowed ${
                    busy !== null && busy !== s.id ? 'opacity-50' : ''
                  }`}>
                  <span className={`text-sm ${s.live ? 'text-slate-100' : 'text-slate-400'}`}>{busy === s.id ? 'Creating…' : s.label}</span>
                  {!s.live && <StatusChip tone="neutral">Coming soon</StatusChip>}
                </button>
              ))}
            </div>
          </div>
        )}

        <ul className="-mx-5 -mb-4 divide-y divide-slate-700/60 border-t border-slate-700/60 first:-mt-4 first:border-t-0">
          {todoChannels.length === 0 && (
            <li className="px-5 py-3 text-sm text-slate-400">No task channels yet.</li>
          )}
          {todoChannels.map((c) => (
            <li key={c.id} className="flex min-h-[52px] items-center gap-2.5 px-5 py-2">
              <CheckSquare className="h-4 w-4 shrink-0 text-slate-400" />
              {editingId === c.id ? (
                <>
                  <input
                    data-testid={`rename-input-${c.id}`}
                    value={editName}
                    autoFocus
                    aria-label="Channel name"
                    onChange={(e) => setEditName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveRename(c.id, c.name);
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                    className={`${INPUT_SM} min-w-0 flex-1`}
                  />
                  <button type="button" data-testid={`rename-save-${c.id}`} disabled={rowBusy === c.id || !editName.trim()}
                    onClick={() => saveRename(c.id, c.name)}
                    className={`${iconButton} text-emerald-300`} title="Save">
                    <Check className="h-4 w-4" />
                  </button>
                  <button type="button" data-testid={`rename-cancel-${c.id}`} onClick={() => setEditingId(null)}
                    className={iconButton} title="Cancel">
                    <X className="h-4 w-4" />
                  </button>
                </>
              ) : confirmDeleteId === c.id ? (
                <>
                  <span className="min-w-0 flex-1 truncate text-sm text-slate-300">Delete <span className="font-semibold text-slate-100">{c.name}</span> and its tasks?</span>
                  <button type="button" data-testid={`delete-cancel-${c.id}`} onClick={() => setConfirmDeleteId(null)}
                    className="h-7 rounded-md border border-slate-600 px-2.5 text-xs text-slate-200 hover:bg-slate-700/60">Cancel</button>
                  <button type="button" data-testid={`delete-confirm-${c.id}`} disabled={rowBusy === c.id}
                    onClick={() => confirmDelete(c.id)}
                    className="h-7 rounded-md bg-rose-300 px-2.5 text-xs font-semibold text-slate-950 hover:bg-rose-200 disabled:opacity-50">
                    {rowBusy === c.id ? 'Deleting…' : 'Delete'}
                  </button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">{c.name}</span>
                  {isAdmin && (
                    <>
                      {onConfigure && (
                        <button type="button" data-testid={`configure-channel-${c.id}`} onClick={() => onConfigure(c.id)}
                          className={iconButton} title="Configure channel" aria-label={`Configure ${c.name}`}>
                          <Settings2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button type="button" data-testid={`rename-channel-${c.id}`} onClick={() => startRename(c.id, c.name)}
                        className={iconButton} title="Rename channel" aria-label={`Rename ${c.name}`}>
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button type="button" data-testid={`delete-channel-${c.id}`} onClick={() => { setEditingId(null); setConfirmDeleteId(c.id); }}
                        className={`${iconButton} hover:text-rose-300`} title="Delete channel" aria-label={`Delete ${c.name}`}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      </SettingsSection>
    </div>
  );
};

export default TaskChannelsSection;
