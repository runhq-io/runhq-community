import { describe, it, expect } from 'vitest';
import { addWidgetMessageTriggerToDefinition } from './migrateWidgetMessageTrigger.js';

const coderGraph = JSON.stringify({
  nodes: [
    { id: 'tr', type: 'trigger', data: { kind: 'job-started' } },
    { id: 'wt', type: 'worktree', data: {} },
    { id: 'term', type: 'terminal', data: { terminalId: 'terminal_1', command: 'claude ...' } },
  ],
  edges: [{ id: 'e1', source: 'tr', target: 'wt' }, { id: 'e2', source: 'wt', target: 'term' }],
});

describe('addWidgetMessageTriggerToDefinition', () => {
  it('adds a widget-message trigger wired to the terminal node', () => {
    const out = addWidgetMessageTriggerToDefinition(coderGraph);
    expect(out).not.toBeNull();
    const def = JSON.parse(out!);
    const wm = def.nodes.find((n: any) => n.type === 'trigger' && n.data.kind === 'widget-message');
    expect(wm).toBeTruthy();
    const term = def.nodes.find((n: any) => n.type === 'terminal');
    expect(def.edges.some((e: any) => e.source === wm.id && e.target === term.id)).toBe(true);
  });

  it('is idempotent (returns null when the trigger already exists)', () => {
    const once = addWidgetMessageTriggerToDefinition(coderGraph)!;
    expect(addWidgetMessageTriggerToDefinition(once)).toBeNull();
  });

  it('returns null for a non-coder graph (no worktree+terminal)', () => {
    expect(addWidgetMessageTriggerToDefinition(JSON.stringify({ nodes: [{ id: 't', type: 'trigger', data: { kind: 'job-started' } }], edges: [] }))).toBeNull();
  });
});
