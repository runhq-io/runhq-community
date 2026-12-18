import type { WorkflowDefinition } from '@runhq/server-protocol';
import { validateDefinition } from './validation';

/**
 * The canvas half of a job's Run gate (see workflowRunControlStore): which
 * trigger a Run press fires, and why it can't fire right now. One rule, read
 * by both the mounted graph editor (from its live, possibly unsaved canvas)
 * and the job view while the graph has never been opened (from the stored
 * definition), so the two can never disagree on what Run does.
 */
export interface CanvasRunGate {
  triggerNodeId?: string;
  disabledReason?: string;
}

/** The trigger a Run press fires: the job-started trigger, then cron, then any trigger. */
export function pickRunTrigger(nodes: WorkflowDefinition['nodes']): string | undefined {
  const triggers = nodes.filter(n => n.type === 'trigger');
  const kind = (n: (typeof triggers)[number]) => (n.data as { kind?: string }).kind;
  return (
    triggers.find(n => kind(n) === 'job-started') ??
    triggers.find(n => kind(n) === 'cron') ??
    triggers[0]
  )?.id;
}

/**
 * Why Run is disabled, or undefined when it may fire: never while a run is in
 * progress (no concurrent runs), on an invalid graph, or while a save is in
 * flight (the run would fork a stale persisted definition).
 */
export function runDisabledReason(state: { runInProgress?: boolean; validationError?: string | null; saving?: boolean }): string | undefined {
  if (state.runInProgress) return 'A run is already in progress — wait for it to finish';
  if (state.validationError) return `Can't run: ${state.validationError}`;
  if (state.saving) return 'Saving changes…';
  return undefined;
}

/**
 * The gate for a stored definition — what the editor would report for it the
 * moment it mounted, with no local edit and no save in flight.
 */
export function storedRunGate(definition: WorkflowDefinition, runInProgress: boolean): CanvasRunGate {
  const validation = validateDefinition(definition);
  return {
    triggerNodeId: pickRunTrigger(definition.nodes),
    disabledReason: runDisabledReason({ runInProgress, validationError: validation.ok ? null : validation.error }),
  };
}
