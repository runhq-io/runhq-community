import { describe, expect, it, vi } from 'vitest';
import { resolveTaskShareLink } from './resolveTaskShareLink';

const API = 'https://api.example.com';
const SHORT = '0e00000b';
const FULL = '0e00000b-0000-4000-8000-000000000000';
const SERVER_ID = 'ws_example1_aaaaaa';
const CHANNEL_ID = 'chan_todo';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('resolveTaskShareLink', () => {
  it('calls the resolve endpoint with the encoded id and returns the routing tuple', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { data: { serverId: SERVER_ID, channelId: CHANNEL_ID, taskId: FULL, title: 'X' } }),
    );
    const out = await resolveTaskShareLink({ shortId: SHORT, apiUrl: API, fetchImpl });

    expect(out).toEqual({ serverId: SERVER_ID, channelId: CHANNEL_ID, taskId: FULL });
    expect(fetchImpl).toHaveBeenCalledWith(`${API}/api/tasks/${SHORT}/resolve`);
  });

  it('preserves a null channelId (task with no channel)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { data: { serverId: SERVER_ID, channelId: null, taskId: FULL, title: 'X' } }),
    );
    const out = await resolveTaskShareLink({ shortId: FULL, apiUrl: API, fetchImpl });
    expect(out).toEqual({ serverId: SERVER_ID, channelId: null, taskId: FULL });
  });

  it('returns null on 404 (task missing or no access)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(404, { error: 'Task not found' }));
    expect(await resolveTaskShareLink({ shortId: SHORT, apiUrl: API, fetchImpl })).toBeNull();
  });

  it('returns null when the body has no serverId or taskId', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { data: { channelId: CHANNEL_ID } }));
    expect(await resolveTaskShareLink({ shortId: SHORT, apiUrl: API, fetchImpl })).toBeNull();
  });

  it('returns null (does not throw) when the request rejects', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    expect(await resolveTaskShareLink({ shortId: SHORT, apiUrl: API, fetchImpl })).toBeNull();
  });
});
