import { describe, it, expect } from 'vitest';
import { workflowDefinitionSchema, workflowNodeSchema, workflowEdgeSchema, DEFAULT_AGENT_NODE_POSITION } from './workflowZod.js';

describe('workflowZod — Zod strip mode for node data', () => {
  it('strips unknown fields from terminal node data', () => {
    const parsed = workflowDefinitionSchema.parse({
      nodes: [
        {
          id: 'a',
          type: 'terminal',
          position: { x: 0, y: 0 },
          data: {
            command: 'echo hi',
            instructions: 'Say hi',
            // Unknown fields that should be stripped by Zod's default strip mode:
            unknownField: 'should-be-stripped',
            anotherUnknown: 42,
          },
        },
      ],
      edges: [],
    });

    const node = parsed.nodes.find(n => n.id === 'a')!;
    expect(node.type).toBe('terminal');
    expect(node.data).not.toHaveProperty('unknownField');
    expect(node.data).not.toHaveProperty('anotherUnknown');
  });
});

describe('http node url accepts {{...}} template references', () => {
  // Regression: the design agent built an
  // http publish node with url `{{secret.WP_URL}}/wp-json/wp/v2/posts`, but
  // `z.string().url()` rejected it ("Invalid url") because a templated string
  // is not a literal URL. The agent then ABANDONED the http node and fell back
  // to fragile `curl` in a terminal node. http body/headers already support
  // `{{secret.*}}`; url must too. The http executor resolves + SSRF-checks the
  // URL at run time, so accepting a placeholder here is safe.
  it('accepts a secret-templated url', () => {
    const r = workflowNodeSchema.safeParse({
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'POST', url: '{{secret.WP_URL}}/wp-json/wp/v2/posts' },
    });
    expect(r.success).toBe(true);
  });
  it('accepts a node-output-templated url', () => {
    const r = workflowNodeSchema.safeParse({
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'GET', url: '{{wnode_x.endpoint}}' },
    });
    expect(r.success).toBe(true);
  });
  it('still accepts a valid literal url', () => {
    const r = workflowNodeSchema.safeParse({
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'GET', url: 'https://example.com/api' },
    });
    expect(r.success).toBe(true);
  });
  it('still rejects a non-templated garbage url', () => {
    const r = workflowNodeSchema.safeParse({
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'GET', url: 'not a url' },
    });
    expect(r.success).toBe(false);
  });
  it('rejects an empty url', () => {
    const r = workflowNodeSchema.safeParse({
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'GET', url: '' },
    });
    expect(r.success).toBe(false);
  });
});

describe('label is accepted on every non-trigger work-node data shape', () => {
  // Regression: the design agent narrated an HTTP node as "Publish to
  // Website" but couldn't persist that name. The Zod schema only allowed
  // `label` on chat / end / trigger nodes — so the canvas fell back to
  // rendering `${method} ${url}`, with no way to surface the friendly name
  // the agent (or user) might want. Same gap for file / terminal.
  //
  // Each node type below MUST accept an optional label up to 200 chars,
  // mirroring the chat-node contract that already worked.
  const NODE_FIXTURES: Array<{ type: string; data: Record<string, unknown> }> = [
    { type: 'terminal', data: { command: 'echo hi' } },
    { type: 'http',     data: { method: 'GET',   url: 'https://example.com' } },
    { type: 'file',     data: { op: 'write',     path: 'out.md' } },
  ];

  for (const fixture of NODE_FIXTURES) {
    it(`accepts label on a ${fixture.type} node`, () => {
      const parsed = workflowDefinitionSchema.parse({
        nodes: [{
          id: 'n', type: fixture.type, position: { x: 0, y: 0 },
          data: { ...fixture.data, label: 'A friendly name' },
        }],
        edges: [],
      });
      const node = parsed.nodes.find(n => n.id === 'n')!;
      expect((node.data as { label?: unknown }).label).toBe('A friendly name');
    });

    it(`rejects label longer than 200 chars on a ${fixture.type} node`, () => {
      expect(() => workflowDefinitionSchema.parse({
        nodes: [{
          id: 'n', type: fixture.type, position: { x: 0, y: 0 },
          data: { ...fixture.data, label: 'x'.repeat(201) },
        }],
        edges: [],
      })).toThrow();
    });
  }
});

