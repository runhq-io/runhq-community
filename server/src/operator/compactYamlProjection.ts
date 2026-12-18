import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';

export interface CompactProjectionInput {
  workflowId: string;
  version: number;
  definition: WorkflowDefinition;
}

/**
 * Compact YAML-ish projection of a WorkflowDefinition for inclusion in the
 * Operator's per-turn system prompt. Goal: brevity + structural legibility.
 *
 * Excludes presentational fields (position, style, color, width, height,
 * comment) so identical workflow logic produces identical projection text
 * — required for the prompt-cache breakpoint to be stable.
 *
 * Each node renders as `<id>: {kind: <kind-suffix>, <semantic fields>}`.
 * Each edge as `- <source> → <target>`, with `(default)` or `(description)`
 * appended for edges that carry that metadata.
 */
export function compactYamlProjection(input: CompactProjectionInput): string {
  const { workflowId, version, definition } = input;
  const lines: string[] = [];
  lines.push(`workflow: ${workflowId} (v${version})`);

  if (definition.nodes.length > 0) {
    lines.push('nodes:');
    for (const node of definition.nodes) {
      lines.push(`  ${node.id}: ${renderNodeBody(node)}`);
    }
  }

  if (definition.edges.length > 0) {
    lines.push('edges:');
    for (const edge of definition.edges) {
      lines.push(`  - ${renderEdge(edge)}`);
    }
  }

  return lines.join('\n');
}

function renderNodeBody(node: WorkflowNode): string {
  switch (node.type) {
    case 'trigger': {
      const d = node.data;
      switch (d.kind) {
        case 'job-started': return `{kind: trigger.job-started}`;
        case 'cron':        return `{kind: trigger.cron, schedule: "${d.schedule}"${d.timezone ? `, timezone: "${d.timezone}"` : ''}}`;
        case 'webhook':     return `{kind: trigger.webhook}`;
      }
      // Exhaustive — TS narrows above, but keep a fallback for runtime safety.
      return `{kind: trigger}`;
    }
    case 'terminal': {
      const d = node.data;
      const parts = [`kind: terminal`, `command: "${escapeQuotes(d.command)}"`];
      if (d.terminalId) parts.push(`terminalId: "${escapeQuotes(d.terminalId)}"`);
      if (d.cwd) parts.push(`cwd: "${escapeQuotes(d.cwd)}"`);
      if (d.instructions) parts.push(`instructions: "${escapeQuotes(truncate(d.instructions, 80))}"`);
      return `{${parts.join(', ')}}`;
    }
    case 'http': {
      const d = node.data;
      const parts = [`kind: http`, `method: ${d.method}`, `url: "${escapeQuotes(d.url)}"`];
      if (d.headers && Object.keys(d.headers).length > 0) parts.push(`headers: ${JSON.stringify(d.headers)}`);
      if (d.body !== undefined) parts.push(`body: ${typeof d.body === 'string' ? `"${escapeQuotes(d.body)}"` : JSON.stringify(d.body)}`);
      if (d.instructions) parts.push(`instructions: "${escapeQuotes(truncate(d.instructions, 80))}"`);
      return `{${parts.join(', ')}}`;
    }
    case 'file': {
      const d = node.data;
      const parts = [`kind: file`, `op: ${d.op}`, `path: "${escapeQuotes(d.path)}"`];
      if (d.content !== undefined) parts.push(`content: "${escapeQuotes(truncate(d.content, 80))}"`);
      if (d.instructions) parts.push(`instructions: "${escapeQuotes(truncate(d.instructions, 80))}"`);
      return `{${parts.join(', ')}}`;
    }
    case 'end': {
      const d = node.data;
      const parts = [`kind: end`];
      if (d.label) parts.push(`label: "${escapeQuotes(d.label)}"`);
      return `{${parts.join(', ')}}`;
    }
  }
  // Fallback for unknown node types — defensive, should be unreachable
  // given the discriminated union, but keeps the projection from crashing
  // on stale or future-versioned data.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyNode = node as any;
  return `{kind: ${anyNode.type}}`;
}

function renderEdge(edge: WorkflowEdge): string {
  const base = `${edge.source} → ${edge.target}`;
  const tag = edgeTag(edge);
  return tag ? `${base} (${tag})` : base;
}

function edgeTag(edge: WorkflowEdge): string | null {
  if (edge.data?.isDefault) return 'default';
  if (edge.data?.description) return edge.data.description;
  return null;
}

function escapeQuotes(s: string): string {
  return s.replace(/"/g, '\\"');
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}
