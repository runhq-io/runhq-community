/**
 * Discriminator threaded through handleModifyWorkflow and its callers so the
 * same handler serves both job-time graph mutations (against jobWorkflows) and
 * template-editing mutations (against agentWorkflows). Branching is confined
 * to four boundary phases; the validation/apply core is target-agnostic.
 */
export type WorkflowEditTarget =
  | { kind: 'job'; jobId: string; agentEntityId: string | null; runId: string; nodeId: string }
  | { kind: 'template'; agentEntityId: string };

export const isJobTarget = (t: WorkflowEditTarget): t is Extract<WorkflowEditTarget, { kind: 'job' }> =>
  t.kind === 'job';

export const isTemplateTarget = (t: WorkflowEditTarget): t is Extract<WorkflowEditTarget, { kind: 'template' }> =>
  t.kind === 'template';
