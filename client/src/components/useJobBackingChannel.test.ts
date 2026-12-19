// @vitest-environment jsdom
/**
 * An archived job's chat is not in the workspace snapshot (`/api/init`
 * `channels=live`): opening the job fetches it. The channel arrives with its
 * agent, a namesake never stands in for it, and a re-hydrate that drops it
 * again is recovered from.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { renderHook, waitFor, act, cleanup } from '@testing-library/react';
import type { Channel } from '@runhq/server-protocol';
import { useAgentStore, useChannelStore, useConnectionStore, useJobBackingChannel } from '@runhq/ui';

const channel = (id: string): Channel => ({
  id, serverId: 'srv', name: 'claude coder', description: null, type: 'chat', enabledFeatures: ['agent'],
  previewUrl: null, isPrivate: false, projectId: null, categoryId: null, sortOrder: 0, createdBy: null,
  createdByName: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
  agentConfig: { runtime: 'peonbot' }, agentRuntime: { channelId: id, status: 'idle' },
} as unknown as Channel);

const ARCHIVED = 'agent_archived';
const OTHER_JOB = 'agent_other_job';
const job = { channelId: ARCHIVED, agentId: 'ae_coder' };
const agent = { name: 'claude coder' };
let get: Mock<(id: string) => Promise<Channel | null>>;

const snapshot = (...channels: Channel[]) =>
  useChannelStore.setState({ channels: new Map(channels.map((c) => [c.id, c])) } as never);

beforeEach(() => {
  get = vi.fn(async (id: string): Promise<Channel | null> => channel(id));
  (window as unknown as { server: unknown }).server = { channels: { get } };
  useAgentStore.setState({ agents: new Map() } as never);
  useConnectionStore.setState({ connected: true } as never);
  // The snapshot holds another job's chat, named after the same agent.
  snapshot(channel(OTHER_JOB));
});
afterEach(() => cleanup());

describe('useJobBackingChannel', () => {
  it('fetches the job\'s own channel — with its agent — and never shows a namesake meanwhile', async () => {
    const { result } = renderHook(() => useJobBackingChannel(job, agent));
    expect(result.current.channel).toBeUndefined();
    await waitFor(() => expect(result.current.channel?.id).toBe(ARCHIVED));
    expect(get).toHaveBeenCalledWith(ARCHIVED);
    expect(useAgentStore.getState().agents.get(ARCHIVED)?.name).toBe('claude coder');
  });

  it('fetches it again when a re-hydrate drops it', async () => {
    const { result } = renderHook(() => useJobBackingChannel(job, agent));
    await waitFor(() => expect(result.current.channel?.id).toBe(ARCHIVED));
    act(() => snapshot(channel(OTHER_JOB)));
    await waitFor(() => expect(result.current.channel?.id).toBe(ARCHIVED));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a channel the workspace cannot produce is reported, and not asked for in a loop', async () => {
    get.mockResolvedValue(null);
    const { result } = renderHook(() => useJobBackingChannel(job, agent));
    await waitFor(() => expect(result.current.fetchFailed).toBe(true));
    expect(result.current.channel).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a failure is asked again on the next connection', async () => {
    get.mockResolvedValueOnce(null);
    const { result } = renderHook(() => useJobBackingChannel(job, agent));
    await waitFor(() => expect(result.current.fetchFailed).toBe(true));
    act(() => useConnectionStore.setState({ connected: false } as never));
    act(() => useConnectionStore.setState({ connected: true } as never));
    await waitFor(() => expect(result.current.channel?.id).toBe(ARCHIVED));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('fetches even when the snapshot carried no channel at all', async () => {
    snapshot();
    const { result } = renderHook(() => useJobBackingChannel(job, agent));
    await waitFor(() => expect(result.current.channel?.id).toBe(ARCHIVED));
  });

  it('a job with no channel of its own still finds its agent\'s channel by name', () => {
    const { result } = renderHook(() => useJobBackingChannel({ channelId: null, agentId: 'ae_coder' } as never, agent));
    expect(result.current.channel?.id).toBe(OTHER_JOB);
    expect(get).not.toHaveBeenCalled();
  });
});
