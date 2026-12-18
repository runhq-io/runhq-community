import { describe, it, expect } from 'vitest';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import { CodexTraceMapper } from './codexTraceMapper.js';

const line = (event: unknown) => JSON.stringify(event);
const started = (item: unknown) => line({ type: 'item.started', item });
const completed = (item: unknown) => line({ type: 'item.completed', item });

const toolUse = (id: string, name: string, input: unknown): AssistantTraceEvent =>
  ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (tool_use_id: string, content: string, is_error: boolean): AssistantTraceEvent =>
  ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content, is_error }] } });

describe('CodexTraceMapper — every item kind, both phases', () => {
  const reasoning = { id: 'r1', type: 'reasoning', text: 'Considering the revenue module.' };
  const message = { id: 'm1', type: 'agent_message', text: 'Stripe is not connected.' };
  const commandStart = { id: 'c1', type: 'command_execution', command: '/bin/bash -lc ls', aggregated_output: '', exit_code: null, status: 'in_progress' };
  const commandOk = { ...commandStart, aggregated_output: 'a.ts\nb.ts\n', exit_code: 0, status: 'completed' };
  const commandFailed = { ...commandStart, aggregated_output: 'no such file', exit_code: 2, status: 'failed' };
  const mcpStart = { id: 't1', type: 'mcp_tool_call', server: 'runhq', tool: 'get_project_readiness', arguments: { projectId: 'p1' }, status: 'in_progress' };
  const mcpOk = { ...mcpStart, status: 'completed', result: { content: [{ type: 'text', text: '{"ready":false}' }], isError: false } };
  const mcpToolError = { ...mcpStart, status: 'completed', result: { content: [{ type: 'text', text: '{"error":"forbidden"}' }], isError: true } };
  const mcpTransportError = { ...mcpStart, status: 'failed', error: { message: 'server exited' } };
  const fileChange = { id: 'f1', type: 'file_change', changes: [{ path: 'a.ts', kind: 'update' }], status: 'completed' };
  const unknownItem = { id: 'w1', type: 'web_search', query: 'stripe connect' };

  const table: Array<{ name: string; lines: string[]; expected: AssistantTraceEvent[] }> = [
    { name: 'reasoning: nothing while it runs, a thinking block when complete', lines: [started({ ...reasoning, text: '' }), completed(reasoning)],
      expected: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Considering the revenue module.' }] } }] },
    { name: 'agent_message: a text block when complete', lines: [started({ ...message, text: '' }), completed(message)],
      expected: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Stripe is not connected.' }] } }] },
    { name: 'command_execution: a Bash tool_use at start, its output as the result', lines: [started(commandStart), completed(commandOk)],
      expected: [toolUse('c1', 'Bash', { command: '/bin/bash -lc ls' }), toolResult('c1', 'a.ts\nb.ts\n', false)] },
    { name: 'command_execution: a non-zero exit is an error result', lines: [started(commandStart), completed(commandFailed)],
      expected: [toolUse('c1', 'Bash', { command: '/bin/bash -lc ls' }), toolResult('c1', 'no such file', true)] },
    { name: 'mcp_tool_call: mcp__<server>__<tool> with the arguments, then the text content of the result', lines: [started(mcpStart), completed(mcpOk)],
      expected: [toolUse('t1', 'mcp__runhq__get_project_readiness', { projectId: 'p1' }), toolResult('t1', '{"ready":false}', false)] },
    { name: 'mcp_tool_call: a tool that answered isError is an error result', lines: [started(mcpStart), completed(mcpToolError)],
      expected: [toolUse('t1', 'mcp__runhq__get_project_readiness', { projectId: 'p1' }), toolResult('t1', '{"error":"forbidden"}', true)] },
    { name: 'mcp_tool_call: a transport error is the result, marked as one', lines: [started(mcpStart), completed(mcpTransportError)],
      expected: [toolUse('t1', 'mcp__runhq__get_project_readiness', { projectId: 'p1' }), toolResult('t1', 'server exited', true)] },
    { name: 'file_change (no dedicated mapping): a card named after the type, the item as its input', lines: [started({ ...fileChange, status: 'in_progress' }), completed(fileChange)],
      expected: [
        toolUse('f1', 'file_change', { changes: [{ path: 'a.ts', kind: 'update' }], status: 'in_progress' }),
        toolResult('f1', JSON.stringify({ changes: [{ path: 'a.ts', kind: 'update' }], status: 'completed' }), false),
      ] },
    { name: 'an unknown item type is never dropped', lines: [started(unknownItem), completed({ ...unknownItem, status: 'completed' })],
      expected: [toolUse('w1', 'web_search', { query: 'stripe connect' }), toolResult('w1', JSON.stringify({ query: 'stripe connect', status: 'completed' }), false)] },
    { name: 'a completion whose start was never seen still gets its card', lines: [completed(commandOk)],
      expected: [toolUse('c1', 'Bash', { command: '/bin/bash -lc ls' }), toolResult('c1', 'a.ts\nb.ts\n', false)] },
    { name: 'turn.completed is the success result', lines: [line({ type: 'turn.completed', usage: { input_tokens: 1 } })],
      expected: [{ type: 'result', subtype: 'success', is_error: false }] },
    { name: 'turn.failed is an error result carrying the message', lines: [line({ type: 'turn.failed', error: { message: 'usage limit' } })],
      expected: [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'usage limit' }] },
    { name: 'a top-level error is an error result too', lines: [line({ type: 'error', message: 'stream disconnected' })],
      expected: [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'stream disconnected' }] },
    { name: 'turn.started and item.updated say nothing the pair does not', lines: [line({ type: 'turn.started' }), line({ type: 'item.updated', item: commandStart })], expected: [] },
  ];

  for (const row of table) {
    it(row.name, () => {
      const mapper = new CodexTraceMapper();
      const events = row.lines.flatMap((l) => mapper.map(l).events);
      expect(events).toEqual(row.expected);
    });
  }
});

