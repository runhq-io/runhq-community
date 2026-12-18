/**
 * Runtime-side tool-failure reflection message. Mirrors the
 * [REFLECTION:TOOL_FAILURE] format in server/src/workflow/runReflection.ts.
 * Duplicated (not imported) because packages/runtime is a lower-level
 * package and must not depend on server/. Keep the prefix + action block
 * byte-identical to the server builder so the agent sees one consistent
 * format regardless of which layer injected it.
 */
export function buildToolFailureReflection(args: {
  failingTool: string;
  error: string;
  currentNodeId: string;
  consecutiveFailures: number;
}): string {
  const truncate = (s: string, max: number) => (s.length > max ? s.slice(0, max) + '…' : s);
  const ACTION_BLOCK = [
    'Choose ONE action:',
    '  1. `modify_workflow` — the pipeline shape is wrong; restructure (add/remove nodes, change config).',
    '  2. `route` — the pipeline shape is fine but this node should take a different outgoing edge.',
    '  3. `ask_user` — you need new information from the user (credential, choice, clarification).',
    '  4. continue without action — the current path is correct and just needs more time. Use this sparingly.',
  ].join('\n');
  return [
    `[REFLECTION:TOOL_FAILURE] Tool ${args.failingTool} has failed ${args.consecutiveFailures} consecutive times in node ${args.currentNodeId}.`,
    `Error: ${truncate(args.error, 400)}`,
    '',
    'Reflect: is this transient or structural? Is the tool config wrong (URL/auth/path)? Should the pipeline shape change?',
    '',
    ACTION_BLOCK,
  ].join('\n');
}
