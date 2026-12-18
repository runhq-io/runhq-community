/**
 * Operator-message chat rendering helpers.
 *
 * Renders the two `system`-role message variants emitted by the M5
 * OperatorService:
 *   - `operator_phase` — single subdued line (▸ Understanding… / Executing… /
 *     Reporting… / Turn failed / Turn cancelled).
 *   - `operator_thinking` — collapsible block with the model's extended
 *     thinking content.
 *
 * Part of the workflow control room (M5 — Operator Foundation; D10 phase
 * machine + D21 extended thinking).
 */

import React, { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';

export type OperatorPhase =
  | 'understand'
  | 'execute'
  | 'report'
  | 'failed'
  | 'cancelled';

export interface OperatorPhaseLineProps {
  phase: OperatorPhase;
  /** Failure reason for `failed` phase. Ignored for other phases. */
  error?: string;
}

/**
 * Subdued single line announcing the current Operator phase. Click is a
 * no-op (this is presentational); the underlying message is system-role
 * and never has a click target.
 */
export function OperatorPhaseLine({ phase, error }: OperatorPhaseLineProps): React.ReactElement {
  const { t } = useTranslation('chat');
  const text = t(`operator_phase.${phase}`, error ? { error } : {});
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={`operator-phase-${phase}`}
      className="px-4 py-1 text-xs text-slate-500 dark:text-slate-400 font-mono select-none"
    >
      {text}
    </div>
  );
}

export interface OperatorThinkingProps {
  content: string;
  totalTokens: number;
}

/**
 * Collapsible thinking block. Default: collapsed. Toggles on click /
 * keyboard activation; expanded body renders the reasoning as muted grey
 * text behind a left vertical rule, scrollable so long traces stay bounded.
 */
export function OperatorThinking({
  content,
  totalTokens,
}: OperatorThinkingProps): React.ReactElement {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  const onToggle = useCallback(() => setExpanded((v) => !v), []);

  // Allow Esc to collapse when focus is on the toggle.
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === 'Escape' && expanded) {
        e.preventDefault();
        setExpanded(false);
      }
    },
    [expanded],
  );

  return (
    <div className="px-4 py-1 text-xs">
      <button
        type="button"
        onClick={onToggle}
        onKeyDown={onKeyDown}
        aria-expanded={expanded}
        aria-label={expanded ? t('operator_thinking.collapse') : t('operator_thinking.expand')}
        data-testid="operator-thinking-toggle"
        className="flex items-center gap-1 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
        )}
        <span>{t('operator_thinking.header', { tokens: totalTokens })}</span>
      </button>
      {expanded && (
        <div
          data-testid="operator-thinking-body"
          className="mt-1 border-l-2 border-slate-700 pl-3 text-[13px] leading-snug whitespace-pre-wrap text-slate-500 dark:text-slate-400 max-h-[40vh] overflow-y-auto"
        >
          {content}
        </div>
      )}
    </div>
  );
}
