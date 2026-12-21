// @vitest-environment jsdom
/**
 * A task's Start job: one click on the remembered coder, named on the button;
 * the menu starts on any other coder and model.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import type { NewJobCoderOptions } from '@runhq/server-protocol';
import { StartJobButton } from './StartJobButton';

const OPTIONS: NewJobCoderOptions = {
  coders: [
    { kind: 'claude', label: 'Claude Code', loggedIn: true, models: [{ value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5' }, { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5' }] },
    { kind: 'codex', label: 'Codex', loggedIn: true, models: [{ value: 'default', displayName: 'Default', description: 'GPT-6.3-Astra · Most capable' }, { value: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', description: 'Fast' }] },
  ],
  last: { kind: 'codex', model: 'gpt-6.2-sol' },
};

function withServer(options: NewJobCoderOptions | null) {
  (window as unknown as { server: unknown }).server = { jobs: { coderOptions: vi.fn().mockResolvedValue(options) } };
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { server?: unknown }).server;
});

describe('StartJobButton', () => {
  it('names the remembered pick and starts on it in one click', async () => {
    withServer(OPTIONS);
    const onStart = vi.fn();
    render(<StartJobButton disabled={false} blockReason={null} onStart={onStart} />);
    await waitFor(() => expect(screen.getByTestId('task-start-job-coder').textContent).toBe('Codex · GPT-6.2-Sol'));
    fireEvent.click(screen.getByTestId('task-start-job'));
    expect(onStart).toHaveBeenCalledWith({ kind: 'codex', model: 'gpt-6.2-sol' });
  });

  it('with no remembered pick it is Claude Code on its default', async () => {
    withServer({ ...OPTIONS, last: null });
    const onStart = vi.fn();
    render(<StartJobButton disabled={false} blockReason={null} onStart={onStart} />);
    await waitFor(() => expect(screen.getByTestId('task-start-job-coder').textContent).toBe('Claude Code'));
    fireEvent.click(screen.getByTestId('task-start-job'));
    expect(onStart).toHaveBeenCalledWith({ kind: 'claude', model: null });
  });

  it('the menu starts on another coder and model straight away', async () => {
    withServer(OPTIONS);
    const onStart = vi.fn();
    render(<StartJobButton disabled={false} blockReason={null} onStart={onStart} />);
    fireEvent.click(await screen.findByTestId('task-start-job-coder'));
    fireEvent.click(screen.getByTestId('task-start-job-with-claude:default'));
    expect(onStart).toHaveBeenCalledWith({ kind: 'claude', model: null });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('without a picker it is a plain Start job on the default coder', async () => {
    withServer(null);
    const onStart = vi.fn();
    render(<StartJobButton disabled={false} blockReason={null} onStart={onStart} />);
    fireEvent.click(screen.getByTestId('task-start-job'));
    expect(onStart).toHaveBeenCalledWith(undefined);
    expect(screen.queryByTestId('task-start-job-coder')).toBeNull();
  });

  it('a blocked task starts nothing', async () => {
    withServer(OPTIONS);
    const onStart = vi.fn();
    render(<StartJobButton disabled blockReason="Can't start a job on a task that's deployed" onStart={onStart} />);
    await screen.findByTestId('task-start-job-coder');
    fireEvent.click(screen.getByTestId('task-start-job'));
    expect(onStart).not.toHaveBeenCalled();
  });
});
