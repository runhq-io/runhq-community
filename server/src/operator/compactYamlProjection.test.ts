import { describe, it, expect } from 'vitest';
import { compactYamlProjection } from './compactYamlProjection.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

describe('compactYamlProjection', () => {
  it('projects a minimal trigger → http → terminal graph', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
        { id: 'h', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://api.example.com/x' } },
        { id: 'a', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'summarize', instructions: 'Summarize results' } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'h' },
        { id: 'e2', source: 'h', target: 'a' },
      ],
    };
    const out = compactYamlProjection({ workflowId: 'wf_abc', version: 7, definition: def });
    expect(out).toContain('workflow: wf_abc (v7)');
    expect(out).toContain('t: {kind: trigger.cron, schedule: "0 9 * * *"}');
    expect(out).toContain('h: {kind: http, method: GET, url: "https://api.example.com/x"}');
    expect(out).toContain('a: {kind: terminal, command: "summarize", instructions: "Summarize results"}');
    expect(out).toContain('- t → h');
    expect(out).toContain('- h → a');
  });

  it('omits position field from output', () => {
    const def: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 999, y: 999 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const out = compactYamlProjection({ workflowId: 'wf_x', version: 1, definition: def });
    expect(out).not.toContain('999');
    expect(out).not.toContain('position');
  });

  it('multi-branch edges: emits (default) and (description) tags', () => {
    // Tests edge rendering for nodes with multiple outgoing edges.
    // The router node type was removed; terminal nodes can also have multi-edge
    // branches (with condition/description metadata on the edges).
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'r', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo route' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
        { id: 'c', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo c' } },
      ],
      edges: [
        { id: 'e1', source: 'r', target: 'a', data: { description: 'urgent path' } },
        { id: 'e2', source: 'r', target: 'b', data: { isDefault: true } },
        { id: 'e3', source: 'r', target: 'c' },
      ],
    };
    const out = compactYamlProjection({ workflowId: 'wf_x', version: 1, definition: def });
    expect(out).toContain('- r → a (urgent path)');
    expect(out).toContain('- r → b (default)');
    // Untagged edge: bare `source → target` with no `(...)` suffix.
    expect(out).toMatch(/- r → c(?:\n|$)/);
  });

  it('uses the unicode arrow → (U+2192), not ASCII ->', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
      ],
      edges: [{ id: 'e', source: 't', target: 'a' }],
    };
    const out = compactYamlProjection({ workflowId: 'wf_x', version: 1, definition: def });
    expect(out).toContain('→');
    expect(out).not.toContain('->');
  });

  it('golden full graph string match', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'trigger_cron_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
        { id: 'http_fetch_1', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://example.com/api' } },
        { id: 'terminal_1', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'summarize', instructions: 'Summarize' } },
      ],
      edges: [
        { id: 'e1', source: 'trigger_cron_1', target: 'http_fetch_1' },
        { id: 'e2', source: 'http_fetch_1', target: 'terminal_1' },
      ],
    };
    const expected =
`workflow: wf_abc123 (v7)
nodes:
  trigger_cron_1: {kind: trigger.cron, schedule: "0 9 * * *"}
  http_fetch_1: {kind: http, method: GET, url: "https://example.com/api"}
  terminal_1: {kind: terminal, command: "summarize", instructions: "Summarize"}
edges:
  - trigger_cron_1 → http_fetch_1
  - http_fetch_1 → terminal_1`;
    expect(compactYamlProjection({ workflowId: 'wf_abc123', version: 7, definition: def })).toBe(expected);
  });
});
