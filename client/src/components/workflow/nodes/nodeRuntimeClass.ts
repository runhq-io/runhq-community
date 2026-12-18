import type { NodeRuntimeState } from '../../../stores/useWorkflowStateStore';

/**
 * Execution is a transient spotlight, not stored per-node state. The only
 * runtime signal painted on a node is "this node is executing right now".
 * Every other state (idle/pending/success/error/skipped) renders at the
 * node's resting type color — pass/fail history lives in the run log, not
 * on a graph that may loop.
 */
export function runtimeStateToClass(
  state: NodeRuntimeState,
  reducedMotion: boolean,
): string {
  if (state !== 'running') return '';
  return reducedMotion ? 'wf-active wf-active-reduced-motion' : 'wf-active';
}

/** i18n key for ARIA / a11y announcements (screen readers still hear every
 * transition; this is not visual clutter). */
export function runtimeStateToA11yKey(state: NodeRuntimeState): string {
  return `canvas.state.${state}`;
}
