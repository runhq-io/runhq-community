import { describe, it, expect } from 'vitest';
import { addChatMessageTriggerToDefinition } from './migrateChatMessageTrigger.js';

// A base "Claude Code" agent graph as snapshotted before the live-coder feature:
// job-started → terminal, no chat-message trigger, no live-coder node.
const claudeGraph = JSON.stringify({
  nodes: [
    { id: 'tr', type: 'trigger', data: { kind: 'job-started' } },
    { id: 'term', type: 'terminal', data: { terminalId: 'terminal_1', command: 'claude {{$job.allTaskDetails}} --name task:x' } },
  ],
  edges: [{ id: 'e1', source: 'tr', target: 'term' }],
});

const codexGraph = JSON.stringify({
  nodes: [
    { id: 'tr', type: 'trigger', data: { kind: 'job-started' } },
    { id: 'term', type: 'terminal', data: { terminalId: 'terminal_1', command: 'codex --sandbox danger-full-access {{$job.allTaskDetails}}' } },
  ],
  edges: [{ id: 'e1', source: 'tr', target: 'term' }],
});

describe('addChatMessageTriggerToDefinition', () => {
  it('adds a chat-message trigger wired to a live-coder node for a claude coder', () => {
    const out = addChatMessageTriggerToDefinition(claudeGraph);
    expect(out).not.toBeNull();
    const def = JSON.parse(out!);
    const cm = def.nodes.find((n: any) => n.type === 'trigger' && n.data.kind === 'chat-message');
    const lc = def.nodes.find((n: any) => n.type === 'live-coder');
    expect(cm).toBeTruthy();
    expect(lc).toBeTruthy();
    expect(lc.data.kind).toBe('claude');
    expect(lc.data.terminalId).toBe('terminal_1');
    expect(def.edges.some((e: any) => e.source === cm.id && e.target === lc.id)).toBe(true);
    // The terminal is tagged so the executor resumes the right CLI.
    expect(def.nodes.find((n: any) => n.type === 'terminal').data.liveCoder.kind).toBe('claude');
  });

  it('detects codex kind from the command and uses the codex resume command', () => {
    const def = JSON.parse(addChatMessageTriggerToDefinition(codexGraph)!);
    const lc = def.nodes.find((n: any) => n.type === 'live-coder');
    expect(lc.data.kind).toBe('codex');
    expect(lc.data.command).toContain('codex');
  });

  it('is idempotent (returns null when a chat-message trigger already exists)', () => {
    const once = addChatMessageTriggerToDefinition(claudeGraph)!;
    expect(addChatMessageTriggerToDefinition(once)).toBeNull();
  });

  it('returns null for a non-coder terminal (plain shell)', () => {
    const shell = JSON.stringify({
      nodes: [
        { id: 'tr', type: 'trigger', data: { kind: 'job-started' } },
        { id: 'term', type: 'terminal', data: { terminalId: 'terminal_1', command: 'npm run build' } },
      ],
      edges: [{ id: 'e1', source: 'tr', target: 'term' }],
    });
    expect(addChatMessageTriggerToDefinition(shell)).toBeNull();
  });

  it('returns null when there is no terminal node', () => {
    expect(addChatMessageTriggerToDefinition(JSON.stringify({ nodes: [{ id: 't', type: 'trigger', data: { kind: 'job-started' } }], edges: [] }))).toBeNull();
  });
});
