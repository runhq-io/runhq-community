// @vitest-environment jsdom
/**
 * A job's terminal must exist on the commit that opens the job.
 *
 * The tool pane learns its agent's instances from `GET /agents/:id/instances`,
 * and used to mount nothing until that reply — so the terminal's attach (and
 * the screen it draws) started one round trip late, measured at 0.3–1.0 s on
 * the production bundle. `/api/init` now carries every terminal, and the pane
 * seeds its list from that index synchronously; the fetch reconciles after.
 *
 * TerminalViewport is stubbed to a marker (xterm needs a canvas jsdom lacks;
 * what matters here is WHEN it is rendered, not what it draws).
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useInstanceStore, useServerStatusStore } from '@runhq/ui';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId, coderChat }: { terminalId: string; coderChat?: { coder: string; attachment: { instanceId: string } | null } }) => (
    <div data-testid="terminal-viewport" data-coder={coderChat?.coder ?? ''} data-attached={coderChat?.attachment?.instanceId ?? ''}>{terminalId}</div>
  ),
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

/** The per-agent instances reply, held open until the test releases it. */
let releaseSnapshot: (reply: { instances: unknown[]; coderTerminal: unknown }) => void = () => {};

function stubServer() {
  const never = () => () => {};
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(() => new Promise((resolve) => { releaseSnapshot = resolve; })),
      onCreated: vi.fn(never), onClosed: vi.fn(never), onStateChanged: vi.fn(never),
      create: vi.fn(),
    },
    connection: { onConnected: vi.fn(never) },
    ssh: { getStatus: vi.fn(async () => ({ connected: false })), onConnected: vi.fn(never), onDisconnected: vi.fn(never), onActivity: vi.fn(never) },
    terminal: { onStateChanged: vi.fn(never), onOutput: vi.fn(never), onResized: vi.fn(never) },
    agents: { get: vi.fn(async () => null) },
    workflow: { onRunUpdated: vi.fn(never) },
    jobs: { getWorkflow: vi.fn(async () => null), onWorkflowUpdated: vi.fn(never), onUpdated: vi.fn(never) },
  };
}

const terminal = (instanceId: string) => ({
  instanceId, modalityType: 'terminal' as const, label: 'terminal_1', createdAt: 1, lastActivityAt: 1, state: { isRunning: true },
});
const chat = (instanceId: string, terminalId: string) => ({
  instanceId, modalityType: 'claude-code' as const, label: 'Claude Code', createdAt: 1, lastActivityAt: 1,
  state: { cwd: '/w', claudeSessionId: '11111111-2222-3333-4444-555555555555', resumed: false, kind: 'process', terminalId },
});

beforeEach(() => {
  // The pane's workflow hooks fetch the job's graph; there is none here.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  stubServer();
  useInstanceStore.getState().clearAll();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).server;
});

