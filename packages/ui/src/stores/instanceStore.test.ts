// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useInstanceStore } from './instanceStore';

type Handler = (data: any) => void;

function installServer() {
  const handlers: Record<string, Handler[]> = { created: [], closed: [], stateChanged: [], jobWorkflowUpdated: [] };
  const on = (kind: keyof typeof handlers) => (cb: Handler) => {
    handlers[kind].push(cb);
    return () => { handlers[kind] = handlers[kind].filter((h) => h !== cb); };
  };
  (window as unknown as { server: unknown }).server = {
    instance: { onCreated: on('created'), onClosed: on('closed'), onStateChanged: on('stateChanged') },
    jobs: { onJobWorkflowUpdated: on('jobWorkflowUpdated') },
  };
  return { emit: (kind: keyof typeof handlers, data: any) => handlers[kind].forEach((h) => h(data)), handlers };
}

const terminal = (instanceId: string, extra: Partial<{ label: string; state: Record<string, unknown> }> = {}) => ({
  instanceId,
  modalityType: 'terminal' as const,
  label: extra.label ?? instanceId,
  createdAt: 1,
  lastActivityAt: 1,
  state: extra.state ?? { isRunning: true },
});

const chat = (instanceId: string, terminalId: string | null) => ({
  instanceId,
  modalityType: 'claude-code' as const,
  label: 'Claude Code',
  createdAt: 1,
  lastActivityAt: 1,
  state: { cwd: '/w', claudeSessionId: '11111111-2222-3333-4444-555555555555', resumed: false, kind: 'process', terminalId },
});

