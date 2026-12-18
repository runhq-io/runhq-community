// @vitest-environment jsdom
/**
 * The workspace REST helpers outside serverApi sign every request through the
 * connection (workspaceConnection): Community's cookie session carries its CSRF
 * header and no token, and is a session all the same — they used to refuse to
 * send anything without a bearer token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callWorkspaceMe } from './userPreferences';
import { getTabLayout, putTabLayout } from './projectTabLayout';
import { analyzePreviewSetup } from './projectSetupApi';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  (window as any).server = {
    connection: {
      serverUrl: 'http://hq.local',
      getToken: () => '',
      hasSession: () => true,
      buildUrl: (path: string) => `http://hq.local${path}`,
      getHeaders: (contentType?: string) => ({ 'X-RunHQ-CSRF': 'csrf-1', ...(contentType ? { 'Content-Type': contentType } : {}) }),
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as any).server;
});

const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });

describe('workspace callers on a cookie session', () => {
  it('user preferences: reads and writes with the CSRF header', async () => {
    fetchMock.mockResolvedValueOnce(ok({ key: 'k', value: 'v' }));
    await expect(callWorkspaceMe('PUT', '/api/me/ui-preferences/k', { value: 'v' })).resolves.toEqual({ key: 'k', value: 'v' });
    expect(fetchMock).toHaveBeenCalledWith('http://hq.local/api/me/ui-preferences/k', {
      method: 'PUT',
      headers: { 'X-RunHQ-CSRF': 'csrf-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'v' }),
    });
  });

  it('tab layout: GET and PUT reach the server', async () => {
    fetchMock.mockResolvedValueOnce(ok({ openTabs: [] })).mockResolvedValueOnce(ok({ openTabs: [] }));
    await getTabLayout('p1');
    await putTabLayout('p1', { openTabs: [] } as never);
    expect(fetchMock.mock.calls[0]).toEqual(['http://hq.local/api/projects/p1/tab-layout', { method: 'GET', headers: { 'X-RunHQ-CSRF': 'csrf-1' } }]);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'PUT', headers: { 'X-RunHQ-CSRF': 'csrf-1', 'Content-Type': 'application/json' } });
  });

  it('project setup: posts with the CSRF header', async () => {
    fetchMock.mockResolvedValueOnce(ok({ command: 'pnpm dev' }));
    await expect(analyzePreviewSetup('p1')).resolves.toEqual({ command: 'pnpm dev' });
    expect(fetchMock).toHaveBeenCalledWith('http://hq.local/api/projects/p1/setup/analyze-preview', {
      method: 'POST',
      headers: { 'X-RunHQ-CSRF': 'csrf-1' },
    });
  });

  it('sends nothing before there is a session', async () => {
    (window as any).server.connection.hasSession = () => false;
    await expect(callWorkspaceMe('GET', '/api/me/ui-preferences')).resolves.toBeNull();
    await expect(analyzePreviewSetup('p1')).rejects.toThrow('Not connected to a workspace server');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
