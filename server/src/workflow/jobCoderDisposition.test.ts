import { describe, it, expect, vi } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { jobCoderDisposition, type JobCoderDispositionJob } from './jobCoderDisposition.js';

const TASK_ID = '0e000020-0000-4000-8000-000000000000';

/** The shape of every coder graph: a trigger, a worktree, the coder's terminal node. */
function coderGraph(
  kind: 'claude' | 'codex',
  data: Record<string, unknown> = {},
): WorkflowDefinition {
  return {
    nodes: [
      { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'w', type: 'worktree', position: { x: 100, y: 0 }, data: {} },
      { id: 'c', type: 'terminal', position: { x: 200, y: 0 }, data: { command: `${kind} …`, liveCoder: { kind }, ...data } },
    ],
    edges: [
      { id: 'e1', source: 't', target: 'w' },
      { id: 'e2', source: 'w', target: 'c' },
    ],
  } as WorkflowDefinition;
}

const job = (overrides: Partial<JobCoderDispositionJob> = {}): JobCoderDispositionJob => ({
  id: 'job_1',
  todoId: TASK_ID,
  gitWorktreePath: '/repo/.worktrees/ticket-1',
  projectPath: '/repo',
  coderLaunchMode: 'terminal',
  ...overrides,
});

describe('jobCoderDisposition', () => {
  it('answers null for a graph that launches no coder', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo ok' } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'a' }],
    } as WorkflowDefinition;
    const resolve = vi.fn(() => 'never-asked');
    expect(jobCoderDisposition(def, job(), resolve)).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resumes when the CLI holds the conversation pinned to the task', () => {
    const resolve = vi.fn(() => 'session-id');
    expect(jobCoderDisposition(coderGraph('claude'), job(), resolve)).toEqual({ kind: 'claude', resumes: true });
  });

  it('starts when the CLI holds nothing for the task', () => {
    const resolve = vi.fn(() => null);
    expect(jobCoderDisposition(coderGraph('codex'), job(), resolve)).toEqual({ kind: 'codex', resumes: false });
  });

  it('asks with the inputs the run itself uses: the task id and the coder cwd', () => {
    const resolve = vi.fn(() => null);
    jobCoderDisposition(coderGraph('claude'), job(), resolve);
    // The worktree is where the coder runs — the node has no cwd of its own.
    expect(resolve).toHaveBeenCalledWith('claude', { taskId: TASK_ID, cwd: '/repo/.worktrees/ticket-1' }, 'terminal');
  });

  it("prefers the node's own cwd, then the worktree, then the project checkout", () => {
    const resolve = vi.fn(() => null);
    jobCoderDisposition(coderGraph('claude', { cwd: '/elsewhere ' }), job(), resolve);
    expect(resolve).toHaveBeenLastCalledWith('claude', expect.objectContaining({ cwd: '/elsewhere' }), 'terminal');

    jobCoderDisposition(coderGraph('claude'), job({ gitWorktreePath: undefined }), resolve);
    expect(resolve).toHaveBeenLastCalledWith('claude', expect.objectContaining({ cwd: '/repo' }), 'terminal');
  });

  it('names a job with no ticket by its own id, as the run context does', () => {
    const resolve = vi.fn(() => null);
    jobCoderDisposition(coderGraph('claude'), job({ todoId: null }), resolve);
    expect(resolve).toHaveBeenCalledWith('claude', expect.objectContaining({ taskId: 'job_1' }), 'terminal');
  });

  it('passes the launch mode through — a chat-owned claude looks in a different tree', () => {
    const resolve = vi.fn(() => 'session-id');
    expect(jobCoderDisposition(coderGraph('claude'), job({ coderLaunchMode: 'chat' }), resolve)).toEqual({ kind: 'claude', resumes: true });
    expect(resolve).toHaveBeenCalledWith('claude', expect.anything(), 'chat');
  });

  it('resumes if any coder node in the graph can', () => {
    const def = coderGraph('claude');
    def.nodes.push({ id: 'c2', type: 'terminal', position: { x: 300, y: 0 }, data: { command: 'codex …', liveCoder: { kind: 'codex' }, cwd: '/other' } } as never);
    const resolve = vi.fn((kind: string) => (kind === 'codex' ? 'session' : null));
    expect(jobCoderDisposition(def, job(), resolve)).toEqual({ kind: 'codex', resumes: true });
  });
});
