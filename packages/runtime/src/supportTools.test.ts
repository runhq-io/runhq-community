// packages/runtime/src/supportTools.test.ts
import { describe, it, expect, vi } from 'vitest';
import { AGENT_TOOLS, SUPPORT_TOOLS, TOOL_CATEGORIES, getToolCategory, filterToolsByCategories } from './tools.js';
import { ToolAgentLoop, type ClaudeService, type ClaudeResponse } from './ToolAgentLoop.js';
import type { ToolExecutor, ToolResult } from './ToolExecutor.js';

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

describe('SUPPORT_TOOLS definitions', () => {
  it('declares exactly search_tickets, propose_ticket', () => {
    expect(SUPPORT_TOOLS.map((t) => t.name)).toEqual(['search_tickets', 'propose_ticket']);
  });

  it('search_tickets requires query', () => {
    const t = SUPPORT_TOOLS.find((x) => x.name === 'search_tickets')!;
    expect(t.input_schema.properties).toHaveProperty('query');
    expect(t.input_schema.required).toEqual(['query']);
  });

  it('propose_ticket requires title and description', () => {
    const t = SUPPORT_TOOLS.find((x) => x.name === 'propose_ticket')!;
    expect(t.input_schema.properties).toHaveProperty('title');
    expect(t.input_schema.properties).toHaveProperty('description');
    expect(t.input_schema.required).toEqual(['title', 'description']);
  });

  it('categorizes both under support', () => {
    expect([...TOOL_CATEGORIES.support]).toEqual(['search_tickets', 'propose_ticket']);
    for (const name of ['search_tickets', 'propose_ticket']) {
      expect(getToolCategory(name)).toBe('support');
    }
  });
});

// ---------------------------------------------------------------------------
// propose_ticket pause (ask_user-style) — fake CallModel, never a real API
// ---------------------------------------------------------------------------

function makeClaude(responses: ClaudeResponse[]): ClaudeService {
  let n = 0;
  return { callWithTools: vi.fn(async () => responses[n++]) };
}

function makeExecutor(resultByTool: Record<string, ToolResult>): ToolExecutor {
  return {
    execute: vi.fn(async (toolName: string) => resultByTool[toolName] ?? { success: true }),
  };
}

const PROPOSE_RESPONSE: ClaudeResponse = {
  content: [
    { type: 'text', text: 'Let me draft that ticket for you.' },
    { type: 'tool_use', id: 'toolu_prop_1', name: 'propose_ticket', input: { title: 'Login loops after reset', description: 'Steps: …' } },
  ],
  stop_reason: 'tool_use',
};

describe('ToolAgentLoop — propose_ticket pauses ask_user-style', () => {
  it('pauses and emits state:waiting_for_proposal with toolUseId/title/description when the executor returns waitingForUser', async () => {
    const claude = makeClaude([PROPOSE_RESPONSE]);
    const executor = makeExecutor({ propose_ticket: { success: true, waitingForUser: true } });
    const loop = new ToolAgentLoop(
      { agentId: 'ag_support', systemPrompt: 'support', maxActions: 8, rawSystemPrompt: true },
      claude, executor, SUPPORT_TOOLS,
    );

    const proposals: Array<{ toolUseId: string; title: string; description: string }> = [];
    loop.on('state:waiting_for_proposal', (p) => proposals.push(p));

    await loop.start('my login loops');

    expect(proposals).toEqual([
      { toolUseId: 'toolu_prop_1', title: 'Login loops after reset', description: 'Steps: …' },
    ]);
    expect(loop.getState().paused).toBe(true);
    // Exactly one model call — the loop must NOT spin after pausing.
    expect((claude.callWithTools as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    // The dangling tool_use got its in-memory placeholder tool_result (the
    // REAL resolution arrives on a future turn via BE rehydration).
    const messages = loop.getMessages();
    const last = messages[messages.length - 1];
    expect(last.role).toBe('user');
    expect((last.content as Array<{ type: string; tool_use_id?: string }>)[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_prop_1',
    });
  });

  it('does NOT pause when the executor result lacks waitingForUser (defensive)', async () => {
    const endTurn: ClaudeResponse = {
      content: [{ type: 'text', text: 'Anything else?' }],
      stop_reason: 'end_turn',
    };
    const claude = makeClaude([PROPOSE_RESPONSE, endTurn]);
    const executor = makeExecutor({ propose_ticket: { success: true } });
    const loop = new ToolAgentLoop(
      { agentId: 'ag_support', systemPrompt: 'support', maxActions: 8, rawSystemPrompt: true },
      claude, executor, SUPPORT_TOOLS,
    );
    const proposals: unknown[] = [];
    loop.on('state:waiting_for_proposal', (p) => proposals.push(p));

    await loop.start('my login loops');

    expect(proposals).toHaveLength(0);
    expect((claude.callWithTools as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Reverse-leak guard (contract deviation 4): support tools must NEVER be
// reachable by normal agents through the universal registry.
// ---------------------------------------------------------------------------

describe('support tools never leak into normal agents', () => {
  const supportNames = SUPPORT_TOOLS.map((t) => t.name);

  it('AGENT_TOOLS does not contain any support tool', () => {
    const universal = new Set(AGENT_TOOLS.map((t) => t.name));
    for (const name of supportNames) expect(universal.has(name)).toBe(false);
  });

  it('filterToolsByCategories(null) — the "everything enabled" path — returns none', () => {
    const names = filterToolsByCategories(null).map((t) => t.name);
    for (const name of supportNames) expect(names).not.toContain(name);
  });

  it('even an explicit { support: true } filter returns none (base list is AGENT_TOOLS)', () => {
    const allOn: Record<string, boolean> = Object.fromEntries(
      Object.keys(TOOL_CATEGORIES).map((c) => [c, true]),
    );
    const names = filterToolsByCategories(allOn).map((t) => t.name);
    for (const name of supportNames) expect(names).not.toContain(name);
  });
});
