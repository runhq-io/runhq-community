// @vitest-environment jsdom
/**
 * Naming a terminal tab: right-click a job pane's terminal tab → Rename…,
 * type a name, Enter. The name is the session's server-side `title`, wins
 * over the running program's name ("claude"), and Reset name hands the tab
 * back to its automatic label.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useInstanceStore } from '@runhq/ui';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => <div data-testid="terminal-viewport">{terminalId}</div>,
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

let rename: ReturnType<typeof vi.fn>;
let emitStateChanged: (data: { agentId: string; instanceId: string; state: Record<string, unknown> }) => void;

function stubServer() {
  const never = () => () => {};
  rename = vi.fn(async (_agentId: string, _instanceId: string, title: string | null) => title);
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(() => new Promise(() => {})),
      onCreated: vi.fn(never), onClosed: vi.fn(never),
      onStateChanged: vi.fn((cb: typeof emitStateChanged) => { emitStateChanged = cb; return () => {}; }),
      create: vi.fn(),
      rename,
    },
    connection: { onConnected: vi.fn(never) },
    ssh: { getStatus: vi.fn(async () => ({ connected: false })), onConnected: vi.fn(never), onDisconnected: vi.fn(never), onActivity: vi.fn(never) },
    terminal: { onStateChanged: vi.fn(never), onOutput: vi.fn(never), onResized: vi.fn(never) },
    agents: { get: vi.fn(async () => null) },
    workflow: { onRunUpdated: vi.fn(never) },
    jobs: { getWorkflow: vi.fn(async () => null), onWorkflowUpdated: vi.fn(never), onUpdated: vi.fn(never) },
  };
}

const runningClaude = (title: string | null = null) => ({
  agentId: 'agent_1',
  instanceId: 'terminal-7',
  modalityType: 'terminal' as const,
  label: 'terminal_1',
  createdAt: 1,
  lastActivityAt: 1,
  state: { isRunning: true, currentCommand: 'claude', cwd: '/w', title },
});

const renderPane = () => render(
  <MemoryRouter>
    <ModalityServer agentId="agent_1" jobId="job_1" />
  </MemoryRouter>,
);

const tab = () => document.querySelector('[data-tab-id="terminal-7"]') as HTMLElement;

beforeEach(() => {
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

describe('terminal tab names', () => {
  it('shows the given name instead of the running program', () => {
    useInstanceStore.getState().hydrate([runningClaude('reviewer')]);
    renderPane();
    expect(tab().textContent).toContain('reviewer');
    expect(tab().textContent).not.toContain('claude');
  });

  it('right-click → Rename… edits the name in place and stores it on Enter', async () => {
    useInstanceStore.getState().hydrate([runningClaude()]);
    renderPane();
    expect(tab().textContent).toContain('claude');

    fireEvent.contextMenu(tab(), { clientX: 10, clientY: 10 });
    expect(screen.queryByRole('menuitem', { name: 'Reset name' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));

    const field = screen.getByRole('textbox', { name: 'Terminal name' }) as HTMLInputElement;
    expect(field.value).toBe('claude');
    fireEvent.change(field, { target: { value: '  api reviewer ' } });
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });

    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith('agent_1', 'terminal-7', 'api reviewer');
    expect(screen.queryByRole('textbox', { name: 'Terminal name' })).toBeNull();
    expect(tab().textContent).toContain('api reviewer');
  });

  it('confirming the automatic label untouched does not name the tab', async () => {
    useInstanceStore.getState().hydrate([runningClaude()]);
    renderPane();
    fireEvent.contextMenu(tab(), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    await act(async () => { fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal name' }), { key: 'Enter' }); });
    expect(rename).not.toHaveBeenCalled();
  });

  it('Escape abandons the edit', async () => {
    useInstanceStore.getState().hydrate([runningClaude()]);
    renderPane();
    fireEvent.contextMenu(tab(), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    const field = screen.getByRole('textbox', { name: 'Terminal name' });
    fireEvent.change(field, { target: { value: 'nope' } });
    await act(async () => { fireEvent.keyDown(field, { key: 'Escape' }); });
    expect(rename).not.toHaveBeenCalled();
    expect(tab().textContent).toContain('claude');
  });

  it('Reset name clears it back to the automatic label', async () => {
    useInstanceStore.getState().hydrate([runningClaude('reviewer')]);
    renderPane();
    fireEvent.contextMenu(tab(), { clientX: 10, clientY: 10 });
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Reset name' })); });
    expect(rename).toHaveBeenCalledWith('agent_1', 'terminal-7', null);
    expect(tab().textContent).toContain('claude');
  });

  it('a refused rename puts the previous name back', async () => {
    useInstanceStore.getState().hydrate([runningClaude('reviewer')]);
    renderPane();
    rename.mockRejectedValueOnce(new Error('Instance not found'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    fireEvent.contextMenu(tab(), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    const field = screen.getByRole('textbox', { name: 'Terminal name' });
    fireEvent.change(field, { target: { value: 'other' } });
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
    expect(tab().textContent).toContain('reviewer');
    consoleError.mockRestore();
  });

  it("follows a name set from another client (the server's state change)", () => {
    useInstanceStore.getState().hydrate([runningClaude()]);
    renderPane();
    act(() => emitStateChanged({ agentId: 'agent_1', instanceId: 'terminal-7', state: { isRunning: true, currentCommand: 'claude', cwd: '/w', title: 'from phone' } }));
    expect(tab().textContent).toContain('from phone');
  });
});
