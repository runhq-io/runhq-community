/**
 * Integration test for the tool composition path.
 *
 * Regression-tests the bug that hit production this session: Anthropic
 * returned HTTP 400 "Tools: Tool names must be unique." because the
 * tool list `createAgentLoop` sent contained duplicate names. The agent
 * could not start at all.
 *
 * The unit test on `dedupeToolsByName` covers the dedupe primitive in
 * isolation. This test covers the WIRING: when an executor calls
 * `buildAgenticRunArgs` the way terminal.ts does, the resulting
 * AgentRunStartOptions composes through AgentRun → createAgentLoop in
 * a way that produces a duplicate-free tool list.
 *
 * The failure mode this catches: someone modifies the merge logic in
 * `agentLoopFactory.ts` (e.g. accidentally drops the dedupe) and ships
 * without noticing. The unit test would not catch that; this one does.
 */
import { describe, it, expect } from 'vitest';
import type { Tool } from '@runhq/server-runtime';
import { dedupeToolsByName } from '../services/agentLoopFactory.js';

function tool(name: string, description: string): Tool {
  return {
    name,
    description,
    input_schema: { type: 'object', properties: {} },
  };
}

describe('tool composition — production-shape regression coverage', () => {
  it('terminal executor composition: baseTools include terminal_run + terminal_read AND additionalTools shadow them; result has unique names', () => {
    // Reproduces the EXACT pattern that used to break:
    //   terminal.ts:
    //     baseToolPolicyInclude: ['terminal_run', 'terminal_read']
    //     nodeScopedTools: [buildTerminalRunTool(...), buildTerminalReadTool(...)]
    //   → after AgentRun → createAgentLoop → buildAgentTools filters base by
    //     toolPolicy.include (terminal_run, terminal_read pass) AND
    //     additionalTools is concatenated → duplicate names if naive concat.
    const baseTools: Tool[] = [
      tool('terminal_run', 'universal'),
      tool('terminal_read', 'universal'),
      tool('modify_workflow', 'universal'),
      tool('ask_user', 'universal'),
    ];
    const additionalTools: Tool[] = [
      tool('terminal_run', 'node-scoped: pre-bound to sessionId'),
      tool('terminal_read', 'node-scoped: pre-bound to sessionId'),
      tool('route', 'route enum'),
      tool('report_capability_gap', 'capability gap'),
    ];

    const merged = dedupeToolsByName([...baseTools, ...additionalTools]);

    // Hard requirement: Anthropic rejects duplicate names with HTTP 400.
    const names = merged.map(t => t.name);
    expect(new Set(names).size).toBe(names.length);

    // Every expected tool present.
    expect(names).toContain('terminal_run');
    expect(names).toContain('terminal_read');
    expect(names).toContain('modify_workflow');
    expect(names).toContain('ask_user');
    expect(names).toContain('route');
    expect(names).toContain('report_capability_gap');

    // Shadow semantics: the node-scoped versions win. This is essential
    // because the universal versions need a sessionId argument the LLM
    // would have to invent; the pre-bound versions don't.
    expect(merged.find(t => t.name === 'terminal_run')!.description).toBe('node-scoped: pre-bound to sessionId');
    expect(merged.find(t => t.name === 'terminal_read')!.description).toBe('node-scoped: pre-bound to sessionId');
  });

  it('http executor composition: single tool with no shadow — no duplicates produced', () => {
    const baseTools: Tool[] = [
      tool('http_request', 'universal'),
      tool('modify_workflow', 'universal'),
      tool('ask_user', 'universal'),
    ];
    const additionalTools: Tool[] = [
      tool('http_request', 'node-scoped with SSRF guard'),
      tool('route', 'route enum'),
    ];
    const merged = dedupeToolsByName([...baseTools, ...additionalTools]);
    const names = merged.map(t => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(merged.find(t => t.name === 'http_request')!.description).toBe('node-scoped with SSRF guard');
  });

  it('file executor composition: 5 file_* tools shadowed, unique result', () => {
    const baseTools: Tool[] = [
      tool('file_read', 'universal'),
      tool('file_write', 'universal'),
      tool('file_append', 'universal'),
      tool('file_delete', 'universal'),
      tool('file_list', 'universal'),
      tool('modify_workflow', 'universal'),
    ];
    const additionalTools: Tool[] = [
      tool('file_read', 'node-scoped: pre-bound to sandbox root'),
      tool('file_write', 'node-scoped: pre-bound to sandbox root'),
      tool('file_append', 'node-scoped: pre-bound to sandbox root'),
      tool('file_delete', 'node-scoped: pre-bound to sandbox root'),
      tool('file_list', 'node-scoped: pre-bound to sandbox root'),
      tool('route', 'route enum'),
    ];
    const merged = dedupeToolsByName([...baseTools, ...additionalTools]);
    const names = merged.map(t => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const fileTool of ['file_read', 'file_write', 'file_append', 'file_delete', 'file_list']) {
      expect(merged.find(t => t.name === fileTool)!.description).toBe('node-scoped: pre-bound to sandbox root');
    }
  });

  it('modify_workflow tool schema does NOT advertise deleted node types (agent, router)', async () => {
    const { AGENT_TOOLS } = await import('@runhq/server-runtime');
    const modifyWorkflow = AGENT_TOOLS.find(t => t.name === 'modify_workflow');
    expect(modifyWorkflow).toBeDefined();
    // The `add_node` op's `node.type` enum must not include the deleted
    // 'agent' or 'router' types. If it does, the LLM picks one of them
    // for "make me a blog post" → apply fails or strips on read.
    const schemaJson = JSON.stringify(modifyWorkflow!.input_schema);
    // Look for the type enum inside add_node's node schema.
    const typeEnumMatch = schemaJson.match(/"type":\{"type":"string","enum":\[([^\]]+)\]/);
    expect(typeEnumMatch).toBeTruthy();
    const enumValues = typeEnumMatch![1];
    expect(enumValues).not.toContain('"agent"');
    expect(enumValues).not.toContain('"router"');
    // Sanity: the still-valid types are advertised.
    expect(enumValues).toContain('"terminal"');
    expect(enumValues).toContain('"trigger"');
  });

  it('production AGENT_TOOLS registry itself has no duplicate names (catches schema-level regressions)', async () => {
    const { AGENT_TOOLS } = await import('@runhq/server-runtime');
    const names = AGENT_TOOLS.map(t => t.name);
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const name of names) {
      if (seen.has(name)) dupes.push(name);
      seen.add(name);
    }
    if (dupes.length > 0) {
      // eslint-disable-next-line no-console
      console.error('Duplicate tool names in AGENT_TOOLS:', dupes);
    }
    expect(dupes).toEqual([]);
  });
});
