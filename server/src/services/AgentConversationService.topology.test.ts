import { describe, it, expect, vi } from 'vitest';
import { buildEditorTopology } from './AgentConversationService.js';

describe('buildEditorTopology', () => {
  it('renders real node ids of an existing two-trigger graph', () => {
    const def = {
      nodes: [
        { id: 'js1', type: 'trigger', data: { kind: 'job-started' } },
        { id: 'js2', type: 'trigger', data: { kind: 'job-started' } },
        { id: 'g', type: 'chat', data: { label: 'Gen' } },
      ],
      edges: [{ id: 'e', source: 'js1', target: 'g' }],
    } as any;
    const s = buildEditorTopology({ getForAgent: vi.fn().mockReturnValue({ definition: def }) }, 'a');
    expect(s).toContain('js1');
    expect(s).toContain('js2');
    expect(s).toContain('g');
    expect(s.toLowerCase()).toContain('real node id');
  });

  it('signals empty/fresh when no nodes', () => {
    const s = buildEditorTopology(
      {
        getForAgent: vi.fn().mockReturnValue(null),
        ensureDefaultForAgent: vi.fn().mockReturnValue({ definition: { nodes: [], edges: [] } }),
      },
      'a',
    );
    expect(s.toLowerCase()).toContain('empty');
  });
});