describe('ModalityServer — the chat is offered when the job opens', () => {
  beforeEach(() => {
    useServerStatusStore.getState().applyServerInfo({ version: '0', serverId: 'srv', features: { claudeCodeTab: true } } as never);
  });

  it('gives the coder terminal its chat — attachment and coder kind — before the instances fetch has answered', () => {
    useInstanceStore.getState().hydrate(
      [{ agentId: 'agent_1', ...terminal('terminal-7') }, { agentId: 'agent_1', ...chat('claude-3', 'terminal-7') }],
      { agent_1: { label: 'terminal_1', kind: 'claude' } },
    );
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    const pane = screen.getByTestId('terminal-viewport');
    expect(pane.textContent).toBe('terminal-7');
    // The switch is there and the chat is attached: the pane can open on Chat now.
    expect(pane.dataset.coder).toBe('claude');
    expect(pane.dataset.attached).toBe('claude-3');
  });

  it('offers no chat on a terminal the index names no coder for, until the fetch says otherwise', async () => {
    useInstanceStore.getState().hydrate([{ agentId: 'agent_1', ...terminal('terminal-7') }]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    expect(screen.getByTestId('terminal-viewport').dataset.coder).toBe('');
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-7'), chat('claude-3', 'terminal-7')], coderTerminal: { label: 'terminal_1', kind: 'claude' } }); });
    const pane = screen.getByTestId('terminal-viewport');
    expect(pane.dataset.coder).toBe('claude');
    expect(pane.dataset.attached).toBe('claude-3');
  });
});

describe('ModalityServer — the terminal is there when the job opens', () => {
  it('mounts the indexed terminal before the instances fetch has answered', async () => {
    useInstanceStore.getState().hydrate([{ agentId: 'agent_1', ...terminal('terminal-7') }]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    // The fetch is still pending — and the terminal is already mounted.
    expect((window as any).server.instance.getSnapshot).toHaveBeenCalledWith('agent_1');
    expect(screen.getByTestId('terminal-viewport').textContent).toBe('terminal-7');
  });

  it('mounts nothing for an agent the index has no terminal for, until the fetch says otherwise', async () => {
    useInstanceStore.getState().hydrate([{ agentId: 'someone_else', ...terminal('terminal-9') }]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    expect(screen.queryByTestId('terminal-viewport')).toBeNull();
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-2')], coderTerminal: null }); });
    expect(screen.getByTestId('terminal-viewport').textContent).toBe('terminal-2');
  });

  it('drops a seeded terminal the fetch no longer names — the reply stays the truth', async () => {
    useInstanceStore.getState().hydrate([{ agentId: 'agent_1', ...terminal('terminal-gone') }]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    expect(screen.getByTestId('terminal-viewport').textContent).toBe('terminal-gone');
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-live')], coderTerminal: null }); });
    expect(screen.getAllByTestId('terminal-viewport').map((el) => el.textContent)).toEqual(['terminal-live']);
  });
});

describe('ModalityServer — the job pane shows on the commit that opens it', () => {
  // Without a saved tab choice the pane used to park on "nothing selected"
  // until the instances fetch answered, so every terminal wrapper — and the
  // Formatted chat drawn inside it — stayed `invisible` for a round trip even
  // though the index already named the terminal to land on.
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  it('lands on the indexed terminal with the instances fetch still pending', () => {
    useInstanceStore.getState().hydrate([
      { agentId: 'agent_1', ...terminal('terminal-old'), lastActivityAt: 1 },
      { agentId: 'agent_1', ...terminal('terminal-new'), lastActivityAt: 5 },
    ]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    expect((window as any).server.instance.getSnapshot).toHaveBeenCalledWith('agent_1');
    const wrapperOf = (id: string) => screen.getAllByTestId('terminal-viewport').find((el) => el.textContent === id)!.parentElement!;
    // The same choice the fetch-time landing makes: the most recently active terminal.
    expect(wrapperOf('terminal-new').className).not.toContain('invisible');
    expect(wrapperOf('terminal-old').className).toContain('invisible');
  });

  it('keeps the landing when the fetch confirms it, even if the reply names a newer terminal', async () => {
    useInstanceStore.getState().hydrate([{ agentId: 'agent_1', ...terminal('terminal-7') }]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    await act(async () => {
      releaseSnapshot({ instances: [terminal('terminal-7'), { ...terminal('terminal-8'), lastActivityAt: 9 }], coderTerminal: null });
    });
    const wrapperOf = (id: string) => screen.getAllByTestId('terminal-viewport').find((el) => el.textContent === id)!.parentElement!;
    expect(wrapperOf('terminal-7').className).not.toContain('invisible');
    expect(wrapperOf('terminal-8').className).toContain('invisible');
  });

  it('re-lands from the reply when the landed terminal no longer exists', async () => {
    useInstanceStore.getState().hydrate([{ agentId: 'agent_1', ...terminal('terminal-gone') }]);
    render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-live')], coderTerminal: null }); });
    const pane = screen.getByTestId('terminal-viewport');
    expect(pane.textContent).toBe('terminal-live');
    expect(pane.parentElement!.className).not.toContain('invisible');
  });
});
