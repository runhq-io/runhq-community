// @vitest-environment jsdom
/**
 * Ctrl+Shift+Left/Right in a text field must extend the selection by a word.
 *
 * Regression: Ctrl+Shift+Left/Right in a text field switched tool tabs
 * instead of selecting a word. The pane's tool-tab shortcut listened on the document
 * and called preventDefault() on every Ctrl+Shift+Left/Right, so the browser
 * never ran its own word-selection — and the press switched tabs instead.
 * The shortcut now stands down while a text field has focus and keeps
 * cycling tabs everywhere else, a terminal included.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { useInstanceStore } from '@runhq/ui';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId, isActive }: { terminalId: string; isActive?: boolean }) => (
    <div data-testid={`terminal-${terminalId}`} data-active={isActive ? 'true' : 'false'}>{terminalId}</div>
  ),
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

function stubServer() {
  const never = () => () => {};
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(),
      onCreated: vi.fn(never),
      onClosed: vi.fn(never),
      onStateChanged: vi.fn(never),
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
  instanceId, modalityType: 'terminal' as const, label: instanceId, createdAt: 1, lastActivityAt: 1, state: { isRunning: true },
});

const activeTerminal = () => Array.from(document.querySelectorAll('[data-testid^="terminal-"]'))
  .find((el) => el.getAttribute('data-active') === 'true')?.textContent ?? null;

beforeEach(() => {
  // The pane's workflow hooks fetch the job's graph; there is none here.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  localStorage.clear();
  sessionStorage.clear();
  stubServer();
  useInstanceStore.getState().clearAll();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).server;
});

const Job = ({ agentId, jobId }: { agentId: string; jobId: string }) => (
  <MemoryRouter><ModalityServer agentId={agentId} jobId={jobId} /></MemoryRouter>
);

/** Wait on the real scheduler (no act) until the condition holds, or give up. */
async function until(cond: () => boolean, ms = 1000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

function press(target: Element) {
  const event = new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, composed: true });
  target.dispatchEvent(event);
  return event;
}

describe('ModalityServer — Ctrl+Shift+Left/Right', () => {
  async function mountWithTwoTerminals() {
    (window as any).server.instance.getSnapshot.mockImplementation(() =>
      Promise.resolve({ instances: [terminal('terminal-a'), terminal('terminal-b')], coderTerminal: null }));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    root.render(<Job agentId="agent_1" jobId="job_1" />);
    await until(() => activeTerminal() === 'terminal-a');
    expect(activeTerminal()).toBe('terminal-a');
    // Let the pane's own landing finish before the keys arrive.
    await new Promise((r) => setTimeout(r, 200));
    return { host, root };
  }

  let actEnv: unknown;
  beforeEach(() => { actEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT; (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; });
  afterEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = actEnv; });

  it('leaves the chord to a focused text field: no preventDefault, no tab switch', async () => {
    const { host, root } = await mountWithTwoTerminals();
    try {
      const field = document.createElement('textarea');
      document.body.appendChild(field);
      field.focus();
      const event = press(field);
      expect(event.defaultPrevented).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      expect(activeTerminal()).toBe('terminal-a');
      field.remove();
    } finally {
      root.unmount();
      host.remove();
    }
  });

  it('still cycles tool tabs from a terminal or the page itself', async () => {
    const { host, root } = await mountWithTwoTerminals();
    try {
      const xterm = document.createElement('textarea');
      xterm.className = 'xterm-helper-textarea';
      document.body.appendChild(xterm);
      expect(press(xterm).defaultPrevented).toBe(true);
      await until(() => activeTerminal() === 'terminal-b');
      expect(activeTerminal()).toBe('terminal-b');
      xterm.remove();

      expect(press(document.body).defaultPrevented).toBe(true);
      await until(() => activeTerminal() !== 'terminal-b');
      expect(activeTerminal()).not.toBe('terminal-b');
    } finally {
      root.unmount();
      host.remove();
    }
  });
});
