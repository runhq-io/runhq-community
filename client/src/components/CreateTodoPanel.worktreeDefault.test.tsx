// @vitest-environment jsdom
/**
 * The server-wide `defaultTaskUseWorktree` setting, as seen by the create-task
 * panel: it decides whether "Run on an isolated branch" starts checked.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { useServerSettingsStore } from '@runhq/ui';
import { CreateTodoPanel } from './CreateTodoPanel';

const noop = async () => true;

afterEach(() => {
  useServerSettingsStore.getState().clear();
});

function setDefaultTaskUseWorktree(value: boolean | undefined): void {
  act(() => {
    useServerSettingsStore.getState().hydrate(
      value === undefined ? null : ({ defaultTaskUseWorktree: value } as never),
    );
  });
}

function isolatedBranchCheckbox(): HTMLInputElement {
  const label = screen.getByText('Run on an isolated branch').closest('label')!;
  return label.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

function renderPanel(onCreate = vi.fn(noop)) {
  render(
    <CreateTodoPanel
      onClose={noop as any}
      onCreate={onCreate}
      worktreeAvailable
      githubConnected={true}
    />,
  );
  return onCreate;
}

describe('CreateTodoPanel — defaultTaskUseWorktree', () => {
  it('starts checked when the setting is enabled', () => {
    setDefaultTaskUseWorktree(true);
    renderPanel();
    expect(isolatedBranchCheckbox().checked).toBe(true);
  });

  it('starts checked for a server that never configured the setting', () => {
    setDefaultTaskUseWorktree(undefined);
    renderPanel();
    expect(isolatedBranchCheckbox().checked).toBe(true);
  });

  it('starts unchecked when the setting is disabled', () => {
    setDefaultTaskUseWorktree(false);
    renderPanel();

    const cb = isolatedBranchCheckbox();
    expect(cb.checked).toBe(false);
    // Off by default, but still the human's to turn on.
    expect(cb.disabled).toBe(false);
  });

  it('still shows the checkbox when disabled — it is a default, not a removal', () => {
    setDefaultTaskUseWorktree(false);
    renderPanel();
    expect(screen.queryByText('Run on an isolated branch')).not.toBeNull();
  });

  it('lets the user opt in manually when the setting is disabled', () => {
    setDefaultTaskUseWorktree(false);
    renderPanel();

    fireEvent.click(isolatedBranchCheckbox());
    expect(isolatedBranchCheckbox().checked).toBe(true);
  });

  it('unchecks when settings hydrate disabled AFTER mount (no latch)', () => {
    // Panel mounts before settings arrive → hook reads `true` → box starts on.
    setDefaultTaskUseWorktree(undefined);
    renderPanel();
    expect(isolatedBranchCheckbox().checked).toBe(true);

    // Real value lands as disabled: the box must follow it down, not latch on.
    setDefaultTaskUseWorktree(false);
    expect(isolatedBranchCheckbox().checked).toBe(false);
  });

  it('does not clobber a manual choice when settings hydrate later', () => {
    setDefaultTaskUseWorktree(undefined);
    renderPanel();

    // User unchecks before settings hydrate.
    fireEvent.click(isolatedBranchCheckbox());
    expect(isolatedBranchCheckbox().checked).toBe(false);

    // Settings arrive enabled — the user's choice must survive.
    setDefaultTaskUseWorktree(true);
    expect(isolatedBranchCheckbox().checked).toBe(false);
  });
});
