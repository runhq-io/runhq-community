export interface RunWorkflowDeps {
  /** Service-injected: creates a job + fires the workflow, resolves to runId or null. */
  fireRun: () => Promise<string | null>;
}

export const runWorkflowToolDefinition = {
  name: 'run_workflow',
  description:
    'Start a run of the workflow currently designed for this agent. Use ONLY when the user ' +
    'wants the pipeline to execute now. To CHANGE the pipeline use modify_workflow instead.',
  input_schema: {
    type: 'object' as const,
    properties: { reason: { type: 'string', description: 'Why a run is being started now.' } },
    required: ['reason'],
  },
};

export async function handleRunWorkflow(
  _input: { reason: string },
  deps: RunWorkflowDeps,
): Promise<{ ok: true; runId: string } | { ok: false; error: string }> {
  const runId = await deps.fireRun();
  if (!runId) return { ok: false, error: 'workflow could not be started (no trigger node)' };
  return { ok: true, runId };
}
