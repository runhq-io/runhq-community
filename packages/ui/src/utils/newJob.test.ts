import { describe, expect, it } from 'vitest';
import {
  buildNewJobPayload,
  findTodoChannel,
  ticketPlacement,
  newJobTaskTitle,
  resolveNewJobWorktree,
  encodeCoderPick,
  decodeCoderPick,
  parseCoderPick,
  coderModelChoices,
  resolveCoderPick,
} from './newJob';

describe('newJobTaskTitle', () => {
  it('uses the seed, else the first line, else Untitled', () => {
    expect(newJobTaskTitle('a\nb', 'Fix deploy')).toBe('Fix deploy');
    expect(newJobTaskTitle('  first line\nsecond')).toBe('first line');
    expect(newJobTaskTitle('   ')).toBe('Untitled');
    expect(newJobTaskTitle('x'.repeat(100))).toBe('x'.repeat(77) + '…');
  });
});

describe('ticketPlacement', () => {
  it('names the ticket list when this client holds it, else only the project', () => {
    expect(ticketPlacement('p1', [{ id: 'c1', type: 'chat', name: 'general' }, { id: 't1', type: 'todo', name: 'Todo' }]))
      .toEqual({ channelId: 't1', projectId: 'p1' });
    // No list known here: the workspace picks (and if need be makes) the project's list.
    expect(ticketPlacement('p1', [{ id: 'c1', type: 'chat', name: 'general' }])).toEqual({ projectId: 'p1' });
    expect(ticketPlacement('p1', [])).toEqual({ projectId: 'p1' });
  });
});

describe('findTodoChannel', () => {
  it('matches a todo channel or a legacy chat named todo', () => {
    expect(findTodoChannel([{ type: 'chat', name: 'general' }, { type: 'todo', name: 'Feedback' }])?.name).toBe('Feedback');
    expect(findTodoChannel([{ type: null, name: 'todo' }])?.name).toBe('todo');
    expect(findTodoChannel([{ type: 'chat', name: 'general' }])).toBeUndefined();
  });
});

describe('resolveNewJobWorktree', () => {
  it('follows the default until touched, and needs a folder and GitHub', () => {
    expect(resolveNewJobWorktree({ choice: null, worktreeAvailable: true, defaultOn: true, branchAllowed: true })).toEqual({ useWorktree: true, effective: true });
    expect(resolveNewJobWorktree({ choice: null, worktreeAvailable: true, defaultOn: false, branchAllowed: true }).effective).toBe(false);
    expect(resolveNewJobWorktree({ choice: true, worktreeAvailable: true, defaultOn: false, branchAllowed: false }).effective).toBe(false);
    expect(resolveNewJobWorktree({ choice: true, worktreeAvailable: false, defaultOn: true, branchAllowed: true }).effective).toBe(false);
  });
});

describe('buildNewJobPayload', () => {
  it('sends the description as the command only without a task', () => {
    expect(buildNewJobPayload({ projectId: 'p', todoId: null, description: ' Fix it ', createBranch: true, remoteBrowser: false }))
      .toEqual({ projectId: 'p', command: 'Fix it' });
    expect(buildNewJobPayload({ projectId: 'p', todoId: 't', description: 'Fix it', createBranch: true, remoteBrowser: true }))
      .toEqual({ projectId: 'p', todoId: 't', createBranch: true, remoteBrowser: true });
  });
  it('asks for a branch only with a task and only when chosen', () => {
    expect(buildNewJobPayload({ projectId: 'p', todoId: 't', description: '', createBranch: false, remoteBrowser: false }))
      .toEqual({ projectId: 'p', todoId: 't' });
    expect(buildNewJobPayload({ projectId: 'p', todoId: null, description: '', createBranch: true, remoteBrowser: false }))
      .toEqual({ projectId: 'p' });
  });
  it('names no agent: the server runs every job on the workspace job agent', () => {
    const payload = buildNewJobPayload({ projectId: 'p', todoId: null, description: 'Fix it', createBranch: false, remoteBrowser: false });
    expect(payload).not.toHaveProperty('agentId');
    expect(payload).not.toHaveProperty('agentConfig');
  });
});

describe('coder picks', () => {
  const options = {
    coders: [
      { kind: 'claude' as const, label: 'Claude Code', loggedIn: true, models: [{ value: 'opus', displayName: 'Opus', description: '' }] },
      { kind: 'codex' as const, label: 'Codex', loggedIn: true, models: [{ value: 'default', displayName: 'Default', description: '' }, { value: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: '' }] },
    ],
    last: null,
  };

  it('round-trips through a select value, a model id holding ":" included', () => {
    for (const pick of [{ kind: 'claude' as const, model: null }, { kind: 'codex' as const, model: 'gpt-6-astra' }, { kind: 'claude' as const, model: 'claude-x:1m' }]) {
      expect(decodeCoderPick(encodeCoderPick(pick))).toEqual(pick);
    }
    expect(decodeCoderPick('gemini:pro')).toBeNull();
    expect(decodeCoderPick('claude')).toBeNull();
  });

  it('a coder whose CLI lists no default still offers it, first', () => {
    expect(coderModelChoices(options.coders[0]).map((m) => m.value)).toEqual(['default', 'opus']);
    expect(coderModelChoices(options.coders[1]).map((m) => m.value)).toEqual(['default', 'gpt-6-astra']);
  });

  it('shows the pick made here, else the last, else Claude Code’s default — each only while offered', () => {
    expect(resolveCoderPick(options, null)).toEqual({ kind: 'claude', model: null });
    expect(resolveCoderPick({ ...options, last: { kind: 'codex', model: 'gpt-6-astra' } }, null)).toEqual({ kind: 'codex', model: 'gpt-6-astra' });
    expect(resolveCoderPick({ ...options, last: { kind: 'codex', model: 'gpt-6-astra' } }, { kind: 'claude', model: 'opus' })).toEqual({ kind: 'claude', model: 'opus' });
    expect(resolveCoderPick({ ...options, last: { kind: 'codex', model: 'gone' } }, null)).toEqual({ kind: 'claude', model: null });
  });

  it('reads a stored pick defensively', () => {
    expect(parseCoderPick({ kind: 'codex', model: 'default' })).toEqual({ kind: 'codex', model: null });
    expect(parseCoderPick({ kind: 'codex', model: 3 })).toBeNull();
    expect(parseCoderPick('codex')).toBeNull();
  });

  it('the job payload carries the pick only when there is one', () => {
    const base = { projectId: 'p', todoId: 't', description: 'x', createBranch: false, remoteBrowser: false };
    expect(buildNewJobPayload(base)).not.toHaveProperty('coder');
    expect(buildNewJobPayload({ ...base, coder: { kind: 'codex', model: 'gpt-6-astra' } }).coder).toEqual({ kind: 'codex', model: 'gpt-6-astra' });
  });
});
