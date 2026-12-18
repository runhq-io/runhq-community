// @vitest-environment jsdom
/**
 * Starting a task's job with the member's own browser: "Use my browser", offered only to a
 * member with a browser connected here (of either kind) — nothing "private" about it any more: the team reads the job,
 * only the member instructs it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import type { Todo } from '@runhq/server-protocol';
import { useConnectionStore, useJobStore } from '@runhq/ui';
import { TodoDetailPanel } from './TodoDetailPanel';

vi.mock('../hooks/useProjectGithub', () => ({ useProjectGithub: () => ({ repo: null, loading: false }) }));
vi.mock('../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: false, loading: false }) }));
vi.mock('../hooks/useLiveBranchPr', () => ({ useLiveBranchPr: () => ({ pr: null, loading: false }) }));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loading: false }) }));
const browser = vi.hoisted(() => ({ connected: true }));
vi.mock('../hooks/useRemoteBrowsers', () => ({ useHasOwnBrowser: () => browser.connected }));

const todo = { id: 't1', title: 'Export last month’s invoices', channelId: 'c1', status: 'todo', assignedAgentId: null, jobId: null, isArchived: false, upvotes: 0 } as unknown as Todo;

function setup(onAssign = vi.fn()) {
  useConnectionStore.setState({ serverId: 'srv1' } as never);
  useJobStore.setState({ jobs: new Map() } as never);
  render(
    <MemoryRouter>
      <TodoDetailPanel todo={todo} agents={[]} isAdmin memberNameMap={new Map()} onClose={vi.fn()} onAssign={onAssign} />
    </MemoryRouter>,
  );
  return onAssign;
}

beforeEach(() => {
  browser.connected = true;
  (globalThis as any).window.server = {
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
    todos: { get: vi.fn().mockResolvedValue(null), getActivity: vi.fn().mockResolvedValue([]), listComments: vi.fn().mockResolvedValue([]) },
    toProxyUrl: (url: string) => url,
  };
});
afterEach(() => {
  cleanup();
  delete (globalThis as any).window.server;
});

describe('task — Use my browser', () => {
  it('says “Use my browser” and starts the job with the member’s browser', () => {
    const onAssign = setup();
    const button = screen.getByTestId('task-start-with-browser');
    expect(button.textContent).toBe('Use my browser');
    expect(button.getAttribute('title')).toContain('only you can instruct it');
    expect(document.body.textContent).not.toMatch(/\(private\)|Only you see/);
    fireEvent.click(button);
    expect(onAssign).toHaveBeenCalledWith('t1', { remoteBrowser: true });
  });

  it('is not offered without a browser connected', () => {
    browser.connected = false;
    setup();
    expect(screen.queryByTestId('task-start-with-browser')).toBeNull();
  });
});
