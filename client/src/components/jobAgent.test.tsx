// @vitest-environment jsdom
/**
 * New Task never asks which agent: the workspace's job agent runs every job,
 * resolved by the server. Where the person may start jobs (`onCreateAndAssign`),
 * the submit keys start one ("Create & start", with "Create without starting"
 * under its chevron); elsewhere there is a single "Create task". A task's
 * "Start job" is covered by hooks/useAssignAgentFlow.directStart.test.tsx.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CreateTodoPanel } from './CreateTodoPanel';

afterEach(cleanup);

const title = () => screen.getByPlaceholderText(/title/i);
const description = () => screen.getByPlaceholderText(/description/i);
const typeTitle = (text: string) => fireEvent.change(title(), { target: { value: text } });

describe('New Task, for someone who can start jobs', () => {
  function renderPanel() {
    const onCreate = vi.fn(async () => true);
    const onCreateAndAssign = vi.fn(async () => true);
    render(<CreateTodoPanel onClose={vi.fn()} onCreate={onCreate} onCreateAndAssign={onCreateAndAssign} />);
    return { onCreate, onCreateAndAssign };
  }

  it('is one "Create & start" split button — no separate Create task, no agent dropdown', async () => {
    const { onCreateAndAssign } = renderPanel();

    expect(screen.queryByRole('button', { name: 'Create task' })).toBeNull();
    expect(screen.queryByText('Auto-pick agent')).toBeNull();
    typeTitle('Fix the login redirect');
    fireEvent.click(screen.getByRole('button', { name: 'Create & start' }));

    // (title, description, attachments, visibility, useWorktree): no agent among them.
    await waitFor(() => expect(onCreateAndAssign).toHaveBeenCalledWith('Fix the login redirect', undefined, undefined, 'private', false));
  });

  it('⌘/Ctrl+Enter in the description starts the job', async () => {
    const { onCreate, onCreateAndAssign } = renderPanel();
    typeTitle('Fix the login redirect');
    fireEvent.keyDown(description(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(onCreateAndAssign).toHaveBeenCalled());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('Enter in the title starts the job', async () => {
    const { onCreate, onCreateAndAssign } = renderPanel();
    typeTitle('Fix the login redirect');
    fireEvent.keyDown(title(), { key: 'Enter' });
    await waitFor(() => expect(onCreateAndAssign).toHaveBeenCalled());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('a stray Shift changes nothing: Ctrl+Shift+Enter starts the job too', async () => {
    const { onCreate, onCreateAndAssign } = renderPanel();
    typeTitle('Fix the login redirect');
    fireEvent.keyDown(description(), { key: 'Enter', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(onCreateAndAssign).toHaveBeenCalled());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('Ctrl+Shift+Enter in the title starts the job too', async () => {
    const { onCreate, onCreateAndAssign } = renderPanel();
    typeTitle('Fix the login redirect');
    fireEvent.keyDown(title(), { key: 'Enter', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(onCreateAndAssign).toHaveBeenCalled());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('"Create without starting" (chevron menu) files the task with no job', async () => {
    const { onCreate, onCreateAndAssign } = renderPanel();
    typeTitle('Fix the login redirect');

    fireEvent.click(screen.getByRole('button', { name: 'More create options' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Create without starting/ }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreateAndAssign).not.toHaveBeenCalled();
  });
});

describe('New Task, for someone who cannot', () => {
  it('is a single primary "Create task", and ⌘/Ctrl+Enter only creates', async () => {
    const onCreate = vi.fn(async () => true);
    render(<CreateTodoPanel onClose={vi.fn()} onCreate={onCreate} />);
    expect(screen.getByRole('button', { name: 'Create task' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create & start' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More create options' })).toBeNull();

    typeTitle('Fix the login redirect');
    fireEvent.keyDown(description(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  });
});
