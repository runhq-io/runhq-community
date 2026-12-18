import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CronSyncClient, extractCronSchedules } from './cronSyncClient.js';
import { deriveSharedKey, signPayload } from './security/hmac.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const cfg = (overrides: Partial<{ debounceMs: number; fetchImpl: typeof fetch }> = {}) => ({
  beUrl: 'https://be.example.com',
  serverId: 'srv_1',
  serverToken: 'secret-token',
  debounceMs: 500,
  ...overrides,
});

describe('CronSyncClient', () => {
  it('debounces multiple syncs for the same agentId', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const client = new CronSyncClient(cfg({ fetchImpl }));

    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, [{ triggerNodeId: 'tc1', schedule: '0 9 * * *' }]);
    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 2, [{ triggerNodeId: 'tc1', schedule: '*/5 * * * *' }]);
    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 3, [{ triggerNodeId: 'tc1', schedule: '0 12 * * *' }]);

    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchImpl.mock.calls[0][1]!.body as string);
    expect(body.workflowVersion).toBe(3);
    expect(body.schedules[0].schedule).toBe('0 12 * * *');
  });

  it('different agentIds sync independently', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const client = new CronSyncClient(cfg({ fetchImpl }));
    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, []);
    client.scheduleSync({ kind: 'agent', agentId: 'ag_2' }, 1, []);
    await vi.advanceTimersByTimeAsync(600);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('signs body with HMAC and includes timestamp + signature headers', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const client = new CronSyncClient(cfg({ fetchImpl }));
    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, [{ triggerNodeId: 'tc1', schedule: '0 9 * * *' }]);
    await vi.advanceTimersByTimeAsync(600);
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['x-runhq-timestamp']).toBeTruthy();
    expect(headers['x-runhq-signature']).toMatch(/^sha256=/);
    const expected = signPayload(deriveSharedKey('secret-token'), headers['x-runhq-timestamp'], init.body as string);
    expect(headers['x-runhq-signature']).toBe(expected);
  });

  it('logs and continues on fetch failure (does not throw to caller)', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('boom', { status: 500 }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new CronSyncClient(cfg({ fetchImpl }));
    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, []);
    await vi.advanceTimersByTimeAsync(600);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('flush sends pending immediately', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const client = new CronSyncClient(cfg({ fetchImpl }));
    client.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, []);
    expect(fetchImpl).not.toHaveBeenCalled();
    await client.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends owner:{kind:"job", jobId} for job-scoped syncs', async () => {
    const captured: any[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      captured.push(JSON.parse(init.body));
      return new Response('{"ok":true}', { status: 200 });
    }) as any;

    const client = new CronSyncClient({
      beUrl: 'http://test',
      serverId: 'srv_x',
      serverToken: 'tok',
      debounceMs: 1,
      fetchImpl,
    });
    client.scheduleSync(
      { kind: 'job', jobId: 'job_abc' },
      7,
      [{ triggerNodeId: 't1', schedule: '* * * * *' }],
    );
    await client.flush();

    expect(captured[0].owner).toEqual({ kind: 'job', jobId: 'job_abc' });
    expect(captured[0].serverId).toBe('srv_x');
    expect(captured[0].workflowVersion).toBe(7);
  });
});

