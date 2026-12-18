// @vitest-environment jsdom
/**
 * The server-wide `defaultTaskUseWorktree` setting decides whether the sidebar
 * QuickTaskModal's isolated-branch toggle starts checked, and must not latch on
 * if the settings hydrate (as disabled) after the modal has already mounted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useProjectStore, useServerSettingsStore } from '@runhq/ui';
import type { Channel } from '@runhq/server-protocol';

const PROJECT_ID = 'proj-worktree';

const todoChannel = { id: 'chan-todo', name: 'todo', type: 'todo', projectId: PROJECT_ID, sortOrder: 0 } as unknown as Channel;

vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return { ...actual, useAgentEntityList: () => [], useChannelsByProject: () => [todoChannel] };
});

// GitHub-connected so the toggle is enabled (not force-disabled).
vi.mock('../../hooks/useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => ({ linked: true, loading: false }),
}));

import { QuickTaskModal } from './QuickTaskModal';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useServerSettingsStore.getState().clear();
  // A git-backed project (has a working folder) so the toggle is shown.
  useProjectStore.setState({ projects: new Map([[PROJECT_ID, { id: PROJECT_ID, startingFolder: '/repo' }]]) as never });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  useServerSettingsStore.getState().clear();
});

function render() {
  act(() => {
    root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={vi.fn()} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />);
  });
}

function setDefault(value: boolean | undefined) {
  act(() => {
    useServerSettingsStore.getState().hydrate(value === undefined ? null : ({ defaultTaskUseWorktree: value } as never));
  });
}

/** The isolated-branch checkbox only exists once "Track this job" is on. */
function enableTodoMode() {
  const createAsTodo = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked')!.set!;
  act(() => {
    setter.call(createAsTodo, true);
    createAsTodo.dispatchEvent(new Event('click', { bubbles: true }));
  });
}

function worktreeCheckbox(): HTMLInputElement {
  const label = Array.from(container.querySelectorAll('label'))
    .find((l) => l.textContent?.includes('Run on an isolated branch'))!;
  return label.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

describe('QuickTaskModal — defaultTaskUseWorktree', () => {
  it('starts checked when the default is enabled', () => {
    setDefault(true);
    render();
    enableTodoMode();
    expect(worktreeCheckbox().checked).toBe(true);
  });

  it('starts unchecked when the default is disabled', () => {
    setDefault(false);
    render();
    enableTodoMode();
    expect(worktreeCheckbox().checked).toBe(false);
  });

  it('unchecks when the settings hydrate disabled after mount (no latch)', () => {
    setDefault(undefined);       // unhydrated → hook reads true
    render();
    enableTodoMode();
    expect(worktreeCheckbox().checked).toBe(true);

    setDefault(false);
    expect(worktreeCheckbox().checked).toBe(false);
  });
});