describe('instanceStore', () => {
  let cleanup: () => void = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    useInstanceStore.getState().clearAll();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('indexes the init payload by agent — terminals and chats, not browsers — and each channel\'s coder terminal', () => {
    useInstanceStore.getState().hydrate([
      { agentId: 'a1', ...terminal('t1') },
      { agentId: 'a1', ...terminal('t2') },
      { agentId: 'a1', ...chat('c1', 't1') },
      { agentId: 'a2', ...terminal('t3') },
      { agentId: 'a2', ...(terminal('b1') as any), modalityType: 'browser' },
    ], { a1: { label: 'terminal_1', kind: 'claude' } });
    const s = useInstanceStore.getState();
    expect(s.hydrated).toBe(true);
    expect(s.forAgent('a1').map((i) => i.instanceId)).toEqual(['t1', 't2', 'c1']);
    expect(s.forAgent('a1')[2]).toMatchObject({ modalityType: 'claude-code', state: { terminalId: 't1', kind: 'process' } });
    expect(s.forAgent('a2').map((i) => i.instanceId)).toEqual(['t3']);
    expect(s.forAgent('unknown')).toEqual([]);
    expect(s.coderTerminalFor('a1')).toEqual({ label: 'terminal_1', kind: 'claude' });
    expect(s.coderTerminalFor('a2')).toBeNull();
    // An init without the map (an older server) reads as no coder anywhere.
    useInstanceStore.getState().hydrate([{ agentId: 'a1', ...terminal('t1') }]);
    expect(useInstanceStore.getState().coderTerminalFor('a1')).toBeNull();
  });

  it('follows instance:created / closed / stateChanged', () => {
    const { emit } = installServer();
    useInstanceStore.getState().hydrate([{ agentId: 'a1', ...terminal('t1') }]);
    cleanup = useInstanceStore.getState().setupListeners();

    emit('created', { agentId: 'a1', instance: terminal('t2') });
    emit('created', { agentId: 'a3', instance: terminal('t9') });
    emit('created', { agentId: 'a1', instance: chat('c1', 't1') });
    emit('created', { agentId: 'a1', instance: { ...terminal('b1'), modalityType: 'browser' } });
    expect(useInstanceStore.getState().forAgent('a1').map((i) => i.instanceId)).toEqual(['t1', 't2', 'c1']);
    expect(useInstanceStore.getState().forAgent('a3').map((i) => i.instanceId)).toEqual(['t9']);

    // A repeat create updates in place rather than duplicating.
    emit('created', { agentId: 'a1', instance: terminal('t2', { label: 'renamed' }) });
    expect(useInstanceStore.getState().forAgent('a1').map((i) => i.label)).toEqual(['t1', 'renamed', 'Claude Code']);

    vi.setSystemTime(5000);
    emit('stateChanged', { agentId: 'a1', instanceId: 't1', state: { isRunning: false } });
    expect(useInstanceStore.getState().forAgent('a1')[0]).toMatchObject({ state: { isRunning: false }, lastActivityAt: 5000 });

    emit('closed', { agentId: 'a1', instanceId: 't1' });
    expect(useInstanceStore.getState().forAgent('a1').map((i) => i.instanceId)).toEqual(['t2', 'c1']);
    // A chat closes like a terminal does.
    emit('closed', { agentId: 'a1', instanceId: 'c1' });
    expect(useInstanceStore.getState().forAgent('a1').map((i) => i.instanceId)).toEqual(['t2']);
    // Unknown agent / instance: no-ops.
    emit('closed', { agentId: 'zz', instanceId: 't1' });
    emit('stateChanged', { agentId: 'a1', instanceId: 'nope', state: {} });
    expect(useInstanceStore.getState().forAgent('a1').map((i) => i.instanceId)).toEqual(['t2']);
  });

  /**
   * A coder switch (Claude Code ⇄ Codex) rewrites the job's workflow, and
   * the coder terminal is read from that workflow: the pane's Terminal/Chat
   * switch would otherwise keep offering a Claude chat over a Codex PTY
   * until a reload. The update frame carries the coder the graph now
   * declares; an older server's frame does not, and then nothing is assumed.
   */
  it('follows jobWorkflow:updated — the coder terminal changes with the graph', () => {
    const { emit } = installServer();
    useInstanceStore.getState().hydrate([], { a1: { label: 'terminal_1', kind: 'claude' } });
    cleanup = useInstanceStore.getState().setupListeners();

    emit('jobWorkflowUpdated', { jobId: 'j1', updatedAt: 2, channelId: 'a1', coderTerminal: { label: 'terminal_1', kind: 'codex' } });
    expect(useInstanceStore.getState().coderTerminalFor('a1')).toEqual({ label: 'terminal_1', kind: 'codex' });

    // A graph that no longer launches a coder: the pane has no coder terminal.
    emit('jobWorkflowUpdated', { jobId: 'j1', updatedAt: 3, channelId: 'a1', coderTerminal: null });
    expect(useInstanceStore.getState().coderTerminalFor('a1')).toBeNull();

    // An older server says nothing about the coder: keep what the index has.
    useInstanceStore.getState().hydrate([], { a1: { label: 'terminal_1', kind: 'claude' } });
    emit('jobWorkflowUpdated', { jobId: 'j1', updatedAt: 4, channelId: 'a1' });
    expect(useInstanceStore.getState().coderTerminalFor('a1')).toEqual({ label: 'terminal_1', kind: 'claude' });
  });

  /**
   * /api/init names only LIVE jobs' coder terminals, so an archived job's
   * pane learns its own from its fetch — and the index must keep it, or the
   * job header's coder switch is missing after Unarchive until a reload.
   */
  it('learns a coder terminal the init did not name, but never overrides the live answer', () => {
    useInstanceStore.getState().hydrate([], { a1: { label: 'terminal_1', kind: 'codex' } });

    useInstanceStore.getState().learnCoderTerminal('a2', { label: 'terminal_1', kind: 'claude' });
    expect(useInstanceStore.getState().coderTerminalFor('a2')).toEqual({ label: 'terminal_1', kind: 'claude' });

    // A fetch that left before a coder switch must not put the old coder back.
    useInstanceStore.getState().learnCoderTerminal('a1', { label: 'terminal_1', kind: 'claude' });
    expect(useInstanceStore.getState().coderTerminalFor('a1')).toEqual({ label: 'terminal_1', kind: 'codex' });

    // A fetch that found no coder says nothing.
    useInstanceStore.getState().learnCoderTerminal('a3', null);
    expect(useInstanceStore.getState().coderTerminalFor('a3')).toBeNull();
  });

  it('clears for the next server and stops listening on cleanup', () => {
    const { emit, handlers } = installServer();
    useInstanceStore.getState().hydrate([{ agentId: 'a1', ...terminal('t1') }], { a1: { label: 'terminal_1', kind: 'claude' } });
    cleanup = useInstanceStore.getState().setupListeners();
    useInstanceStore.getState().clearAll();
    expect(useInstanceStore.getState().hydrated).toBe(false);
    expect(useInstanceStore.getState().forAgent('a1')).toEqual([]);
    expect(useInstanceStore.getState().coderTerminalFor('a1')).toBeNull();
    cleanup();
    expect(handlers.created).toHaveLength(0);
    emit('created', { agentId: 'a1', instance: terminal('t2') });
    expect(useInstanceStore.getState().forAgent('a1')).toEqual([]);
  });
});
