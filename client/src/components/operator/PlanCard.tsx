/**
 * PlanCard (M8 D17).
 *
 * Renders the pinned `operator_plan` chat-message variant. The card surfaces
 * the canonical Plan artifact for an Operator turn: a goal plus an ordered
 * list of steps, each with a status (`pending` | `in_progress` | `done` |
 * `skipped` | `failed`) and optional free-form `evidence` populated when a
 * step transitions.
 *
 * Source of truth: `message.metadata.planSnapshot` — JSON-stringified on the
 * server by `OperatorPlanService` (see `server/src/operator/OperatorPlanService.ts`)
 * and posted/edited in-place via `ChannelService.updateMessageMetadata`. Each
 * `set_plan` / `update_plan_step` tool call triggers a fresh `agent:message`
 * WebSocket push carrying the full snapshot, so PlanCard re-renders entirely
 * from props — it deliberately holds no local state to keep the chat
 * timeline canonical.
 *
 * Variant routing lives in `ToolAgentChat.tsx`; the snapshot is parsed at
 * the routing site and the resulting object is passed to this component.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Mirror of `PlanStepStatus` from `server/src/operator/OperatorPlanService.ts`.
 * Kept in sync by convention — the client doesn't import server types.
 */
export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'skipped'
  | 'failed';

export interface PlanStep {
  id: string;
  description: string;
  status: PlanStepStatus;
  evidence?: string;
}

/**
 * Shape of the JSON parsed out of `metadata.planSnapshot`. Mirrors the
 * server-side snapshot literal in `OperatorPlanService.createPlan` /
 * `updateStep`.
 */
export interface PlanSnapshot {
  id: string;
  goal: string;
  steps: PlanStep[];
}

export interface PlanCardProps {
  plan: PlanSnapshot;
}

/**
 * Glyph used to communicate step status at-a-glance. The pill below the
 * description carries the textual status for screen readers; these are
 * decorative and explicitly `aria-hidden`.
 */
function statusIcon(status: PlanStepStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'in_progress':
      return '→';
    case 'pending':
      return '○';
    case 'skipped':
      return '−';
    case 'failed':
      return '✗';
  }
}

export const PlanCard: React.FC<PlanCardProps> = ({ plan }) => {
  const { t } = useTranslation('chat');

  return (
    <article
      role="article"
      data-testid="operator-plan-card"
      className="chat-inline-card chat-inline-card--plan mx-2 my-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-3 py-2 motion-reduce:transition-none"
    >
      <header className="flex items-baseline gap-2 mb-2">
        <span
          data-testid="operator-plan-header"
          className="text-[10px] uppercase tracking-wide text-slate-400"
        >
          {t('operator_plan.header')}
        </span>
        <span className="text-xs text-slate-200 break-words min-w-0">
          <span className="text-slate-400">{t('operator_plan.goal_label')}:</span>{' '}
          <span data-testid="operator-plan-goal">{plan.goal}</span>
        </span>
      </header>
      <ol className="space-y-1.5 list-none p-0 m-0">
        {plan.steps.map((step, idx) => (
          <li
            key={step.id}
            data-testid={`operator-plan-step-${step.id}`}
            data-status={step.status}
            className="flex flex-col gap-0.5"
          >
            <div className="flex items-start gap-2 text-xs text-slate-200">
              <span
                aria-hidden="true"
                data-testid={`operator-plan-step-icon-${step.id}`}
                className="shrink-0 w-4 text-center font-mono text-slate-400"
              >
                {statusIcon(step.status)}
              </span>
              <span className="shrink-0 w-5 text-right tabular-nums text-slate-500">
                {idx + 1}.
              </span>
              <span className="flex-1 min-w-0 break-words whitespace-pre-wrap">
                {step.description}
              </span>
              <span
                data-testid={`operator-plan-step-pill-${step.id}`}
                data-status={step.status}
                className={[
                  'shrink-0 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ring-1 ring-inset',
                  step.status === 'done'
                    ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30'
                    : step.status === 'in_progress'
                    ? 'bg-blue-500/15 text-blue-300 ring-blue-500/30'
                    : step.status === 'pending'
                    ? 'bg-slate-500/15 text-slate-300 ring-slate-500/30'
                    : step.status === 'skipped'
                    ? 'bg-slate-500/10 text-slate-400 ring-slate-500/20'
                    : 'bg-rose-500/15 text-rose-300 ring-rose-500/30',
                ].join(' ')}
              >
                {t(`operator_plan.step_status_${step.status}`)}
              </span>
            </div>
            {step.evidence && (
              <p
                data-testid={`operator-plan-step-evidence-${step.id}`}
                className="ml-11 text-[11px] text-slate-400 whitespace-pre-wrap break-words"
              >
                {step.evidence}
              </p>
            )}
          </li>
        ))}
      </ol>
    </article>
  );
};
