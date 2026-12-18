/**
 * Builds the [REFLECTION:*] message injected into an agent's active loop
 * when the run goes off the rails (stall, repeated tool failure). Same model,
 * prompt shift — per Reflexion (Shinn et al. NeurIPS 2023): verbal self-
 * feedback outperforms a separate critic agent for this class of recovery.
 *
 * The [REFLECTION:KIND] prefix is load-bearing: AgentRun's active-loop
 * handle pattern-matches `^\[(BAD_ROUTE|STALL|REFLECTION)\]` to surface
 * the message via peekQueuedReflection (see engine.ts ActiveLoopHandle).
 */

export interface StallReflectionInput {
  kind: 'stall';
  stallSeconds: number;
  currentNodeId: string;
  lastToolResult?: string;
}

export interface ToolFailureReflectionInput {
  kind: 'tool-failure';
  failingTool: string;
  error: string;
  currentNodeId: string;
  consecutiveFailures: number;
}

export type ReflectionInput = StallReflectionInput | ToolFailureReflectionInput;

const ACTION_BLOCK = [
  'Choose ONE action:',
  '  1. `modify_workflow` — the pipeline shape is wrong; restructure (add/remove nodes, change config).',
  '  2. `route` — the pipeline shape is fine but this node should take a different outgoing edge.',
  '  3. `ask_user` — you need new information from the user (a choice, a clarification, or a request to add a named Secret Variable referenced as `{{secret.NAME}}`).',
  '  4. continue without action — the current path is correct and just needs more time. Use this sparingly.',
].join('\n');

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

export function buildReflectionMessage(input: ReflectionInput): string {
  if (input.kind === 'stall') {
    return [
      `[REFLECTION:STALL] No tool output for ${input.stallSeconds} seconds in node ${input.currentNodeId}.`,
      input.lastToolResult
        ? `Last tool result: ${truncate(input.lastToolResult, 400)}`
        : 'No prior tool output captured.',
      '',
      'Reflect: is the run stuck because the pipeline is wrong, or just slow? Are you waiting on something that will not come?',
      '',
      ACTION_BLOCK,
    ].join('\n');
  }
  return [
    `[REFLECTION:TOOL_FAILURE] Tool ${input.failingTool} has failed ${input.consecutiveFailures} consecutive times in node ${input.currentNodeId}.`,
    `Error: ${truncate(input.error, 400)}`,
    '',
    'Reflect: is this transient or structural? Is the tool config wrong (URL/auth/path)? Should the pipeline shape change?',
    '',
    ACTION_BLOCK,
  ].join('\n');
}
