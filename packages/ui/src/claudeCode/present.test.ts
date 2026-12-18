import { describe, it, expect } from 'vitest';
import { claudeToolLine, claudeToolSummary, formatClaudeSessionAge, claudeResumeCommand, humanizeToolName, shortSessionId, formatClaudeElapsed, groupReplies } from './present';

describe('claudeToolSummary', () => {
  it('shows the argument that identifies the call', () => {
    expect(claudeToolSummary({ id: '1', name: 'Bash', input: { command: 'pnpm test' } })).toBe('pnpm test');
    expect(claudeToolSummary({ id: '1', name: 'Edit', input: { file_path: '/a/b.ts' } })).toBe('/a/b.ts');
    expect(claudeToolSummary({ id: '1', name: 'Grep', input: { pattern: 'TODO' } })).toBe('TODO');
    expect(claudeToolSummary({ id: '1', name: 'Task', input: { description: 'audit routes' } })).toBe('audit routes');
    expect(claudeToolSummary({ id: '1', name: 'TodoWrite', input: { todos: [1, 2, 3] } })).toBe('3 items');
  });

  it('falls back to compact JSON, truncated', () => {
    expect(claudeToolSummary({ id: '1', name: 'Custom', input: { a: 1 } })).toBe('{"a":1}');
    const long = claudeToolSummary({ id: '1', name: 'Custom', input: { a: 'x'.repeat(200) } });
    expect(long.length).toBeLessThanOrEqual(81);
    expect(long.endsWith('…')).toBe(true);
  });

  it('renders nothing rather than empty braces for an argument-less call', () => {
    expect(claudeToolSummary({ id: '1', name: 'Custom', input: {} })).toBe('');
    expect(claudeToolSummary({ id: '1', name: 'Custom', input: undefined })).toBe('');
  });

  it('tolerates a missing expected argument', () => {
    expect(claudeToolSummary({ id: '1', name: 'Bash', input: {} })).toBe('');
  });
});

describe('session presentation', () => {
  it('describes how long ago a conversation was touched', () => {
    const now = Date.parse('2026-09-01T12:00:00Z');
    expect(formatClaudeSessionAge(now - 5_000, now)).toBe('5s ago');
    expect(formatClaudeSessionAge(now - 3 * 3600_000, now)).toBe('3h ago');
  });

  it('spells out the command that continues a conversation in a terminal', () => {
    expect(claudeResumeCommand('11111111-2222-3333-4444-555555555555')).toBe(
      'claude --resume 11111111-2222-3333-4444-555555555555',
    );
  });

  it('shortens a session id for headers', () => {
    expect(shortSessionId('11111111-2222-3333-4444-555555555555')).toBe('11111111');
  });
});

describe('claudeToolLine', () => {
  const line = (name: string, input: unknown, result?: { content: string; isError: boolean }) =>
    claudeToolLine({ id: '1', name, input, result });

  it('reads like the terminal: an action and its subject', () => {
    expect(line('Read', { file_path: 'src/foo.ts' })).toMatchObject({ verb: 'Read', subject: 'src/foo.ts', subjectStyle: 'code', status: 'pending' });
    expect(line('Bash', { command: 'pnpm test' }, { content: '…', isError: false })).toMatchObject({ verb: 'Ran', subject: 'pnpm test', status: 'done' });
    expect(line('Grep', { pattern: 'TODO' })).toMatchObject({ verb: 'Searched for', subject: 'TODO', subjectStyle: 'quote' });
    expect(line('TaskGet', { taskId: '0e000027-0000-4000-8000-000000000000' })).toMatchObject({ verb: 'Looked up task', subject: '0e000027' });
    // The subagent tool is `Agent` on 2.1.267 (formerly `Task`); both delegate.
    expect(line('Agent', { description: 'count files', subagent_type: 'Explore' })).toMatchObject({ verb: 'Delegated', subject: 'count files' });
  });

  it('never prints JSON: an unknown tool gets a humanised name and its one identifying argument', () => {
    expect(line('mcp__linear__create_issue', { title: 'Fix login', body: '…' })).toMatchObject({ verb: 'Create issue', subject: 'Fix login' });
    expect(line('SomethingNew', { a: 1, b: { c: 2 } })).toMatchObject({ verb: 'Something new', subject: null });
    expect(line('ToolSearch', { query: 'select:TaskGet', max_results: 3 })).toMatchObject({ verb: 'Looked up tools', subject: null });
    expect(humanizeToolName('TaskList')).toBe('Task list');
  });

  it('truncates a long subject rather than wrapping the line', () => {
    const { subject } = line('Bash', { command: 'x'.repeat(200) });
    expect(subject!.length).toBeLessThanOrEqual(60);
    expect(subject!.endsWith('…')).toBe(true);
  });

  it('adds a terse note only where the result is worth a word', () => {
    expect(line('TaskGet', { taskId: 't' }, { content: 'Task not found', isError: false }).note).toBe('Task not found');
    expect(line('Grep', { pattern: 'x' }, { content: 'a.ts:1\nb.ts:2\nc.ts:9', isError: false }).note).toBe('3 results');
    expect(line('Grep', { pattern: 'x' }, { content: 'No matches found', isError: false }).note).toBe('no matches');
    expect(line('Read', { file_path: 'f' }, { content: 'line 1\nline 2', isError: false }).note).toBeNull();
    expect(line('Bash', { command: 'ls' }, { content: '{"weird":"json"}', isError: false }).note).toBeNull();
  });

  it('marks a failure with the first line of what went wrong', () => {
    expect(line('Bash', { command: 'pnpm test' }, { content: 'Error: 3 tests failed\nstack…', isError: true })).toMatchObject({ status: 'failed', note: 'Error: 3 tests failed' });
    expect(line('Bash', { command: 'x' }, { content: '', isError: true }).note).toBe('failed');
  });

  it('says a call cut off without its result was interrupted, not that it is running', () => {
    expect(claudeToolLine({ id: '1', name: 'Bash', input: { command: 'node b.js' }, interrupted: true }))
      .toMatchObject({ verb: 'Ran', subject: 'node b.js', status: 'interrupted', note: 'interrupted' });
  });
});

describe('formatClaudeElapsed', () => {
  it('reads like the terminal\'s task timer', () => {
    expect(formatClaudeElapsed(0)).toBe('0s');
    expect(formatClaudeElapsed(4_200)).toBe('4s');
    expect(formatClaudeElapsed(65_000)).toBe('1m 5s');
    expect(formatClaudeElapsed(3_725_000)).toBe('1h 2m');
  });
});

describe('groupReplies', () => {
  const turn = (id: string, role: 'assistant' | 'user' | 'notice') => ({ id, role, blocks: [] });

  it('draws a run of assistant turns as one reply, and everything else on its own', () => {
    const groups = groupReplies([turn('u1', 'user'), turn('a1', 'assistant'), turn('a2', 'assistant'), turn('u2', 'user'), turn('a3', 'assistant')]);
    expect(groups.map((g) => g.map((t) => t.id))).toEqual([['u1'], ['a1', 'a2'], ['u2'], ['a3']]);
  });

  it('ends a reply at a notice: the CLI speaking between two assistant turns', () => {
    const groups = groupReplies([turn('a1', 'assistant'), turn('n1', 'notice'), turn('a2', 'assistant')]);
    expect(groups.map((g) => g.map((t) => t.id))).toEqual([['a1'], ['n1'], ['a2']]);
  });
});
