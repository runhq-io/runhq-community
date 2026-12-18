import { describe, it, expect } from 'vitest';
import { healLegacyPlanner } from './service.js';

describe('healLegacyPlanner', () => {
  it('excises planner, rewires inbound to its downstream entry, drops dangling edges', () => {
    const def = { nodes: [
      { id: 'js', type: 'trigger', data: { kind: 'job-started' } },
      { id: 'pl', type: 'chat', data: { instructions: "Read the user's goal. Decide one-shot vs. structured.\nX" } },
      { id: 'cron', type: 'trigger', data: { kind: 'cron', schedule: '0 9 * * *' } },
      { id: 'gen', type: 'chat', data: { instructions: 'Generate a blog article.' } },
      { id: 'end', type: 'end', data: {} },
    ], edges: [
      { id: 'e1', source: 'js', target: 'pl' }, { id: 'e2', source: 'pl', target: 'gen' },
      { id: 'e3', source: 'cron', target: 'gen' }, { id: 'e4', source: 'gen', target: 'end' },
    ] } as any;
    const h = healLegacyPlanner(def);
    expect(h.nodes.some((n: any) => n.id === 'pl')).toBe(false);
    const jsOut = h.edges.filter((e: any) => e.source === 'js');
    expect(jsOut).toHaveLength(1); expect(jsOut[0]!.target).toBe('gen');
    expect(h.edges.some((e: any) => e.source === 'pl' || e.target === 'pl')).toBe(false);
    expect(h.edges.some((e: any) => e.source === 'cron' && e.target === 'gen')).toBe(true);
  });
  it('no-op for a clean graph', () => {
    const def = { nodes: [{ id: 'js', type: 'trigger', data: { kind: 'job-started' } }, { id: 'end', type: 'end', data: {} }],
      edges: [{ id: 'e1', source: 'js', target: 'end' }] } as any;
    expect(healLegacyPlanner(def)).toEqual(def);
  });
});
