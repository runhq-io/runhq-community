import { useTranslation } from 'react-i18next';
import type { AgentEntity } from '@runhq/server-protocol';
import { Settings, Pin, MessageSquare, ArrowLeft } from 'lucide-react';
import { useAppStore } from '@runhq/ui';
import { useAgentTabDirty } from './AgentTabDirtyContext';
import { AgentSprite } from '@/components/AgentSprite';

export type AgentTabId = 'graph' | 'prompt' | 'history';

interface Props {
  agent: AgentEntity;
  isAdmin: boolean;
  active: AgentTabId;
  onChange: (tab: AgentTabId) => void;
  /** Whether the chat panel is currently pinned (always visible). */
  chatPinned?: boolean;
  /** Whether the chat drawer is open. */
  chatDrawerOpen?: boolean;
  /** Called when the Chat tab button is clicked. */
  onChatTabClick?: () => void;
  /**
   * Leaves the agent editor. The host owns where "back" goes — the legacy page
   * shell returns to its full-page agents list, the desktop tab shell just
   * clears the selection so its own Agents tab shows the list again.
   */
  onBack: () => void;
}

export function AgentTabs({ agent, isAdmin, active, onChange, chatPinned = false, chatDrawerOpen = false, onChatTabClick, onBack }: Props) {
  const { t } = useTranslation('agents');
  const { dirtyTabs, isAnyDirty } = useAgentTabDirty();

  const TABS: { id: AgentTabId; label: string }[] = [
    { id: 'graph',   label: t('tabGraph') },
    { id: 'prompt',  label: t('tabPrompt') },
    { id: 'history', label: t('tabHistory') },
  ];

  const guardedSwitch = (next: AgentTabId) => {
    if (next === active) return;
    if (isAnyDirty && !window.confirm(t('unsavedConfirm'))) return;
    onChange(next);
  };

  const guardedSettings = () => {
    if (isAnyDirty && !window.confirm(t('unsavedConfirm'))) return;
    useAppStore.getState().setCurrentPage('agent-entity-settings');
  };

  const guardedClose = () => {
    if (isAnyDirty && !window.confirm(t('unsavedConfirm'))) return;
    onBack();
  };

  const chatOpen = chatDrawerOpen || chatPinned;

  return (
    <div className="flex h-12 shrink-0 items-center gap-3 border-b border-slate-700/70 bg-slate-900 px-2 lg:px-4">
      <button
        type="button"
        onClick={guardedClose}
        className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
        title="Back to agents"
        aria-label="Back to agents"
      >
        <ArrowLeft className="h-4 w-4" />
      </button>
      <AgentSprite
        status={agent.currentStatus ?? 'idle'}
        character={agent.character}
        size={24}
        className="shrink-0"
      />
      <h2 className="min-w-0 max-w-[14rem] truncate text-[15px] font-semibold text-slate-100">{agent.name}</h2>

      <nav aria-label={agent.name} className="ml-3 flex h-full items-stretch gap-5 self-stretch">
        {TABS.map(tab => {
          const isActive = tab.id === active;
          const isDirty = dirtyTabs.has(tab.id);
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => guardedSwitch(tab.id)}
              className={`-mb-px flex items-center border-b-2 text-sm transition-colors ${
                isActive
                  ? 'border-blue-300 font-semibold text-slate-100'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
              aria-current={isActive ? 'page' : undefined}
            >
              {tab.label}
              {isDirty && <span className="ml-1.5 text-[8px] text-amber-300" aria-label="Unsaved changes">●</span>}
            </button>
          );
        })}
      </nav>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        {/* The editor's chat — a panel beside the canvas, not a view of its own */}
        <button
          type="button"
          onClick={onChatTabClick ?? undefined}
          aria-pressed={chatOpen}
          className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors ${
            chatOpen
              ? 'bg-slate-700/60 text-slate-100'
              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
          }`}
          title="Edit this agent by chatting"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          Chat
          {chatPinned && <Pin className="h-3 w-3 text-blue-300" aria-hidden />}
        </button>
        <button
          type="button"
          onClick={guardedSettings}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
          title={t('agentSettings')}
          aria-label="Agent settings"
        >
          <Settings className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