describe('provenance fields', () => {
  it('accepts a node with addedBy=agent and addedInRunId', () => {
    const node = {
      id: 'n1',
      type: 'terminal',
      position: { x: 0, y: 0 },
      data: { command: 'echo hi' },
      addedBy: 'agent',
      addedInRunId: 'run_abc',
    };
    expect(() => workflowNodeSchema.parse(node)).not.toThrow();
  });

  it('accepts a node without provenance (legacy)', () => {
    const node = {
      id: 'n1',
      type: 'terminal',
      position: { x: 0, y: 0 },
      data: { command: 'echo hi' },
    };
    expect(() => workflowNodeSchema.parse(node)).not.toThrow();
  });

  it('rejects addedBy with an unknown value', () => {
    const node = {
      id: 'n1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' },
      addedBy: 'martian',
    };
    expect(() => workflowNodeSchema.parse(node)).toThrow();
  });

  it('accepts an edge with provenance', () => {
    const edge = {
      id: 'e1', source: 'n1', target: 'n2',
      addedBy: 'agent', addedInRunId: 'run_abc',
    };
    expect(() => workflowEdgeSchema.parse(edge)).not.toThrow();
  });

  it('accepts a definition with flags.allowAgentModification=false', () => {
    const def = { nodes: [], edges: [], flags: { allowAgentModification: false } };
    expect(() => workflowDefinitionSchema.parse(def)).not.toThrow();
  });

  it('accepts a definition without flags (legacy)', () => {
    const def = { nodes: [], edges: [] };
    expect(() => workflowDefinitionSchema.parse(def)).not.toThrow();
  });
});

describe('WorkflowNode — deprecated types rejected', () => {
  it('rejects type:agent in WorkflowNode after deprecation', () => {
    const result = workflowNodeSchema.safeParse({
      id: 'n1', type: 'agent', position: { x: 0, y: 0 }, data: { instructions: 'go' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects type:router in WorkflowNode after deprecation', () => {
    const result = workflowNodeSchema.safeParse({
      id: 'n1', type: 'router', position: { x: 0, y: 0 }, data: {},
    });
    expect(result.success).toBe(false);
  });

  it('rejects type:browser in WorkflowNode after removal', () => {
    const result = workflowNodeSchema.safeParse({
      id: 'n1', type: 'browser', position: { x: 0, y: 0 }, data: { action: 'visit', target: 'https://example.com' },
    });
    expect(result.success).toBe(false);
  });
});

describe('workflowEdgeSchema — condition field', () => {
  it('accepts an edge with a condition string', () => {
    const result = workflowEdgeSchema.safeParse({
      id: 'e1', source: 'a', target: 'b',
      data: { description: 'high priority path', condition: 'trigger.priority == "high"' },
    });
    expect(result.success).toBe(true);
  });

  it('rejects an edge with a condition longer than 2000 chars', () => {
    const result = workflowEdgeSchema.safeParse({
      id: 'e1', source: 'a', target: 'b',
      data: { condition: 'x'.repeat(2_001) },
    });
    expect(result.success).toBe(false);
  });
});

describe('DEFAULT_AGENT_NODE_POSITION', () => {
  it('is the protocol-level default the server stamps on un-positioned agent nodes', () => {
    // This is a contract test: the client treats this exact coordinate as a
    // "needs layout" sentinel. If you change the value, the client's
    // hasUnpositionedNodes() check breaks silently — update both, in lockstep,
    // or introduce a new versioning scheme.
    expect(DEFAULT_AGENT_NODE_POSITION).toEqual({ x: 320, y: 240 });
  });
});

describe('terminal node captureOutput', () => {
  const base = { id: 'n1', type: 'terminal', position: { x: 0, y: 0 } };

  it('accepts a terminal node with captureOutput: true', () => {
    const r = workflowNodeSchema.safeParse({ ...base, data: { command: 'echo hi', captureOutput: true } });
    expect(r.success).toBe(true);
  });

  it('accepts a terminal node with captureOutput omitted', () => {
    const r = workflowNodeSchema.safeParse({ ...base, data: { command: 'echo hi' } });
    expect(r.success).toBe(true);
  });

  it('rejects a non-boolean captureOutput', () => {
    const r = workflowNodeSchema.safeParse({ ...base, data: { command: 'echo hi', captureOutput: 'yes' } });
    expect(r.success).toBe(false);
  });
});
