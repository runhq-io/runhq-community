import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Conn } from '@/api/githubApi';
import {
  fetchProjectPulls,
  fetchProjectAudits,
  mergeProjectPull,
  fetchProjectJobs,
  fetchJobTranscript,
  fetchTank,
  triggerDeploy,
  rejectTodo,
} from './workspaceShip';
import { GithubApiError } from '@/api/githubApi';

const fetchMock = vi.fn();

/** A stub Conn whose buildUrl tags the workspace host so assertions see it. */
const conn: Conn = {
  buildUrl: (path: string) => `https://ws.test${path}`,
  getHeaders: (contentType?: string) => ({
    Authorization: 'Bearer sess',
    ...(contentType ? { 'Content-Type': contentType } : {}),
  }),
};

function ok(data: unknown) {
  return { ok: true, json: async () => ({ success: true, data }) };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('workspaceShip', () => {
  it('fetchProjectPulls hits the open-PR list and unwraps data', async () => {
    fetchMock.mockResolvedValue(ok([{ number: 5 }]));
    const out = await fetchProjectPulls(conn, 'p1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ws.test/api/projects/p1/github/pulls?state=open',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(out).toEqual([{ number: 5 }]);
  });

  it('fetchProjectAudits hits the audits list', async () => {
    fetchMock.mockResolvedValue(ok([{ prNumber: 5 }]));
    const out = await fetchProjectAudits(conn, 'p1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ws.test/api/projects/p1/github/audits',
      expect.anything(),
    );
    expect(out).toEqual([{ prNumber: 5 }]);
  });

  it('mergeProjectPull POSTs method + refs', async () => {
    fetchMock.mockResolvedValue(ok({ merged: true, message: 'ok' }));
    const out = await mergeProjectPull(conn, 'p1', 7, 'squash', { baseRef: 'main', headRef: 'feat' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ws.test/api/projects/p1/github/pulls/7/merge',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ method: 'squash', baseRef: 'main', headRef: 'feat' }),
      }),
    );
    expect(out?.merged).toBe(true);
  });

  it('fetchProjectJobs queries by tankId', async () => {
    fetchMock.mockResolvedValue(ok([{ id: 'j1', todoId: 't1' }]));
    const out = await fetchProjectJobs(conn, 'p1');
    expect(fetchMock).toHaveBeenCalledWith('https://ws.test/api/jobs?tankId=p1', expect.anything());
    expect(out).toEqual([{ id: 'j1', todoId: 't1' }]);
  });

  it('fetchJobTranscript reads the backing channel conversation', async () => {
    fetchMock.mockResolvedValue(ok([{ id: 'm1', role: 'assistant', content: 'hi' }]));
    const out = await fetchJobTranscript(conn, 'agent_ch1');
    expect(fetchMock).toHaveBeenCalledWith('https://ws.test/api/channels/agent_ch1/agent/messages', expect.anything());
    expect(out).toEqual([{ id: 'm1', role: 'assistant', content: 'hi' }]);
  });

  it('fetchTank reads the project record', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'p1', deployConfig: { environments: [] } }));
    const out = await fetchTank(conn, 'p1');
    expect(fetchMock).toHaveBeenCalledWith('https://ws.test/api/tanks/p1', expect.anything());
    expect(out?.id).toBe('p1');
  });

  it('triggerDeploy POSTs the environment', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'drun_1' }));
    await triggerDeploy(conn, 'p1', 'env1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ws.test/api/projects/p1/deploy',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ environmentId: 'env1', skipTests: false }) }),
    );
  });

  it('triggerDeploy carries skipTests for a force deploy', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'drun_2' }));
    await triggerDeploy(conn, 'p1', 'env1', { skipTests: true });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ws.test/api/projects/p1/deploy',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ environmentId: 'env1', skipTests: true }) }),
    );
  });

  it('rejectTodo PATCHes the ticket to cancelled with the rejected flag', async () => {
    fetchMock.mockResolvedValue(ok({ id: 't1', status: 'cancelled' }));
    await rejectTodo(conn, 't1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ws.test/api/todos/t1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'cancelled', rejected: true }) }),
    );
  });

  it('propagates workspace errors with status (e.g. 403 no permission)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: "Missing permission: manage_project" }) });
    await expect(triggerDeploy(conn, 'p1', 'env1')).rejects.toMatchObject({
      status: 403,
      message: 'Missing permission: manage_project',
    });
    await expect(triggerDeploy(conn, 'p1', 'env1')).rejects.toBeInstanceOf(GithubApiError);
  });
});
