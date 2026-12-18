// @vitest-environment jsdom
/**
 * The "Deploy until it works" arm the Deploy surface hands the New job dialog.
 * Over the real hook and stores: only the server bridge is a stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { DeployRecord, Project } from '@runhq/server-protocol';
import { useChannelStore, useDeployTicketFiling, useProjectStore, type DeployTicketFiling, type NewJobSeed } from '@runhq/ui';

const ENV = { id: 'env', name: 'prod', branch: 'master', command: 'deploy.sh' };
const PROJECT = { id: 'p1', github: {}, baseBranch: 'master', deployConfig: { environments: [ENV] } } as unknown as Project;
const RUN = { id: 'r1', environmentId: 'env', environmentName: 'prod', branch: 'master', command: 'deploy.sh', outcome: 'failure', startedAt: 1 } as DeployRecord;

describe('useDeployTicketFiling — arming Deploy until it works', () => {
  let root: Root;
  let seed: NewJobSeed | null;

  function openSeed() {
    let filing: DeployTicketFiling | null = null;
    const Probe = () => {
      filing = useDeployTicketFiling({ projectId: 'p1', record: RUN, onOpenTicket: vi.fn(), onStartJob: (s) => { seed = s; } });
      return null;
    };
    act(() => root.render(<Probe />));
    act(() => filing!.startDeployFixJob(RUN));
    return seed!.deployLoop!;
  }

  beforeEach(() => {
    seed = null;
    useProjectStore.setState({ projects: new Map([['p1', PROJECT]]) });
    useChannelStore.setState({ channels: new Map([['chan_todo', { id: 'chan_todo', name: 'todo', type: 'todo', projectId: 'p1' } as never]]) });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    delete (window as { server?: unknown }).server;
  });

  it('throws when the server cannot be reached, so no job starts believing it is on', async () => {
    delete (window as { server?: unknown }).server;
    await expect(openSeed().arm('todo-1')).rejects.toThrow('Not connected to server');
  });

  it('arms it on the server and shows the result at once', async () => {
    const armed = { ...PROJECT, deployFixLoops: [{ environmentId: 'env', todoId: 'todo-1' }] } as unknown as Project;
    const armFixLoop = vi.fn(async () => armed);
    (window as { server?: unknown }).server = { deploy: { armFixLoop } };
    await openSeed().arm('todo-1');
    expect(armFixLoop).toHaveBeenCalledWith('p1', 'env', 'todo-1');
    expect(useProjectStore.getState().projects.get('p1')?.deployFixLoops).toHaveLength(1);
  });
});
