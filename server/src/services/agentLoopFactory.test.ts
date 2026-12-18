/**
 * Unit tests for composeAgentSystemPrompt.
 *
 * Only the portions that don't require DB, filesystem, or network are tested
 * here — specifically the <main_objective> injection. The heavy integrations
 * (context.md, todo.md, assigned tasks) live in the full integration suite.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  composeAgentSystemPrompt,
  dedupeToolsByName,
  buildAgentTools,
  type AgentLoopFactoryDeps,
  type AgentLike,
} from './agentLoopFactory.js';
import type { Tool } from '@runhq/server-runtime';

// ---------------------------------------------------------------------------
// Minimal stubs
// ---------------------------------------------------------------------------

function makeDeps(): AgentLoopFactoryDeps {
  return {
    apiUrl: 'http://localhost',
    config: {} as any,
    dataDir: '/tmp',
    agentService: {} as any,
    serverSettingsService: {
      getEffectiveSystemPrompt: vi.fn(() => 'BASE_PROMPT'),
      getEffectiveToolCategories: vi.fn(() => ({})),
    } as any,
    eventBus: {} as any,
    // No fileService / todoService — skips memory and assigned-tasks layers.
  };
}

const agent: AgentLike = {
  id: 'ag_1',
  name: 'TestAgent',
  serverId: 'ws_1',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('composeAgentSystemPrompt — mainObjective injection', () => {
  it('includes <main_objective> block when mainObjective is supplied', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      mainObjective: 'Fetch and summarize all open PRs.',
    });
    expect(prompt).toMatch(/<main_objective>/);
    expect(prompt).toMatch(/Fetch and summarize all open PRs\./);
    expect(prompt).toMatch(/<\/main_objective>/);
    // Should also include the guidance sentence
    expect(prompt).toMatch(/modify_workflow/);
  });

  it('omits the block when mainObjective is empty string', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      mainObjective: '',
    });
    expect(prompt).not.toMatch(/<main_objective>/);
  });

  it('omits the block when mainObjective is whitespace only', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      mainObjective: '   ',
    });
    expect(prompt).not.toMatch(/<main_objective>/);
  });

  it('omits the block when mainObjective is absent', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
    });
    expect(prompt).not.toMatch(/<main_objective>/);
  });

  it('appends <main_objective> after step instructions when both are present', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      stepInstructions: 'Do the thing.',
      mainObjective: 'Overall goal.',
    });
    const siIdx = prompt.indexOf('Do the thing.');
    const moIdx = prompt.indexOf('<main_objective>');
    expect(siIdx).toBeGreaterThan(-1);
    expect(moIdx).toBeGreaterThan(siIdx);
  });
});

describe('composeAgentSystemPrompt — workflowTopology injection', () => {
  it('includes <workflow_topology> block when workflowTopology is supplied', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      workflowTopology: 'Current node: n1 (agent)\n\nOutgoing edges:\n  - e1 → n2 [agent]: continue',
    });
    expect(prompt).toMatch(/<workflow_topology>/);
    expect(prompt).toMatch(/Current node: n1/);
    expect(prompt).toMatch(/<\/workflow_topology>/);
  });

  it('omits the workflow_topology block when workflowTopology is empty string', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      workflowTopology: '',
    });
    expect(prompt).not.toMatch(/<workflow_topology>/);
  });

  it('omits the workflow_topology block when workflowTopology is absent', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
    });
    expect(prompt).not.toMatch(/<workflow_topology>/);
  });

  it('appends <workflow_topology> after <main_objective> when both are present', async () => {
    const prompt = await composeAgentSystemPrompt(makeDeps(), agent, {
      skipPersistentMemory: true,
      skipAssignedTasks: true,
      mainObjective: 'Overall goal.',
      workflowTopology: 'Current node: n1 (agent)\n\nOutgoing edges:\n  - e1 → n2 [agent]: continue',
    });
    const moIdx = prompt.indexOf('<main_objective>');
    const topoIdx = prompt.indexOf('<workflow_topology>');
    expect(moIdx).toBeGreaterThan(-1);
    expect(topoIdx).toBeGreaterThan(moIdx);
  });
});

describe('dedupeToolsByName — node-scoped tools shadow universal versions', () => {
  const universalTerminalRun: Tool = {
    name: 'terminal_run',
    description: 'universal version',
    input_schema: { type: 'object', properties: {} },
  };
  const nodeScopedTerminalRun: Tool = {
    name: 'terminal_run',
    description: 'node-scoped, pre-bound to sessionId',
    input_schema: { type: 'object', properties: { command: { type: 'string' } } },
  };
  const askUser: Tool = {
    name: 'ask_user',
    description: 'unchanged',
    input_schema: { type: 'object', properties: {} },
  };

  it('returns a list with unique names', () => {
    const out = dedupeToolsByName([universalTerminalRun, askUser, nodeScopedTerminalRun]);
    expect(out.map(t => t.name)).toEqual(['terminal_run', 'ask_user']);
  });

  it('later occurrence wins (additionalTools shadow baseTools)', () => {
    const out = dedupeToolsByName([universalTerminalRun, nodeScopedTerminalRun]);
    expect(out).toHaveLength(1);
    expect(out[0].description).toBe('node-scoped, pre-bound to sessionId');
  });

  it('preserves order of first-seen names', () => {
    const tools: Tool[] = [
      { name: 'a', description: '', input_schema: { type: 'object', properties: {} } },
      { name: 'b', description: '', input_schema: { type: 'object', properties: {} } },
      { name: 'c', description: '', input_schema: { type: 'object', properties: {} } },
      { name: 'b', description: 'shadow', input_schema: { type: 'object', properties: {} } },
    ];
    const out = dedupeToolsByName(tools);
    expect(out.map(t => t.name)).toEqual(['a', 'b', 'c']);
    expect(out.find(t => t.name === 'b')!.description).toBe('shadow');
  });

  it('regression: production composition (baseTools + node-scoped additional with overlapping names) yields no duplicates', () => {
    // Simulates what terminal.ts does: toolPolicy.include contains
    // terminal_run + terminal_read; baseTools after filtering contains
    // those names; additionalTools contains a node-scoped terminal_run
    // pre-bound to a session and a node-scoped terminal_read. The naive
    // [...base, ...additional] concat sent Claude duplicate names and
    // got HTTP 400 'Tools: Tool names must be unique.' This dedupe is
    // the fix.
    const baseTools: Tool[] = [
      universalTerminalRun,
      { name: 'terminal_read', description: 'universal', input_schema: { type: 'object', properties: {} } },
      { name: 'modify_workflow', description: '', input_schema: { type: 'object', properties: {} } },
      askUser,
    ];
    const additionalTools: Tool[] = [
      nodeScopedTerminalRun,
      { name: 'terminal_read', description: 'node-scoped', input_schema: { type: 'object', properties: {} } },
      { name: 'route', description: 'route enum', input_schema: { type: 'object', properties: {} } },
    ];
    const out = dedupeToolsByName([...baseTools, ...additionalTools]);
    const names = out.map(t => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('terminal_run');
    expect(names).toContain('terminal_read');
    expect(names).toContain('modify_workflow');
    expect(names).toContain('ask_user');
    expect(names).toContain('route');
    // Shadow check: the node-scoped versions won.
    expect(out.find(t => t.name === 'terminal_run')!.description).toBe('node-scoped, pre-bound to sessionId');
    expect(out.find(t => t.name === 'terminal_read')!.description).toBe('node-scoped');
  });
});


describe('buildAgentTools — MCP fail-closed for untrusted jobs (F2)', () => {

  function depsWith(untrusted: boolean, ensureServers = vi.fn(async () => [{ name: 'mcp__x__read', input_schema: {} } as unknown as Tool])) {
    return {
      ...makeDeps(),
      mcpClientManager: { ensureServers } as any,
      jobService: { get: vi.fn(() => ({ id: 'job_1', untrusted })) } as any,
    } as AgentLoopFactoryDeps & { mcpClientManager: { ensureServers: typeof ensureServers } };
  }
  const mcpAgent: AgentLike = { id: 'ag_mcp', name: 'A', serverId: 'ws_1', config: { mcpServers: { fsserver: {} } } as any };

  it('does NOT load MCP tools for an untrusted job (MCP bypasses confinement)', async () => {
    const deps = depsWith(true);
    const tools = await buildAgentTools(deps, mcpAgent, undefined, 'job_1');
    expect(deps.mcpClientManager.ensureServers).not.toHaveBeenCalled();
    expect(tools.some(t => t.name.startsWith('mcp__'))).toBe(false);
  });

  it('DOES load MCP tools for a trusted job (unchanged)', async () => {
    const deps = depsWith(false);
    const tools = await buildAgentTools(deps, mcpAgent, undefined, 'job_1');
    expect(deps.mcpClientManager.ensureServers).toHaveBeenCalled();
    expect(tools.some(t => t.name.startsWith('mcp__'))).toBe(true);
  });

  it('DOES load MCP tools when no jobId is given (non-job agent runs unchanged)', async () => {
    const deps = depsWith(true); // even if a job WERE untrusted, no jobId => not gated
    const tools = await buildAgentTools(deps, mcpAgent, undefined, undefined);
    expect(deps.mcpClientManager.ensureServers).toHaveBeenCalled();
    expect(tools.some(t => t.name.startsWith('mcp__'))).toBe(true);
  });
});
