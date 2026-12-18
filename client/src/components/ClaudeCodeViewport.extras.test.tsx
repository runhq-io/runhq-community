// @vitest-environment jsdom
/**
 * The Formatted view's checklist, goal, recap and background-output panel,
 * fed the event shapes claude 2.1.337 sends (see packages/ui reducer tests).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { useServerStatusStore } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

let emit: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null;
let claudeCode: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  emit = null;
  claudeCode = {
    connect: vi.fn().mockResolvedValue({ success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
    send: vi.fn().mockResolvedValue({ success: true }),
    signalUserInput: vi.fn(),
    answerQuestion: vi.fn().mockResolvedValue({ success: true }),
    interrupt: vi.fn().mockResolvedValue({ success: true }),
    taskOutput: vi.fn().mockResolvedValue({ success: true, output: 'boot\n\u001b[32mready\u001b[0m on :3000\n', totalBytes: 40, truncated: false }),
    stopTask: vi.fn().mockResolvedValue({ success: true }),
    disconnect: vi.fn(),
    onEvent: vi.fn((cb: typeof emit) => {
      emit = cb;
      return () => {};
    }),
  };
  (window as unknown as { server: unknown }).server = { claudeCode };
  useServerStatusStore.getState().reset();
  useServerStatusStore.getState().applyServerInfo({ version: 'v1', features: { backgroundTaskControl: true } });
});
afterEach(() => {
  vi.useRealTimers();
});

const live = async (event: ClaudeStreamEvent) => {
  await act(async () => {
    emit?.({ instanceId: 'claude-1', event });
  });
};

async function open() {
  render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
  await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
}

const todoWrite = (id: string, statuses: string[]): ClaudeStreamEvent => ({
  type: 'assistant',
  message: {
    id: `m-${id}`,
    content: [{
      type: 'tool_use',
      id,
      name: 'TodoWrite',
      input: { todos: statuses.map((status, i) => ({ content: `Step ${i + 1}`, activeForm: `Doing step ${i + 1}`, status })) },
    }],
  },
});

describe('the checklist', () => {
  it('shows every item live, names the one in progress, and folds when all are done', async () => {
    await open();
    await live(todoWrite('t1', ['completed', 'in_progress', 'pending']));
    const list = screen.getByTestId('todo-checklist');
    expect(within(list).getAllByText('Doing step 2')).toHaveLength(2); // headline and its row
    expect(within(list).getByText('1/3')).toBeTruthy();
    expect(within(list).getByLabelText('Checklist').querySelectorAll('li')).toHaveLength(3);

    await live(todoWrite('t2', ['completed', 'completed', 'completed']));
    expect(within(list).getByText('All 3 done')).toBeTruthy();
    expect(within(list).queryByLabelText('Checklist')).toBeNull();
    fireEvent.click(within(list).getByText('All 3 done'));
    expect(within(list).getByLabelText('Checklist').querySelectorAll('li')).toHaveLength(3);
  });
});

describe('the goal', () => {
  it('shows the running goal and clears it with the CLI’s own /goal clear', async () => {
    await open();
    await live({ type: 'runhq:goal_status', goal: { met: false, sentinel: true, condition: 'tests pass' }, at: 1 });
    await live({ type: 'runhq:goal_status', goal: { met: false, condition: 'tests pass', reason: '2 failing' }, at: 2 });
    const goal = screen.getByTestId('goal-indicator');
    expect(within(goal).getByText('tests pass')).toBeTruthy();
    expect(within(goal).getByText('1 check · 2 failing')).toBeTruthy();
    fireEvent.click(within(goal).getByText('Clear'));
    await waitFor(() => expect(claudeCode.send).toHaveBeenCalledWith('claude-1', '/goal clear', expect.objectContaining({ messageId: expect.any(String) })));
  });

  it('says it was met until dismissed, and goes when cleared', async () => {
    await open();
    await live({ type: 'runhq:goal_status', goal: { met: false, sentinel: true, condition: 'tests pass' }, at: 1 });
    await live({ type: 'runhq:goal_status', goal: { met: true, condition: 'tests pass', reason: 'all green', iterations: 1 }, at: 2 });
    expect(screen.getByText('Goal met')).toBeTruthy();
    fireEvent.click(within(screen.getByTestId('goal-indicator')).getByLabelText('Dismiss'));
    expect(screen.queryByTestId('goal-indicator')).toBeNull();

    await live({ type: 'runhq:goal_status', goal: { met: false, sentinel: true, condition: 'ship it' }, at: 3 });
    expect(screen.getByTestId('goal-indicator')).toBeTruthy();
    await live({ type: 'runhq:goal_status', goal: { met: true, sentinel: true, condition: 'ship it' }, at: 4 });
    expect(screen.queryByTestId('goal-indicator')).toBeNull();
  });
});

describe('/recap', () => {
  it('draws the CLI’s answer as a recap, not an error', async () => {
    await open();
    await live({
      type: 'assistant',
      local_command_run: { command: 'recap', args: '' },
      message: { id: 'r1', model: '<synthetic>', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Notes.txt is created; nothing is left to do.' }] },
    });
    const recap = screen.getByTestId('claude-recap');
    expect(within(recap).getByText('Recap')).toBeTruthy();
    expect(within(recap).getByText('Notes.txt is created; nothing is left to do.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a background command’s output', () => {
  const tasks = (list: Array<{ task_id: string; task_type: string; description: string }>): ClaudeStreamEvent =>
    ({ type: 'system', subtype: 'background_tasks_changed', tasks: list, runhqAt: Date.now() } as ClaudeStreamEvent);

  it('opens from its row, renders the colours, polls while it runs, and stops', async () => {
    await open();
    await live(tasks([{ task_id: 'b1', task_type: 'local_bash', description: 'pnpm dev' }, { task_id: 'a1', task_type: 'local_agent', description: 'Review' }]));
    const strip = screen.getByLabelText('Background work');
    // A subagent has no output to open; it can still be stopped.
    expect(within(strip).getByText('Review').closest('button')).toBeNull();

    fireEvent.click(within(strip).getByText('pnpm dev'));
    const panel = await screen.findByTestId('task-output-panel');
    await waitFor(() => expect(within(panel).getByText('ready')).toBeTruthy());
    expect(within(panel).getByText('ready').className).toContain('text-green-400');
    expect(within(panel).queryByText(/\u001b|\[32m/)).toBeNull();
    expect(claudeCode.taskOutput).toHaveBeenCalledWith('claude-1', 'b1');
    // Still running: read again.
    await waitFor(() => expect(claudeCode.taskOutput.mock.calls.length).toBeGreaterThan(1), { timeout: 3000 });

    fireEvent.click(within(panel).getByText('Stop'));
    await waitFor(() => expect(claudeCode.stopTask).toHaveBeenCalledWith('claude-1', 'b1'));

    // Ended: the panel stays open on what it left, with no Stop.
    await live(tasks([{ task_id: 'a1', task_type: 'local_agent', description: 'Review' }]));
    expect(within(panel).getByText('Ended')).toBeTruthy();
    expect(within(panel).queryByText('Stop')).toBeNull();
  });

  it('stops a subagent from its row', async () => {
    await open();
    await live(tasks([{ task_id: 'a1', task_type: 'local_agent', description: 'Review' }]));
    fireEvent.click(screen.getByLabelText('Stop Review'));
    await waitFor(() => expect(claudeCode.stopTask).toHaveBeenCalledWith('claude-1', 'a1'));
  });

  it('is a plain list on a server that predates task output/stop', async () => {
    // An older image answers claude:task_output with "Unknown claude message".
    useServerStatusStore.getState().applyServerInfo({ version: 'v0', features: { githubJobDispatch: true } });
    await open();
    await live(tasks([{ task_id: 'b1', task_type: 'local_bash', description: 'pnpm dev' }, { task_id: 'a1', task_type: 'local_agent', description: 'Review' }]));
    const strip = screen.getByLabelText('Background work');
    expect(within(strip).getByText('pnpm dev').closest('button')).toBeNull();
    expect(screen.queryByLabelText('Stop pnpm dev')).toBeNull();
    expect(screen.queryByLabelText('Stop Review')).toBeNull();
    expect(screen.queryByTestId('task-output-panel')).toBeNull();
    expect(claudeCode.taskOutput).not.toHaveBeenCalled();
  });
});

describe('a subagent’s work', () => {
  const tasks = (list: Array<{ task_id: string; task_type: string; description: string; parent_task_id?: string }>): ClaudeStreamEvent =>
    ({ type: 'system', subtype: 'background_tasks_changed', tasks: list, runhqAt: Date.now() } as ClaudeStreamEvent);
  const AGENT = { task_id: 'af18dfb12f95e0102', task_type: 'local_agent', description: 'HARB-2: Harbor bugs + dupes' };
  // What the server reads from the agent's transcript (claude 2.1.341 shapes).
  const prompt = { type: 'user', uuid: '00000000-0000-4000-8000-000000000001', message: { role: 'user', content: 'Fix the harbor bugs, then dedupe the listings.' } };
  const call = { type: 'assistant', uuid: '00000000-0000-4000-8000-000000000002', message: { id: 'msg_1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls /srv/harbor', description: 'List harbor files' } }] } };
  const result = { type: 'user', uuid: '00000000-0000-4000-8000-000000000003', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.ts\nb.ts' }] } };
  const reply = { type: 'assistant', uuid: '00000000-0000-4000-8000-000000000004', message: { id: 'msg_2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fixed two harbor bugs.' }] } };

  /** The agent's transcript as the server reads it: everything (no `after`), or what was filed after `after`. */
  let filed: object[];
  beforeEach(() => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v1', features: { backgroundTaskControl: true, agentTranscript: true } });
    filed = [prompt, call];
    claudeCode.agentTranscript = vi.fn(async (_instanceId: string, _agentId: string, after?: number) => (
      after === undefined
        ? { success: true, events: [...filed], next: filed.length, reset: true, trimmed: false, found: true }
        : { success: true, events: filed.slice(after), next: filed.length, reset: false, trimmed: false, found: true }
    ));
  });

  it('opens from its row: the prompt, its tool calls as tool lines, its text and current step, live; readable after it ends', async () => {
    await open();
    await live(tasks([AGENT]));
    fireEvent.click(within(screen.getByLabelText('Background work')).getByText(AGENT.description));

    const panel = await screen.findByTestId('agent-panel');
    await waitFor(() => expect(within(panel).getByTestId('agent-prompt').textContent).toContain('Fix the harbor bugs'));
    expect(within(panel).getByText('ls /srv/harbor').closest('[data-tool-line]')!.querySelector('.animate-spin')).not.toBeNull();
    expect(claudeCode.agentTranscript).toHaveBeenCalledWith('claude-1', AGENT.task_id, undefined);

    // Its current step, as the CLI reports it.
    await live({ type: 'system', subtype: 'task_progress', task_id: AGENT.task_id, description: 'Running List harbor files' } as ClaudeStreamEvent);
    expect(within(panel).getByTestId('agent-working').textContent).toContain('Running List harbor files');

    // Still running: read on from where the last read stopped.
    filed.push(result);
    await waitFor(() => expect(claudeCode.agentTranscript).toHaveBeenCalledWith('claude-1', AGENT.task_id, 2), { timeout: 3000 });
    // The call's line settles: its result arrived in a later read.
    const line = () => within(panel).getByText('ls /srv/harbor').closest('[data-tool-line]')!;
    await waitFor(() => expect(line().querySelector('.animate-spin')).toBeNull());

    fireEvent.click(within(panel).getByText('Stop'));
    await waitFor(() => expect(claudeCode.stopTask).toHaveBeenCalledWith('claude-1', AGENT.task_id));

    // Ended — and, as the CLI does (2.1.341), the agent's closing message is
    // filed only after the task has left the list: a read at the end alone
    // would miss it.
    const atEnd = claudeCode.agentTranscript.mock.calls.length;
    await live(tasks([]));
    await waitFor(() => expect(claudeCode.agentTranscript.mock.calls.length).toBeGreaterThan(atEnd));
    filed.push(reply);
    await waitFor(() => expect(within(panel).getByText('Fixed two harbor bugs.')).toBeTruthy(), { timeout: 3000 });
    expect(within(panel).getByText('Ended')).toBeTruthy();
    expect(within(panel).queryByText('Stop')).toBeNull();
    expect(within(panel).queryByTestId('agent-working')).toBeNull();

    // Once the file has settled, it is not read again.
    await act(async () => { await new Promise((r) => setTimeout(r, 4500)); });
    const settled = claudeCode.agentTranscript.mock.calls.length;
    expect(claudeCode.agentTranscript).toHaveBeenLastCalledWith('claude-1', AGENT.task_id, 4);
    await act(async () => { await new Promise((r) => setTimeout(r, 1500)); });
    expect(claudeCode.agentTranscript.mock.calls.length).toBe(settled);
  }, 20000);

  it('stops from the row’s Stop without opening the panel', async () => {
    await open();
    await live(tasks([AGENT]));
    fireEvent.click(screen.getByLabelText(`Stop ${AGENT.description}`));
    await waitFor(() => expect(claudeCode.stopTask).toHaveBeenCalledWith('claude-1', AGENT.task_id));
    expect(screen.queryByTestId('agent-panel')).toBeNull();
    expect(claudeCode.agentTranscript).not.toHaveBeenCalled();
  });

  it('opens an agent another agent launched', async () => {
    await open();
    await live(tasks([AGENT, { task_id: 'a2c370752225a0dbf', task_type: 'local_agent', description: 'Inner check', parent_task_id: AGENT.task_id }]));
    fireEvent.click(within(screen.getByLabelText('Background work')).getByText('Inner check'));
    await screen.findByTestId('agent-panel');
    expect(claudeCode.agentTranscript).toHaveBeenCalledWith('claude-1', 'a2c370752225a0dbf', undefined);
  });
});
