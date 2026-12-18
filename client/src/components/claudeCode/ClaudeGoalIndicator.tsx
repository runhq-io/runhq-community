/**
 * The conversation's `/goal` (ClaudeRenderState.goal), above the composer:
 * the condition the coder keeps working toward, how many times the CLI's check
 * found it not yet met, and what that check last said. Clear sends the CLI's
 * own `/goal clear`. How it ended — met, or judged impossible — stays until
 * the reader dismisses it; a cleared goal simply goes.
 */
import React, { useState } from 'react';
import { Check, Loader2, Target, X, XCircle } from 'lucide-react';
import type { ClaudeGoal } from '@runhq/ui';

export interface ClaudeGoalIndicatorProps {
  goal: ClaudeGoal;
  /** Send `/goal clear`; absent where this surface cannot send. */
  onClear?: () => Promise<void>;
  className?: string;
}

/** Which ended goal the reader has dismissed — by what it was and how it ended. */
const endKey = (goal: ClaudeGoal) => `${goal.state}:${goal.condition}:${goal.setAt ?? ''}`;

export const ClaudeGoalIndicator: React.FC<ClaudeGoalIndicatorProps> = ({ goal, onClear, className }) => {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  if (goal.state === 'cleared') return null;
  if (goal.state !== 'active' && dismissed === endKey(goal)) return null;

  const checks = goal.checks === 1 ? '1 check' : `${goal.checks} checks`;
  const label = goal.state === 'met' ? 'Goal met' : goal.state === 'failed' ? 'Goal not reachable' : 'Goal';
  const detail = goal.state === 'active'
    ? goal.checks > 0 ? `${checks} · ${goal.lastReason ?? ''}` : 'not checked yet'
    : goal.lastReason ?? '';
  return (
    <div
      className={`flex items-center gap-2 min-w-0 text-[12px] leading-5 ${className ?? ''}`}
      data-testid="goal-indicator"
      data-state={goal.state}
      title={[goal.condition, goal.lastReason].filter(Boolean).join('\n\n')}
    >
      {goal.state === 'met' ? (
        <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
      ) : goal.state === 'failed' ? (
        <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-300" />
      ) : (
        <Target className="h-3.5 w-3.5 shrink-0 text-amber-300" />
      )}
      <span className="shrink-0 font-medium text-slate-300">{label}</span>
      <span className="min-w-0 truncate text-slate-200">{goal.condition}</span>
      {detail && <span className="min-w-0 flex-1 truncate text-slate-500">{detail}</span>}
      {goal.state === 'active' ? (
        onClear && (
          <button
            type="button"
            disabled={clearing}
            onClick={async () => {
              setClearing(true);
              try {
                await onClear();
              } finally {
                setClearing(false);
              }
            }}
            className="ml-auto flex shrink-0 items-center gap-1 rounded px-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50"
          >
            {clearing && <Loader2 className="h-3 w-3 animate-spin" />}
            Clear
          </button>
        )
      ) : (
        <button type="button" aria-label="Dismiss" onClick={() => setDismissed(endKey(goal))} className="ml-auto shrink-0 rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200">
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
};
