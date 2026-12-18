// @vitest-environment jsdom
/**
 * The chat-automations transport contract.
 *
 * This module is the only place the automations panel touches the network, so
 * what is pinned here is what the UI depends on being true: the four routes
 * exactly as the workspace server serves them, ids ENCODED rather than
 * concatenated, the `{ success, data }` envelope unwrapped, a failure carrying
 * its status and message (never a silent null), and `null` reserved for "not
 * connected to a workspace server".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GithubApiError } from './githubApi';
import {
  listChatAutomations,
  createChatAutomation,
  updateChatAutomation,
  deleteChatAutomation,
} from './chatAutomationsApi';

/** Minimal stand-in for the machine-pinned workspace connection. */
function connect() {
  (window as any).server = {
    connection: {
      serverUrl: 'https://ws.example',
      getToken: () => 'tok',
      buildUrl: (p: string) => `https://ws.example${p}`,
      getHeaders: (contentType?: string) => ({
        Authorization: 'Bearer tok',
        ...(contentType ? { 'Content-Type': contentType } : {}),
      }),
    },
  };
}

const json = (status: number, body: unknown) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  connect();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as any).server;
});

const call = (n = 0) => fetchMock.mock.calls[n] as [string, RequestInit];

describe('listChatAutomations', () => {
  it('GETs the channel route and unwraps the envelope', async () => {
    fetchMock.mockReturnValueOnce(json(200, { success: true, data: [{ id: 'au_1', kind: 'schedule' }] }));
    const rows = await listChatAutomations('c1');
    const [url, init] = call();
    expect(url).toBe('https://ws.example/api/chat/channels/c1/automations');
    expect(init.method).toBe('GET');
    // No body, so no JSON content type is claimed.
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    expect(rows).toEqual([{ id: 'au_1', kind: 'schedule' }]);
  });

  it('encodes a channel id rather than pasting it into the path', async () => {
    fetchMock.mockReturnValueOnce(json(200, { success: true, data: [] }));
    await listChatAutomations('c/1 2');
    expect(call()[0]).toBe('https://ws.example/api/chat/channels/c%2F1%202/automations');
  });

  it('answers null when there is no workspace connection at all', async () => {
    delete (window as any).server;
    expect(await listChatAutomations('c1')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws with the server\'s message and status on a failure', async () => {
    fetchMock.mockReturnValue(json(403, { error: 'not a member of this channel' }));
    await expect(listChatAutomations('c1')).rejects.toMatchObject({
      name: 'GithubApiError',
      status: 403,
      message: 'not a member of this channel',
    });
    await expect(listChatAutomations('c1')).rejects.toBeInstanceOf(GithubApiError);
  });
});

describe('createChatAutomation', () => {
  it('POSTs the body as given, with a JSON content type', async () => {
    fetchMock.mockReturnValueOnce(json(200, { success: true, data: { id: 'au_2' } }));
    const made = await createChatAutomation('c1', {
      kind: 'schedule',
      instruction: 'post the digest',
      schedule: { cron: '0 9 * * *', timezone: 'Europe/Berlin' },
    });
    const [url, init] = call();
    expect(url).toBe('https://ws.example/api/chat/channels/c1/automations');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({
      kind: 'schedule',
      instruction: 'post the digest',
      schedule: { cron: '0 9 * * *', timezone: 'Europe/Berlin' },
    });
    expect(made).toEqual({ id: 'au_2' });
  });
});

describe('updateChatAutomation', () => {
  it('PATCHes the automation route', async () => {
    fetchMock.mockReturnValueOnce(json(200, { success: true, data: { id: 'au_1', enabled: false } }));
    const row = await updateChatAutomation('au_1', { enabled: false });
    const [url, init] = call();
    expect(url).toBe('https://ws.example/api/chat/automations/au_1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ enabled: false });
    expect(row).toEqual({ id: 'au_1', enabled: false });
  });
});

describe('deleteChatAutomation', () => {
  it('DELETEs the automation route', async () => {
    // The route answers `{ success: true }` with no payload, so a resolved
    // call IS the deletion — there is nothing to read back.
    fetchMock.mockReturnValueOnce(json(200, { success: true }));
    expect(await deleteChatAutomation('au 1')).toBeNull();
    const [url, init] = call();
    expect(url).toBe('https://ws.example/api/chat/automations/au%201');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
  });

  it('throws rather than resolving when the server refuses', async () => {
    fetchMock.mockReturnValueOnce(json(404, { error: 'Automation not found' }));
    await expect(deleteChatAutomation('au_gone')).rejects.toMatchObject({ status: 404 });
  });
});
