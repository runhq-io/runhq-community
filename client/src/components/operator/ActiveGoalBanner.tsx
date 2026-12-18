/**
 * ActiveGoalBanner (M8 D20).
 *
 * Slim sticky banner mounted directly under the channel header that
 * surfaces the Operator's Active Goal for a channel. Reads from
 * `operatorChannelStore.activeGoals[channelId]`:
 *
 *   - `undefined` (slot not yet hydrated): renders nothing.
 *   - `null`      (explicitly no goal):    renders nothing.
 *   - present:                              renders goal + status pill +
 *                                           actor attribution + Clear button.
 *
 * The Clear button does not directly mutate state — per the V1 design,
 * clicking it dispatches a templated chat message (`"clear the active goal"`)
 * back into the channel. The Operator turn that picks up the message then
 * calls `clear_active_goal`, which fans out an `agent:active_goal` WS frame
 * that clears the store slot.
 */
import React, { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Target, X } from 'lucide-react';
import { useOperatorChannelStore, type ActiveGoal } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';

export interface ActiveGoalBannerProps {
  /**
   * Channel id (also the agent id for agent-as-channel surfaces). Drives
   * both the store-slot lookup and the hydration call. Banner is a no-op
   * when this is falsy.
   */
  channelId: string;
  /**
   * Send the templated clear message into the channel. Provided by the
   * parent (typically `ToolAgentChat`) which owns the actual chat-send
   * pathway (queueMessage / start / resume depending on agent state). The
   * banner stays decoupled from that complexity.
   */
  onSendChatMessage?: (text: string) => void | Promise<void>;
}

const CLEAR_TEMPLATE = 'clear the active goal';

export const ActiveGoalBanner: React.FC<ActiveGoalBannerProps> = ({
  channelId,
  onSendChatMessage,
}) => {
  const { t } = useTranslation('chat');
  const goal = useOperatorChannelStore((s) => s.activeGoals[channelId]);
  const fetchInitialState = useOperatorChannelStore((s) => s.fetchInitialState);
  const currentUserId = useAuthStore((s) => s.user?.id);

  // Hydrate once per channelId. The store is keyed by channelId, so swapping
  // channels in the same component instance triggers a fresh fetch.
  useEffect(() => {
    if (!channelId) return;
    fetchInitialState(channelId);
  }, [channelId, fetchInitialState]);

  const statusLabel = useMemo(() => {
    if (!goal) return '';
    switch (goal.status) {
      case 'in_progress':
        return t('operator_active_goal.status_in_progress');
      case 'paused':
        return t('operator_active_goal.status_paused');
      case 'done':
        return t('operator_active_goal.status_done');
    }
  }, [goal, t]);

  const attribution = useMemo(() => {
    if (!goal) return '';
    if (goal.setByActorKind === 'user' && goal.setByActorId === currentUserId) {
      return t('operator_active_goal.set_by_you');
    }
    if (goal.setByActorKind === 'operator') {
      return t('operator_active_goal.set_by_operator');
    }
    // A different user set it — we don't have a name resolver in V1; the
    // generic operator-style attribution is the conservative fallback.
    return t('operator_active_goal.set_by_operator');
  }, [goal, currentUserId, t]);

  if (!goal) return null;

  const statusPillClass =
    goal.status === 'in_progress'
      ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30'
      : goal.status === 'paused'
      ? 'bg-amber-500/15 text-amber-300 ring-amber-500/30'
      : 'bg-slate-500/15 text-slate-300 ring-slate-500/30';

  const handleClear = async () => {
    if (!onSendChatMessage) return;
    const ok = window.confirm(t('operator_active_goal.clear_confirm'));
    if (!ok) return;
    try {
      await onSendChatMessage(CLEAR_TEMPLATE);
    } catch (err) {
      console.error('[ActiveGoalBanner] clear send failed:', err);
    }
  };

  return (
    <div
      data-testid="active-goal-banner"
      role="status"
      aria-live="polite"
      className="sticky top-0 z-10 flex items-start gap-2 px-3 py-2 border-b border-slate-700/60 bg-slate-800/70 backdrop-blur shrink-0"
    >
      <Target className="w-3.5 h-3.5 mt-0.5 shrink-0 text-blue-300" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[10px] uppercase tracking-wide text-slate-400">
            {t('operator_active_goal.label')}
          </span>
          <span
            data-testid="active-goal-status"
            className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ring-1 ring-inset ${statusPillClass}`}
          >
            {statusLabel}
          </span>
          <span
            data-testid="active-goal-attribution"
            className="text-[10px] text-slate-500"
          >
            {attribution}
          </span>
        </div>
        <div
          data-testid="active-goal-text"
          className="mt-0.5 text-xs text-slate-200 whitespace-pre-wrap break-words"
        >
          {goal.goal}
        </div>
      </div>
      {onSendChatMessage && (
        <button
          type="button"
          onClick={handleClear}
          data-testid="active-goal-clear"
          className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-slate-300 hover:text-white hover:bg-slate-700/70 transition-colors"
          title={t('operator_active_goal.clear_button')}
        >
          <X className="w-3 h-3" aria-hidden="true" />
          <span>{t('operator_active_goal.clear_button')}</span>
        </button>
      )}
    </div>
  );
};

// Re-export the row type for consumers that want to type their own
// helpers around the banner (e.g. test factories).
export type { ActiveGoal };
