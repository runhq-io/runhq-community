import { describe, it, expect } from 'vitest';
import type { WorkflowDefinition, WorkflowNode } from '@runhq/server-protocol';
import { switchCoderInDefinition } from './switchJobCoder.js';
import {
  AUTONOMOUS_FINISH_SENTINEL,
  CLAUDE_LIVE_CODER_COMMAND,
  CODEX_LIVE_CODER_COMMAND,
  getTemplate,
} from './templates.js';
import { coderTerminalOf } from './coderTerminal.js';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;
type LiveNode = Extract<WorkflowNode, { type: 'live-coder' }>;

const terminalOf = (def: WorkflowDefinition): TermNode =>
  def.nodes.find((n): n is TermNode => n.type === 'terminal' && !!n.data.liveCoder)!;
const liveCoderOf = (def: WorkflowDefinition): LiveNode =>
  def.nodes.find((n): n is LiveNode => n.type === 'live-coder')!;

describe('switchCoderInDefinition', () => {
  it('rewrites a Claude Code job graph into the Codex one, node for node', () => {
    const before = getTemplate('claude-code').graph;
    const result = switchCoderInDefinition(before, 'codex');
    expect(result).not.toBeNull();
    const { definition: after, from } = result!;
    expect(from).toBe('claude');

    // The coder the graph now declares — what the pane, the disposition and
    // the run all read — is Codex.
    expect(coderTerminalOf(after.nodes)).toEqual({ label: 'terminal_1', kind: 'codex' });

    // The kickoff and the live-message commands are the Codex template's own,
    // so a run behaves exactly as a Codex job created from scratch would.
    const codex = getTemplate('codex').graph;
    expect(terminalOf(after).data.command).toBe(terminalOf(codex).data.command);
    expect(terminalOf(after).data.liveCoder).toEqual(terminalOf(codex).data.liveCoder);
    expect(liveCoderOf(after).data.kind).toBe('codex');
    expect(liveCoderOf(after).data.command).toBe(CODEX_LIVE_CODER_COMMAND);

    // Identity survives: same node ids, positions and edges — the job's run
    // history, the pane's terminal label and the canvas layout all key on them.
    expect(after.nodes.map((n) => n.id)).toEqual(before.nodes.map((n) => n.id));
    expect(after.nodes.map((n) => n.position)).toEqual(before.nodes.map((n) => n.position));
    expect(after.edges).toEqual(before.edges);
    expect(after.nodes.filter((n) => n.type === 'trigger')).toEqual(before.nodes.filter((n) => n.type === 'trigger'));
  });

  it('rewrites a Codex job graph into the Claude Code one', () => {
    const before = getTemplate('codex').graph;
    const { definition: after, from } = switchCoderInDefinition(before, 'claude')!;
    expect(from).toBe('codex');
    const claude = getTemplate('claude-code').graph;
    expect(coderTerminalOf(after.nodes)).toEqual({ label: 'terminal_1', kind: 'claude' });
    expect(terminalOf(after).data.command).toBe(terminalOf(claude).data.command);
    // Claude's terminal node carries the chat-launch prompt too — the Chat
    // view of the pane launches from it.
    expect(terminalOf(after).data.liveCoder).toEqual(terminalOf(claude).data.liveCoder);
    expect(liveCoderOf(after).data.kind).toBe('claude');
    expect(liveCoderOf(after).data.command).toBe(CLAUDE_LIVE_CODER_COMMAND);
  });

  it('keeps the finish-up policy the job already has: an autonomous graph stays autonomous', () => {
    const before = getTemplate('claude-code-widget').graph;
    expect(terminalOf(before).data.command).toContain(AUTONOMOUS_FINISH_SENTINEL);

    const { definition: after } = switchCoderInDefinition(before, 'codex')!;
    const codexWidget = getTemplate('codex-widget').graph;
    expect(terminalOf(after).data.command).toBe(terminalOf(codexWidget).data.command);
    expect(terminalOf(after).data.command).toContain(AUTONOMOUS_FINISH_SENTINEL);

    // …and a worktree-aware graph stays worktree-aware (not autonomous).
    const base = switchCoderInDefinition(getTemplate('codex').graph, 'claude')!.definition;
    expect(terminalOf(base).data.command).not.toContain(AUTONOMOUS_FINISH_SENTINEL);
  });

  it('preserves what the person may have set on the coder nodes: terminal label, cwd, secrets, labels', () => {
    const before = getTemplate('claude-code').graph;
    const custom: WorkflowDefinition = {
      ...before,
      nodes: before.nodes.map((n) => {
        if (n.type === 'terminal') {
          return { ...n, data: { ...n.data, terminalId: 'work', cwd: 'packages/app', secrets: ['GH_TOKEN'], label: 'Build it' } };
        }
        if (n.type === 'live-coder') return { ...n, data: { ...n.data, terminalId: 'work', label: 'Steer' } };
        return n;
      }),
    };
    const { definition: after } = switchCoderInDefinition(custom, 'codex')!;
    expect(coderTerminalOf(after.nodes)).toEqual({ label: 'work', kind: 'codex' });
    expect(terminalOf(after).data).toMatchObject({ terminalId: 'work', cwd: 'packages/app', secrets: ['GH_TOKEN'], label: 'Build it' });
    expect(liveCoderOf(after).data).toMatchObject({ terminalId: 'work', label: 'Steer', kind: 'codex' });
  });

  it('reports the current coder and changes nothing when the graph already runs that coder', () => {
    const before = getTemplate('codex').graph;
    const result = switchCoderInDefinition(before, 'codex')!;
    expect(result.from).toBe('codex');
    expect(result.definition).toEqual(before);
  });

  it('is null for a graph that launches no coder — there is nothing to switch', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'npm test' } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'a' }],
    };
    expect(switchCoderInDefinition(def, 'codex')).toBeNull();
    expect(switchCoderInDefinition(getTemplate('general').graph, 'claude')).toBeNull();
  });

  it('leaves every non-coder node byte-for-byte alone', () => {
    const before = getTemplate('claude-code').graph;
    const extra: WorkflowDefinition = {
      ...before,
      nodes: [
        ...before.nodes,
        { id: 'tests', type: 'terminal', position: { x: 600, y: 120 }, data: { command: 'pnpm test', terminalId: 'terminal_2' } },
      ],
    };
    const { definition: after } = switchCoderInDefinition(extra, 'codex')!;
    expect(after.nodes.find((n) => n.id === 'tests')).toEqual(extra.nodes.find((n) => n.id === 'tests'));
  });
});
