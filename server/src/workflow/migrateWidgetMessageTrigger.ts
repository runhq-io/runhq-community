/**
 * One-time data-migration helper: add a `widget-message` trigger node wired
 * to the terminal node for coder graphs (worktree + terminal) that lack it.
 *
 * Coder agents can be woken by a widget message mid-job. The trigger node must
 * be present in the stored graph so the runtime can route the event correctly.
 * Agent graphs are snapshotted at creation, so existing agents need this added.
 *
 * Pure function (JSON string in → JSON string out) so the transformation is
 * unit-testable without a database; db/index.ts applies it under a PRAGMA
 * user_version step to every agent_workflows row exactly once.
 */

interface LooseNode { id?: string; type?: string; data?: any }

/**
 * Add a `widget-message` trigger wired to the terminal node, for coder graphs
 * (worktree + terminal) that lack it. Returns the new JSON, or null if no
 * change is needed (not a coder graph, or trigger already present).
 */
export function addWidgetMessageTriggerToDefinition(definitionJson: string): string | null {
  let def: { nodes?: LooseNode[]; edges?: Array<{ id?: string; source?: string; target?: string }> };
  try { def = JSON.parse(definitionJson); } catch { return null; }
  const nodes = Array.isArray(def.nodes) ? def.nodes : null;
  const edges = Array.isArray(def.edges) ? def.edges : null;
  if (!nodes || !edges) return null;

  const terminal = nodes.find((n) => n?.type === 'terminal');
  const hasWorktree = nodes.some((n) => n?.type === 'worktree');
  if (!terminal?.id || !hasWorktree) return null; // not a coder graph

  if (nodes.some((n) => n?.type === 'trigger' && n.data?.kind === 'widget-message')) return null; // already present

  const wmId = `trigger_wm_${terminal.id}`;
  nodes.push({ id: wmId, type: 'trigger', data: { kind: 'widget-message' } });
  edges.push({ id: `edge_wm_${terminal.id}`, source: wmId, target: terminal.id });
  return JSON.stringify(def);
}
