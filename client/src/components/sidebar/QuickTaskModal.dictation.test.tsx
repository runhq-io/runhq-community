// @vitest-environment jsdom
/**
 * Dictating a New Job's description: the mic beside the field fills it the
 * way the chat composer's does, and the job starts with what is on screen.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition } from '../../test/fakeSpeechRecognition';

vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return { ...actual, useAgentEntityList: () => [], useChannelsByProject: () => [] };
});
vi.mock('../../hooks/useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => ({ linked: true, loading: false }),
}));

import { QuickTaskModal } from './QuickTaskModal';

let createJob: ReturnType<typeof vi.fn>;
let createTodo: ReturnType<typeof vi.fn>;

beforeEach(() => {
  installFakeSpeechRecognition();
  createJob = vi.fn().mockResolvedValue('job-1');
  useJobStore.setState({ createJob: createJob as any });
  createTodo = vi.fn().mockResolvedValue('todo-1');
  useTodoStore.setState({ createTodo: createTodo as any });
  useProjectStore.setState({ projects: new Map() });
});
afterEach(() => {
  cleanup();
  uninstallFakeSpeechRecognition();
});

function renderModal() {
  render(<QuickTaskModal projectId="proj-abc" onClose={vi.fn()} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />);
  return {
    description: screen.getByPlaceholderText('What should the agent do?') as HTMLTextAreaElement,
    mic: screen.getByRole('button', { name: 'Dictate' }),
  };
}

describe('QuickTaskModal — dictating the description', () => {
  it('writes the spoken words after what was typed and revises the interim tail', () => {
    const { description, mic } = renderModal();
    fireEvent.change(description, { target: { value: 'Please' } });
    fireEvent.click(mic);
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'refactor', final: false }]));
    expect(description.value).toBe('Please refactor');
    act(() => rec.results([{ text: 'refactor the parser', final: true }]));
    expect(description.value).toBe('Please refactor the parser');
    expect(document.activeElement).toBe(description);
  });

  it('keeps listening while the user types, and puts what is said next after it', () => {
    const { description, mic } = renderModal();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    fireEvent.change(description, { target: { value: 'typed first' } });
    expect(rec.abort).not.toHaveBeenCalled();
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    act(() => rec.results([{ text: 'then spoken', final: true }]));
    expect(description.value).toBe('typed first then spoken');
  });

  it('starting mid-dictation stops it first, then starts the job with everything that was said', async () => {
    const { description, mic } = renderModal();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'add a dark', final: false }]));
    await act(async () => {
      fireEvent.keyDown(description, { key: 'Enter', ctrlKey: true });
    });
    expect(rec.stop).toHaveBeenCalled();
    expect(rec.abort).not.toHaveBeenCalled();
    expect(createJob).not.toHaveBeenCalled();
    // The press registered: Start job spins while the last words land.
    expect(screen.getByRole('button', { name: 'Start job' }).querySelector('.animate-spin')).toBeTruthy();
    // A second press while the last words land starts nothing more.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start job' }));
    });
    await act(async () => {
      rec.results([{ text: 'add a dark mode toggle', final: true }]);
      rec.end();
    });
    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    // The job is tracked: its ticket (filed by project — no list is known
    // here) carries everything that was said, and the job works that ticket.
    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(createTodo.mock.calls[0][0]).toMatchObject({ projectId: 'proj-abc', title: 'add a dark mode toggle' });
    expect(createJob.mock.calls[0][0].todoId).toBe('todo-1');
  });
});
