// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { AgentApproval } from '@runhq/server-protocol';
import { useAgentApprovals, pendingApprovals } from '@runhq/ui';
import { AgentApprovalCard, AgentApprovalList, timeLeft } from './AgentApprovalCard';
import { AgentApprovalsInbox } from './AgentApprovalsInbox';

const NOW = 1_800_000_000_000;

function approval(over: Partial<AgentApproval> = {}): AgentApproval {
  return {
    id: 'a1',
    kind: 'egress-host',
    projectId: 'p1',
    jobId: 'j1',
    subject: 'registry.npmjs.org:443',
    summary: 'npm install wants to reach registry.npmjs.org',
    offerAlways: true,
    createdAt: NOW - 1_000,
    expiresAt: NOW + 65_000,
    ...over,
  };
}

/** A fake bridge: `list` answers what `queue` holds; `fire()` is the WS push. */
function installBridge(initial: AgentApproval[]) {
  let queue = initial;
  const changed = new Set<() => void>();
  const connected = new Set<() => void>();
  const api = {
    list: vi.fn(async (_filter?: { projectId?: string; jobId?: string }) => queue),
    answer: vi.fn(async (_id: string, _decision: string): Promise<void> => {}),
    onChanged: (cb: () => void) => { changed.add(cb); return () => changed.delete(cb); },
  };
  (window as unknown as { server: unknown }).server = {
    agentApprovals: api,
    connection: { onConnected: (cb: () => void) => { connected.add(cb); return () => connected.delete(cb); } },
  };
  return {
    api,
    set(next: AgentApproval[]) { queue = next; },
    fire() { changed.forEach((cb) => cb()); },
    reconnect() { connected.forEach((cb) => cb()); },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as unknown as { server?: unknown }).server;
});

describe('useAgentApprovals', () => {
  it('lists with the filter, and re-reads on the push and on reconnect', async () => {
    const bridge = installBridge([approval()]);
    const { result } = renderHook(() => useAgentApprovals({ jobId: 'j1' }));
    await waitFor(() => expect(result.current.approvals.map((a) => a.id)).toEqual(['a1']));
    expect(bridge.api.list).toHaveBeenCalledWith({ jobId: 'j1' });

    bridge.set([approval(), approval({ id: 'a2', createdAt: NOW })]);
    act(() => bridge.fire());
    await waitFor(() => expect(result.current.approvals.map((a) => a.id)).toEqual(['a1', 'a2']));

    bridge.set([]);
    act(() => bridge.reconnect());
    await waitFor(() => expect(result.current.approvals).toEqual([]));
  });

  it('answers with the decision and drops the answered one', async () => {
    const bridge = installBridge([approval()]);
    const { result } = renderHook(() => useAgentApprovals());
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    let ok = false;
    await act(async () => { ok = await result.current.decide('a1', 'allowAlways'); });
    expect(ok).toBe(true);
    expect(bridge.api.answer).toHaveBeenCalledWith('a1', 'allowAlways');
    expect(result.current.approvals).toEqual([]);
    expect(result.current.busy.size).toBe(0);
  });

  it('re-reads when the answer finds it no longer waiting (404), with no error shown', async () => {
    const bridge = installBridge([approval()]);
    bridge.api.answer.mockRejectedValueOnce(Object.assign(new Error('That approval is no longer waiting'), { status: 404 }));
    const { result } = renderHook(() => useAgentApprovals());
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    bridge.set([]);
    await act(async () => { await result.current.decide('a1', 'allow'); });
    await waitFor(() => expect(result.current.approvals).toEqual([]));
    expect(result.current.actionError).toBeNull();
    expect(bridge.api.list).toHaveBeenCalledTimes(2);
  });

  it('keeps it and says why when the answer is refused otherwise', async () => {
    const bridge = installBridge([approval()]);
    bridge.api.answer.mockRejectedValueOnce(Object.assign(new Error('Server error'), { status: 500 }));
    const { result } = renderHook(() => useAgentApprovals());
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    await act(async () => { await result.current.decide('a1', 'deny'); });
    expect(result.current.actionError).toBe('Server error');
    expect(result.current.approvals).toHaveLength(1);
  });

  it('drops one past its expiry on the clock', async () => {
    installBridge([approval({ expiresAt: NOW + 2_000 })]);
    const { result } = renderHook(() => useAgentApprovals());
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(result.current.approvals).toEqual([]);
  });
});

describe('pendingApprovals / timeLeft', () => {
  it('keeps the unexpired, oldest first', () => {
    const list = [approval({ id: 'b', createdAt: 5 }), approval({ id: 'a', createdAt: 1 }), approval({ id: 'x', expiresAt: NOW })];
    expect(pendingApprovals(list, NOW).map((a) => a.id)).toEqual(['a', 'b']);
  });

  it('reads the time left', () => {
    expect(timeLeft(NOW + 42_000, NOW)).toBe('42s left');
    expect(timeLeft(NOW + 65_000, NOW)).toBe('1m 05s left');
    expect(timeLeft(NOW, NOW)).toBeNull();
  });
});

describe('AgentApprovalCard', () => {
  it('names the kind, shows the subject and answers with each button', () => {
    const onDecide = vi.fn();
    render(<AgentApprovalCard approval={approval()} now={NOW} busy={false} onDecide={onDecide} />);
    expect(screen.getByText('Allow network access?')).toBeTruthy();
    expect(screen.getByText('registry.npmjs.org:443')).toBeTruthy();
    expect(screen.getByText('1m 05s left')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(onDecide.mock.calls.map((c) => c[0])).toEqual(['deny', 'allow', 'allowAlways']);
  });

  it('offers no Always allow unless the gate offers it', () => {
    render(<AgentApprovalCard approval={approval({ kind: 'deploy', offerAlways: false })} now={NOW} busy={false} onDecide={() => {}} />);
    expect(screen.getByText('Allow deploy?')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });

  it('disables the buttons while its answer is on its way', () => {
    render(<AgentApprovalCard approval={approval()} now={NOW} busy onDecide={() => {}} />);
    expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('AgentApprovalList / AgentApprovalsInbox', () => {
  it('renders nothing when nothing waits', () => {
    const { container } = render(
      <AgentApprovalList state={{ approvals: [], now: NOW, busy: new Set(), actionError: null, decide: async () => true }} />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('the inbox shows nothing while empty, and a count that opens the cards when something waits', async () => {
    const bridge = installBridge([]);
    const { container } = render(<AgentApprovalsInbox />);
    await waitFor(() => expect(bridge.api.list).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');

    bridge.set([approval()]);
    act(() => bridge.fire());
    const button = await screen.findByRole('button', { name: '1 waiting for approval' });
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(bridge.api.answer).toHaveBeenCalledWith('a1', 'allow'));
  });
});
