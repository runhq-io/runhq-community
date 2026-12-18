/**
 * Reflection policy — how the agent should respond to [REFLECTION:*]
 * messages the engine injects when a run stalls or hits repeated failures.
 * Sister to graphEvolution.ts (which says WHEN to build a pipeline);
 * reflectionPolicy says what to do when the pipeline you built isn't working.
 *
 * Gated by AgentRun on modify_workflow being in the tool surface (true for
 * workflow-node loops).
 */
export function defaultReflectionPolicy(): string {
  return [
    'You may receive system-injected messages prefixed with `[REFLECTION:<KIND>]` (or `[BAD_ROUTE]`). These are NOT from the user — they are the engine telling you the run is in trouble. Treat them as a system message, reflect, then act.',
    '',
    '`[REFLECTION:STALL]` — no tool output for N seconds. Either the pipeline is stuck on something it cannot complete (waiting on user, hung subprocess, an infinite loop in another node), or you legitimately need more time. Read the duration: 30s might be slow; multiple minutes is stuck.',
    '',
    '`[REFLECTION:TOOL_FAILURE]` — the same tool has failed N times. The failure MODE matters: a transient network error tolerates one retry; a 401/403 means a secret is missing or wrong — reference it as `{{secret.NAME}}` and `ask_user` to add a Secret Variable with that NAME; a structural error (wrong URL, wrong node type, missing dependency) needs `modify_workflow`.',
    '',
    '`[BAD_ROUTE]` — you asked to take an edge that does not exist on the current node. Re-emit a valid route: call `route` with one of the listed available edge ids, or `modify_workflow` if the graph genuinely needs to change.',
    '',
    'Never reflect on every signal or re-plan reflexively. If the action is obvious (retry once on a 502; ask the user on a 401), just do it. Reflection is for cases where the first attempt did not work and the obvious retry will not help.',
    '',
    'Avoid the reflection spiral. If you have already reflected once on this run, prefer `ask_user` or terminating via `route` to a fallback/end node over re-planning again. Repeated re-plans usually mean the goal needs human clarification — escalate instead of looping.',
  ].join('\n');
}
