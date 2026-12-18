// @vitest-environment jsdom
/**
 * The server's agents as a chat sees them: which one a chat runs on (its own,
 * else the server's default), and the hook that lists them on mount and again
 * on demand, reporting a failed list as empty with an error.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, renderHook, waitFor, act } from '@testing-library/react';
import type { AssistantAgentOption } from '@runhq/server-protocol';
import { defaultAgentOption, selectedAgentOption, useAssistantAgents } from './assistantAgents';

const options: AssistantAgentOption[] = [
  { id: 'ag_claude', name: 'Claude coder', character: 'bot', engine: 'claude', model: 'claude-opus-4-1', available: true, isDefault: false },
  { id: 'ag_api', name: 'Helper', character: 'witch', engine: 'api', model: null, available: true, isDefault: true },
  { id: 'ag_codex', name: 'Codex coder', character: null, engine: 'codex', model: 'gpt-5-codex', available: false, unavailableReason: 'not_logged_in', isDefault: false },
];

afterEach(() => cleanup());

describe('defaultAgentOption', () => {
  it('is the option the server flags', () => {
    expect(defaultAgentOption(options)?.id).toBe('ag_api');
  });

  it('stands in the first listed when an older server flags none, and is null with none listed', () => {
    expect(defaultAgentOption(options.map((o) => ({ ...o, isDefault: false })))?.id).toBe('ag_claude');
    expect(defaultAgentOption([])).toBeNull();
  });
});

describe('selectedAgentOption', () => {
  it('is the chat\'s own agent when it has one', () => {
    expect(selectedAgentOption('ag_codex', options)?.id).toBe('ag_codex');
  });

  it('is the default when the chat has none of its own', () => {
    expect(selectedAgentOption(null, options)?.id).toBe('ag_api');
  });

  it('is null for an agent the list does not know, and with nothing listed', () => {
    expect(selectedAgentOption('ag_gone', options)).toBeNull();
    expect(selectedAgentOption(null, [])).toBeNull();
  });
});

describe('useAssistantAgents', () => {
  it('lists the agents on mount, as the server sent them, and again on reload', async () => {
    const listAgents = vi.fn(async () => options);
    (window as unknown as { server: unknown }).server = { assistant: { listAgents } };
    const { result } = renderHook(() => useAssistantAgents('s1'));
    // Nothing is known until the server answers.
    expect(result.current).toMatchObject({ options: [], loaded: false, error: null });
    await waitFor(() => expect(result.current.options).toEqual(options));
    expect(result.current).toMatchObject({ loaded: true, error: null });
    expect(listAgents).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.reload(); });
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  it('reports a failed list as no options with the error, and recovers on the next reload', async () => {
    const listAgents = vi.fn(async () => { throw new Error('offline'); });
    (window as unknown as { server: unknown }).server = { assistant: { listAgents } };
    const { result } = renderHook(() => useAssistantAgents('s1'));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current).toMatchObject({ options: [], error: 'offline' });
    listAgents.mockResolvedValue([options[1]] as never);
    await act(async () => { await result.current.reload(); });
    expect(result.current).toMatchObject({ options: [options[1]], error: null });
  });

  it('lists again for another server', async () => {
    const listAgents = vi.fn(async () => options);
    (window as unknown as { server: unknown }).server = { assistant: { listAgents } };
    const { rerender } = renderHook(({ serverId }) => useAssistantAgents(serverId), { initialProps: { serverId: 's1' } });
    await waitFor(() => expect(listAgents).toHaveBeenCalledTimes(1));
    rerender({ serverId: 's2' });
    await waitFor(() => expect(listAgents).toHaveBeenCalledTimes(2));
  });
});
