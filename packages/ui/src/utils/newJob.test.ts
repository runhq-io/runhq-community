import { describe, expect, it } from 'vitest';
import {
  buildNewJobPayload,
  findTodoChannel,
  ticketPlacement,
  newJobTaskTitle,
  resolveNewJobWorktree,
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