describe('CodexTraceMapper — what the engine reads at the end', () => {
  it('reports the thread id, the reply the turn closed with and completion', () => {
    const mapper = new CodexTraceMapper();
    expect(mapper.map(line({ type: 'thread.started', thread_id: 'thr-1' }))).toEqual({ events: [], threadId: 'thr-1' });
    mapper.map(completed({ id: 'm1', type: 'agent_message', text: 'First.' }));
    mapper.map(started({ id: 'c1', type: 'command_execution', command: 'ls' }));
    mapper.map(completed({ id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: 0 }));
    mapper.map(completed({ id: 'm2', type: 'agent_message', text: 'Second.' }));
    mapper.map(completed({ id: 'm3', type: 'agent_message', text: 'Third.' }));
    expect(mapper.completed).toBe(false);
    mapper.map(line({ type: 'turn.completed' }));
    expect(mapper.threadId).toBe('thr-1');
    // "First." came before a command: work, drawn in the trace only.
    expect(mapper.reply).toBe('Second.\n\nThird.');
    expect(mapper.completed).toBe(true);
    expect(mapper.failure).toBeNull();
  });

  it('keeps a failure message and a line that was not JSON', () => {
    const mapper = new CodexTraceMapper();
    expect(mapper.map('ERROR: You\'ve hit your usage limit')).toEqual({ events: [], unparsed: "ERROR: You've hit your usage limit" });
    expect(mapper.map('   ')).toEqual({ events: [] });
    expect(mapper.map('42')).toEqual({ events: [], unparsed: '42' });
    mapper.map(line({ type: 'turn.failed', error: { message: 'boom' } }));
    expect(mapper.failure).toBe('boom');
    expect(mapper.completed).toBe(false);
  });

  it('ignores a malformed item rather than throwing mid-stream', () => {
    const mapper = new CodexTraceMapper();
    expect(mapper.map(line({ type: 'item.completed', item: { type: 'agent_message' } })).events).toEqual([]);
    expect(mapper.map(line({ type: 'item.started' })).events).toEqual([]);
  });
});
