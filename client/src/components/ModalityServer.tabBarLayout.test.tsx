// @vitest-environment jsdom
/**
 * The job's Run + workflow-graph group (`JobGraphControls`) sits at the FAR
 * LEFT of the tool tab bar, ahead of the tabs — not at its right end.
 *
 * It used to hang off the right edge, where it sat under the header's PR /
 * status cluster and read as part of that cluster. jsdom does no layout, so
 * this pins the DOM order the flex row renders in: graph controls, then the
 * tab strip (and its "+" menu), then whatever the caller supplies for the
 * right side.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useInstanceStore } from '@runhq/ui';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => <div data-testid="terminal-viewport">{terminalId}</div>,
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

function stubServer() {
  const never = () => () => {};
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(() => new Promise(() => {})),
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

const precedes = (a: Element, b: Element) =>
  !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('ModalityServer tool tab bar — the Run group leads the bar', () => {
  it('renders the graph controls before the tab strip and before the caller-supplied right side', () => {
    useInstanceStore.getState().hydrate([{ agentId: 'agent_1', ...terminal('terminal-7') }]);
    render(
      <MemoryRouter>
        <ModalityServer
          agentId="agent_1"
          jobId="job_1"
          tabBarRight={<button type="button">Right side</button>}
        />
      </MemoryRouter>,
    );

    const graphToggle = screen.getByRole('button', { name: 'Show workflow graph' });
    const terminalTab = screen.getByText('Terminal 1');
    const rightSide = screen.getByRole('button', { name: 'Right side' });

    expect(precedes(graphToggle, terminalTab), 'graph controls come before the tabs').toBe(true);
    expect(precedes(terminalTab, rightSide), 'the tabs come before the right side').toBe(true);
  });
});
