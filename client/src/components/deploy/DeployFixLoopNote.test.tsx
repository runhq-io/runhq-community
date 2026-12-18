// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DeployFixLoop, Project } from '@runhq/server-protocol';

const pauseFixLoop = vi.fn();
const removeFixLoop = vi.fn();
const applyProject = vi.fn();
vi.mock('@runhq/ui', async (orig) => ({
  ...(await orig<typeof import('@runhq/ui')>()),
  serverBridge: () => ({ deploy: { pauseFixLoop, removeFixLoop } }),
  useProjectStore: { getState: () => ({ applyProject }) },
}));

const { DeployFixLoopNote } = await import('./DeployFixLoopNote');

function loop(over: Partial<DeployFixLoop> = {}): DeployFixLoop {
  return {
    environmentId: 'patch', todoId: 't', armedBy: { userId: 'u', userName: 'U' }, startedAt: 1, failures: 2,
    lastRecordId: null, lastFailureAt: null, landedAt: null, branch: null, ...over,
  };
}

function project(loops: DeployFixLoop[]): Project {
  return {
    id: 'p', deployFixLoops: loops,
    deployConfig: { environments: [{ id: 'patch', name: 'release patch' }, { id: 'minor', name: 'release minor' }] },
  } as unknown as Project;
}

describe('DeployFixLoopNote', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(cleanup);

  it('pauses a running loop', async () => {
    const paused = project([loop({ pausedAt: 5, pausedBy: 'Ana' })]);
    pauseFixLoop.mockResolvedValue(paused);
    render(<DeployFixLoopNote project={project([loop()])} canStop />);
    expect(screen.getByText('Stop')).toBeTruthy();
    fireEvent.click(screen.getByText('Pause'));
    await waitFor(() => expect(applyProject).toHaveBeenCalledWith(paused));
    expect(pauseFixLoop).toHaveBeenCalledWith('p', 'patch', true);
  });

  it('resumes a paused loop and says it is paused', async () => {
    pauseFixLoop.mockResolvedValue(project([loop()]));
    render(<DeployFixLoopNote project={project([loop({ pausedAt: 5, pausedBy: 'Ana' })])} canStop />);
    expect(screen.getByText(/paused for release patch by Ana/)).toBeTruthy();
    expect(screen.queryByText('Pause')).toBeNull();
    fireEvent.click(screen.getByText('Resume'));
    await waitFor(() => expect(pauseFixLoop).toHaveBeenCalledWith('p', 'patch', false));
  });

  it('offers only Dismiss once stopped, and nothing without the permission', () => {
    const { rerender } = render(<DeployFixLoopNote project={project([loop({ stoppedAt: 9, stopReason: 'x' })])} canStop />);
    expect(screen.getByText('Dismiss')).toBeTruthy();
    expect(screen.queryByText('Pause')).toBeNull();
    expect(screen.queryByText('Resume')).toBeNull();
    rerender(<DeployFixLoopNote project={project([loop()])} canStop={false} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it("on a job's page, shows only that job's loop", () => {
    render(<DeployFixLoopNote project={project([loop(), loop({ environmentId: 'minor', todoId: 'other' })])} canStop todoId="other" />);
    expect(screen.getByText(/release minor/)).toBeTruthy();
    expect(screen.queryByText(/release patch/)).toBeNull();
  });
});
