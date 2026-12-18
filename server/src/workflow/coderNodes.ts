/**
 * The coder nodes of a workflow graph — the terminal nodes that launch a
 * coding agent (Claude Code / Codex), each carrying the coder's kind and cwd.
 */

import type { WorkflowDefinition, WorkflowNode } from '@runhq/server-protocol';
import type { CoderKind } from './executors/liveCoderDelivery.js';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;
export type CoderNode = TermNode & { data: { liveCoder: { kind: CoderKind } } };

export function coderNodesOf(definition: WorkflowDefinition): CoderNode[] {
  return definition.nodes.filter((n): n is CoderNode => n.type === 'terminal' && !!n.data.liveCoder?.kind);
}

/**
 * The coder a workflow launches — the kind of its first coder node — or null
 * when the graph runs no coding agent. What an agent can DO is its graph, not
 * its name or the template it was created from (a custom graph may have
 * replaced the template's coder).
 */
export function workflowCoderKind(definition: WorkflowDefinition): CoderKind | null {
  return coderNodesOf(definition)[0]?.data.liveCoder.kind ?? null;
}
