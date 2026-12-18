// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CreateTodoPanel } from './CreateTodoPanel';

const noop = async () => true;

/** Locate the "Run on an isolated branch" checkbox by its label text. */
function isolatedBranchCheckbox(): HTMLInputElement {
  const label = screen.getByText('Run on an isolated branch').closest('label')!;
  return label.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

describe('CreateTodoPanel — isolated-branch GitHub gate', () => {
  it('hides the toggle entirely when there is no working folder', () => {
    render(<CreateTodoPanel onClose={noop as any} onCreate={noop} worktreeAvailable={false} />);
    expect(screen.queryByText('Run on an isolated branch')).toBeNull();
  });

  it('enables the toggle (checked) when the repo is connected to GitHub', () => {
    render(
      <CreateTodoPanel
        onClose={noop as any}
        onCreate={noop}
        worktreeAvailable
        githubConnected={true}
      />,
    );
    const cb = isolatedBranchCheckbox();
    expect(cb.disabled).toBe(false);
    expect(cb.checked).toBe(true);
  });

  it('leaves the toggle enabled while the connection state is unknown (loading)', () => {
    render(
      <CreateTodoPanel
        onClose={noop as any}
        onCreate={noop}
        worktreeAvailable
        githubConnected={undefined}
      />,
    );
    expect(isolatedBranchCheckbox().disabled).toBe(false);
  });

  it('disables + unchecks the toggle and offers a connect link when NOT connected', () => {
    const onConnectGithub = vi.fn();
    render(
      <CreateTodoPanel
        onClose={noop as any}
        onCreate={noop}
        worktreeAvailable
        githubConnected={false}
        onConnectGithub={onConnectGithub}
      />,
    );
    const cb = isolatedBranchCheckbox();
    expect(cb.disabled).toBe(true);
    expect(cb.checked).toBe(false);

    const connect = screen.getByRole('button', { name: /connect github/i });
    fireEvent.click(connect);
    expect(onConnectGithub).toHaveBeenCalledTimes(1);
  });

  it('submits useWorktree=false when the repo is not connected, even though the project is git-backed', async () => {
    const onCreate = vi.fn(async () => true);
    render(
      <CreateTodoPanel
        onClose={noop as any}
        onCreate={onCreate}
        worktreeAvailable
        githubConnected={false}
      />,
    );
    // The submit button is disabled until there's content.
    const textarea = document.querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: 'Add a dark-mode toggle' } });

    const createBtn = Array.from(document.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('Create task'))!;
    fireEvent.click(createBtn);
    await Promise.resolve();
    await Promise.resolve();

    expect(onCreate).toHaveBeenCalledTimes(1);
    // The last argument is the useWorktree flag — forced false when unconnected.
    const call = onCreate.mock.calls[0];
    expect(call[call.length - 1]).toBe(false);
  });
});
