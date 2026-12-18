/**
 * Workflow-event chat rendering helpers
 *
 * Extracted from `ToolAgentChat.tsx` so the rendering + coalescing logic is
 * unit-testable without mounting the full chat surface (which depends on
 * many Zustand stores). The actual `ToolAgentChat` component re-exports
 * and uses these primitives.
 *
 * Part of the workflow control room (Chat Broadcaster — Chat-as-Log;
 * control-room M3).
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';

/**
 * Minimal subset of `TextMessage` used by the workflow-event rendering
 * pipeline. Defined here (not imported from ToolAgentChat) to avoid the
 * circular dependency that would arise if ToolAgentChat re-exported
 * WorkflowEventLine while also importing `TextMessage` from this module.
 *
 * The full `TextMessage` in ToolAgentChat is structurally compatible
 * with this shape — just wider.
 */
export interface WorkflowEventTextMessage {
  id: string;
  type:
    | 'user'
    | 'agent'
    | 'thinking'
    | 'error'
    | 'workflow_event'
    // Operator system-message variants (M5+). Listed here to keep the
    // narrower WorkflowEventTextMessage shape structurally assignable from
    // ToolAgentChat's wider TextMessage discriminated union.
    | 'operator_phase'
    | 'operator_thinking'
    | 'operator_plan'
    | 'operator_question'
    | 'operator_summary';
  content: string;
  workflowEvent?: {
    runId: string;
    nodeId: string | null;
    type: string;
    seq: number | null;
    occurredAt: number;
  };
  i18nKey?: string;
  i18nParams?: Record<string, unknown>;
}

/**
 * Recursively resolve nested-key params: a value of the shape
 * `{ key: 'workflow_event.trigger_kind.cron' }` becomes the localized
 * string for that key. This lets the broadcaster stamp i18n keys for
 * sub-strings (e.g. trigger labels) without the client carrying
 * locale-aware mapping logic.
 */
