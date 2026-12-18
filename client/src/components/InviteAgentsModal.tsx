import React from 'react';
import { X, Bot } from 'lucide-react';
import { AgentSprite } from './AgentSprite';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './users/crmControls';
import type { Channel } from '@runhq/server-protocol';

interface InviteAgentsModalProps {
  isOpen: boolean;
  onClose: () => void;
  availableAgents: Channel[];
  onAdd: (agentChannelId: string) => void;
  onAddAll: () => void;
}

export const InviteAgentsModal: React.FC<InviteAgentsModalProps> = ({
  isOpen,
  onClose,
  availableAgents,
  onAdd,
  onAddAll,
}) => {
  if (!isOpen) return null;

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={handleBackdropClick}
    >
      <div className="text-roomy w-full max-w-md rounded-xl border border-slate-700/70 bg-slate-800 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-700/70 px-5 py-3.5">
          <h2 className="text-[15px] font-semibold text-slate-100">Invite agents</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {availableAgents.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-slate-400">Every agent is already here.</p>
        ) : (
          <ul className="max-h-80 divide-y divide-slate-700/60 overflow-y-auto">
            {availableAgents.map((agent) => (
              <li key={agent.id} className="flex items-center gap-3 px-5 py-2.5">
                {agent.agentConfig?.character ? (
                  <AgentSprite
                    status={(agent.agentRuntime?.status as any) || 'idle'}
                    character={agent.agentConfig.character as any}
                    size={28}
                    className="shrink-0"
                  />
                ) : (
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-700">
                    <Bot className="h-4 w-4 text-slate-300" />
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{agent.name}</span>
                <button type="button" onClick={() => onAdd(agent.id)} className={SECONDARY_BUTTON}>
                  Add
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="flex justify-end gap-2 border-t border-slate-700/70 px-5 py-3">
          <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
            Close
          </button>
          {availableAgents.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onAddAll();
                onClose();
              }}
              className={PRIMARY_BUTTON}
            >
              Add all
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
