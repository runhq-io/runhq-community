// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { DeployEnvironment, DeployEnvironmentChange } from '@runhq/server-protocol';

// An environment's History in Settings › Deploy: what the server's change log
// says, newest first, who made each change (a person, the assistant, or a job
// for its starter) and each field before and after; read again when the
// stored environment changes.

const { readChanges } = vi.hoisted(() => ({ readChanges: vi.fn() }));
vi.mock('@runhq/ui', async (orig) => ({
  ...(await orig<typeof import('@runhq/ui')>()),
  serverBridge: () => ({ deploy: { environmentChanges: readChanges } }),
}));

import { useJobStore } from '@runhq/ui';
import { DeployEnvironmentHistory } from './DeployEnvironmentHistory';

const env: DeployEnvironment = { id: 'env-1', name: 'staging', branch: '', command: 'deploy', testCommand: 'bash scripts/deploy-test.sh', onDeploySuccess: 'promote' };
const change = (over: Partial<DeployEnvironmentChange>): DeployEnvironmentChange => ({
  id: 'c1', projectId: 'p1', environmentId: 'env-1', environmentName: 'staging', kind: 'changed', changes: [],
  source: 'person', userId: 'u1', userName: 'Ada', jobId: null, at: Date.now() - 2 * 3_600_000, ...over,
});

let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const render = async (stored: DeployEnvironment | null) => {
  await act(async () => { root.render(<DeployEnvironmentHistory projectId="p1" environmentId="env-1" stored={stored} />); });
  await flush();
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  readChanges.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DeployEnvironmentHistory', () => {
  it('lists each change with who made it and each field before and after', async () => {
    useJobStore.setState({ jobs: new Map([['job-7', { id: 'job-7', name: 'Fix failed tests' } as never]]) });
    readChanges.mockResolvedValue([
      change({
        id: 'c2', source: 'job', jobId: 'job-7',
        changes: [{ field: 'testCommand', before: 'pnpm install --frozen-lockfile; pnpm test', after: 'bash scripts/deploy-test.sh' }],
      }),
      change({ id: 'c1', source: 'assistant', changes: [{ field: 'onDeploySuccess', before: 'none', after: 'promote' }, { field: 'branch', before: 'develop', after: null }] }),
    ]);
    await render(env);
    expect(readChanges).toHaveBeenCalledWith('p1', 'env-1');
    const rows = [...container.querySelectorAll('[data-testid="deploy-env-change"]')].map((r) => r.textContent);
    expect(rows[0]).toContain('Changed·Job “Fix failed tests” for Ada·2h ago');
    expect(rows[0]).toContain('Test commandpnpm install --frozen-lockfile; pnpm testbash scripts/deploy-test.sh');
    expect(rows[1]).toContain('Assistant for Ada');
    expect(rows[1]).toContain('After a deployDo nothingPromote tasks');
    expect(rows[1]).toContain('Branchdevelopbase branch');
  });

  it('reads again when the stored environment changes, and says when there is nothing or it could not load', async () => {
    readChanges.mockResolvedValue([]);
    await render(env);
    expect(container.textContent).toBe('No changes recorded yet.');
    await render(env);
    expect(readChanges).toHaveBeenCalledTimes(1);
    readChanges.mockResolvedValue(null);
    await render({ ...env, testCommand: 'pnpm test' });
    expect(readChanges).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('Couldn’t load this environment’s history.');
  });
});