export function resolveNestedKeys(
  params: Record<string, unknown>,
  // i18next's TFunction is heavily overloaded; we only need (key, opts) -> string.
  t: (key: string, opts?: Record<string, unknown>) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v && typeof v === 'object' && 'key' in v && typeof (v as { key: unknown }).key === 'string') {
      out[k] = t((v as { key: string }).key);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Threshold below which consecutive (step.started, step.finished) pairs
 * for the same node collapse into a single `_coalesced` line. Keeps
 * sub-100ms steps from spamming the chat surface (e.g. branch evaluation,
 * router routing) while still showing the user that the step ran.
 */
export const COALESCE_THRESHOLD_MS = 100;

/**
 * Pure function: given the unfiltered base array of TextMessages, collapse
 * consecutive (step.started, step.finished) pairs for the same node when
 * `durationMs < COALESCE_THRESHOLD_MS`. The collapsed line uses the
 * `workflow_event.step_finished_coalesced` i18n key.
 *
 * The server emits both events normally — only the visual shrinks.
 */
export function coalesceStepPairs<M extends WorkflowEventTextMessage>(base: M[]): M[] {
  const out: M[] = [];
  for (let i = 0; i < base.length; i++) {
    const cur = base[i];
    const next = base[i + 1];
    if (
      cur.type === 'workflow_event' &&
      cur.workflowEvent?.type === 'workflow.step.started' &&
      next?.type === 'workflow_event' &&
      next.workflowEvent?.type === 'workflow.step.finished' &&
      cur.workflowEvent.runId === next.workflowEvent.runId &&
      cur.workflowEvent.nodeId === next.workflowEvent.nodeId &&
      typeof next.i18nParams?.durationMs === 'number' &&
      (next.i18nParams.durationMs as number) < COALESCE_THRESHOLD_MS
    ) {
      // Replace both with one combined line.
      out.push({
        ...next,
        i18nKey: 'workflow_event.step_finished_coalesced',
        i18nParams: {
          nodeLabel: next.i18nParams.nodeLabel,
          durationMs: next.i18nParams.durationMs,
        },
      });
      i += 1; // skip the next
    } else {
      out.push(cur);
    }
  }
  return out;
}

/**
 * Renders a single `role: 'system'` workflow-event message. Subdued
 * monospace row by spec; clicking a node-bound row dispatches a
 * `workflow:focus-node` CustomEvent — the canvas (M2) subscribes to this.
 */
export function WorkflowEventLine({
  message,
  onFocusNode,
}: {
  message: WorkflowEventTextMessage;
  onFocusNode: (nodeId: string, runId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const wf = message.workflowEvent;

  // Adapter for resolveNestedKeys: i18next's TFunction is heavily
  // overloaded but we only need (key, opts?) -> string.
  const tString = (key: string, opts?: Record<string, unknown>): string =>
    t(key, opts ?? {}) as unknown as string;

  // Render the body via i18n when key + params are present (preferred:
  // localized + reactive to language changes); fall back to the
  // server-rendered English content otherwise.
  const body = message.i18nKey
    ? tString(message.i18nKey, {
        ...resolveNestedKeys(message.i18nParams ?? {}, tString),
        defaultValue: message.content,
      })
    : message.content;

  const handleClick = () => {
    if (wf?.nodeId && wf.runId) onFocusNode(wf.nodeId, wf.runId);
  };

  const isClickable = !!wf?.nodeId;

  return (
    <div
      className={`px-3 py-1 my-0.5 text-xs leading-snug font-mono text-slate-400 select-text ${isClickable ? 'cursor-pointer hover:bg-slate-800/40' : ''}`}
      role={isClickable ? 'button' : undefined}
      tabIndex={isClickable ? 0 : undefined}
      onClick={isClickable ? handleClick : undefined}
      onKeyDown={isClickable ? (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick(); }
      } : undefined}
      title={isClickable ? tString('workflow_event.click_to_focus') : undefined}
      data-workflow-event-type={wf?.type}
      data-workflow-event-runid={wf?.runId}
      data-workflow-event-nodeid={wf?.nodeId ?? undefined}
    >
      {body}
    </div>
  );
}

/**
 * A whole workflow RUN (its trigger → step → completion event lines) rendered as
 * a single COLLAPSED row by default — the run timeline is diagnostic noise for
 * the non-technical reader who just wants the conversation. The collapsed header
 * summarizes the run ("Run · <trigger> · <duration>"); clicking expands the full
 * event timeline (the same WorkflowEventLine rows) for anyone who wants detail.
 */
export function WorkflowRunGroup({
  events,
  onFocusNode,
  defaultOpen = false,
}: {
  events: WorkflowEventTextMessage[];
  onFocusNode: (nodeId: string, runId: string) => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = React.useState(defaultOpen);
  const tString = (key: string, opts?: Record<string, unknown>): string => t(key, opts ?? {}) as unknown as string;

  const started = events.find((e) => e.workflowEvent?.type === 'workflow.run.started');
  const finished = events.find((e) => e.workflowEvent?.type === 'workflow.run.finished');

  // Trigger label — resolve the nested-key param stamped by the broadcaster.
  let triggerLabel = '';
  const tkl = started?.i18nParams?.triggerKindLabel;
  if (tkl && typeof tkl === 'object' && 'key' in tkl && typeof (tkl as { key: unknown }).key === 'string') {
    triggerLabel = tString((tkl as { key: string }).key);
  }

  // Outcome — duration on success, else a short status, else "running…".
  let outcome = '';
  if (!finished) {
    outcome = tString('workflow_event.run_group_running', { defaultValue: 'running…' });
  } else if (finished.i18nKey === 'workflow_event.run_finished_success' && typeof finished.i18nParams?.totalMs === 'number') {
    outcome = `${finished.i18nParams.totalMs}ms`;
  } else if (finished.i18nKey === 'workflow_event.run_finished_failed') {
    outcome = tString('workflow_event.run_group_failed', { defaultValue: 'failed' });
  } else if (finished.i18nKey === 'workflow_event.run_finished_cancelled') {
    outcome = tString('workflow_event.run_group_cancelled', { defaultValue: 'cancelled' });
  }

  const summary = [tString('workflow_event.run_group_label', { defaultValue: 'Run' }), triggerLabel, outcome]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="my-0.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 px-3 py-1 text-xs leading-snug font-mono text-slate-500 hover:text-slate-300 hover:bg-slate-800/40 rounded select-text text-left"
      >
        <ChevronRight className={`w-3 h-3 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="truncate">{summary}</span>
      </button>
      {open && (
        <div className="ml-3 border-l border-slate-800/80">
          {events.map((e) => (
            <WorkflowEventLine key={e.id} message={e} onFocusNode={onFocusNode} />
          ))}
        </div>
      )}
    </div>
  );
}