describe('CronSyncClient — the chat owner', () => {
  const capture = () => {
    const captured: any[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      captured.push(JSON.parse(init.body));
      return new Response('{"ok":true}', { status: 200 });
    }) as any;
    return { captured, fetchImpl };
  };

  const client = (fetchImpl: any) => new CronSyncClient({
    beUrl: 'http://test',
    serverId: 'srv_x',
    serverToken: 'tok',
    debounceMs: 500,
    fetchImpl,
  });

  it('sends owner:{kind:"chat", channelId} with the chat\'s whole set of automations', async () => {
    const { captured, fetchImpl } = capture();
    const c = client(fetchImpl);

    c.scheduleSync({ kind: 'chat', channelId: 'ch_standup' }, 1, [
      { triggerNodeId: 'auto_1', schedule: '0 9 * * 1-5', timezone: 'Europe/Berlin' },
      { triggerNodeId: 'auto_2', schedule: '0 17 * * 5' },
    ]);
    await c.flush();

    expect(captured[0].owner).toEqual({ kind: 'chat', channelId: 'ch_standup' });
    expect(captured[0].schedules.map((s: any) => s.triggerNodeId)).toEqual(['auto_1', 'auto_2']);
  });

  it('expresses a one-shot as { triggerNodeId, runAt, oneShot } with no cron', async () => {
    const { captured, fetchImpl } = capture();
    const c = client(fetchImpl);
    const runAt = '2026-09-20T18:00:00.000Z';

    c.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 1, [
      { triggerNodeId: 'auto_once', runAt, oneShot: true },
    ]);
    await c.flush();

    expect(captured[0].schedules[0]).toEqual({ triggerNodeId: 'auto_once', runAt, oneShot: true });
    expect(captured[0].schedules[0].schedule).toBeUndefined();
  });

  it('carries the start/end window on a repeating schedule', async () => {
    const { captured, fetchImpl } = capture();
    const c = client(fetchImpl);

    c.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 1, [{
      triggerNodeId: 'auto_1',
      schedule: '0 9 * * *',
      startsAt: '2026-10-01T00:00:00.000Z',
      endsAt: '2026-11-01T00:00:00.000Z',
    }]);
    await c.flush();

    expect(captured[0].schedules[0].startsAt).toBe('2026-10-01T00:00:00.000Z');
    expect(captured[0].schedules[0].endsAt).toBe('2026-11-01T00:00:00.000Z');
  });

  it('debounces one chat and leaves another chat\'s pending sync alone', async () => {
    // The debounce key is the OWNER. Two chats are two owners, so one chat's
    // replace can never collapse into — or cancel — another chat's.
    const { captured, fetchImpl } = capture();
    const c = client(fetchImpl);

    c.scheduleSync({ kind: 'chat', channelId: 'ch_one' }, 1, [{ triggerNodeId: 'a', schedule: '0 9 * * *' }]);
    c.scheduleSync({ kind: 'chat', channelId: 'ch_two' }, 1, [{ triggerNodeId: 'a', schedule: '0 10 * * *' }]);
    c.scheduleSync({ kind: 'chat', channelId: 'ch_one' }, 2, [{ triggerNodeId: 'a', schedule: '0 11 * * *' }]);

    await vi.advanceTimersByTimeAsync(600);

    expect(captured).toHaveLength(2);
    const byChannel = new Map(captured.map((b: any) => [b.owner.channelId, b]));
    expect(byChannel.get('ch_one').workflowVersion).toBe(2);
    expect(byChannel.get('ch_two').workflowVersion).toBe(1);
    expect(byChannel.get('ch_two').schedules[0].schedule).toBe('0 10 * * *');
  });

  it('a chat is a different owner from an agent or job with the same id', async () => {
    const { captured, fetchImpl } = capture();
    const c = client(fetchImpl);

    c.scheduleSync({ kind: 'agent', agentId: 'x' }, 1, []);
    c.scheduleSync({ kind: 'job', jobId: 'x' }, 1, []);
    c.scheduleSync({ kind: 'chat', channelId: 'x' }, 1, []);
    await vi.advanceTimersByTimeAsync(600);

    expect(captured.map((b: any) => b.owner.kind).sort()).toEqual(['agent', 'chat', 'job']);
  });
});

describe('extractCronSchedules', () => {
  it('returns empty for a workflow with no cron triggers', () => {
    expect(extractCronSchedules({ nodes: [
      { id: 'tm', type: 'trigger', data: { kind: 'job-started' } },
      { id: 'a', type: 'terminal', data: { command: 'echo ok' } },
    ]})).toEqual([]);
  });

  it('extracts cron triggers with timezone', () => {
    expect(extractCronSchedules({ nodes: [
      { id: 'tc', type: 'trigger', data: { kind: 'cron', schedule: '0 9 * * *', timezone: 'America/New_York' } },
    ]})).toEqual([{ triggerNodeId: 'tc', schedule: '0 9 * * *', timezone: 'America/New_York' }]);
  });

  it('skips cron triggers with empty schedule', () => {
    expect(extractCronSchedules({ nodes: [
      { id: 'tc', type: 'trigger', data: { kind: 'cron', schedule: '' } },
    ]})).toEqual([]);
  });
});
