// @vitest-environment jsdom
/**
 * A job that is opened before its terminal exists must still land on it.
 *
 * The job pane decides where to land once, when the instances fetch answers:
 * the tool the agent most recently used, unless the user has an explicit
 * saved choice. A job opened the moment it is CREATED — which is what the
 * assistant's `create_job` does, and what clicking a brand-new job does — has
 * no tool yet when that reply arrives, so the landing found nothing and gave
 * up. The coder's terminal then appeared on the strip a second later with
 * nothing selecting it: a job stuck on a blank pane until the user clicked
 * the tab themselves.
 *
 * So the landing stays ARMED until it actually lands. It is still a landing,
 * not a follow: it only ever fires while the pane is empty and the user has
 * chosen nothing, which is exactly the blank-pane case.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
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

/** The per-agent instances reply, held open until the test releases it. */
let releaseSnapshot: (reply: { instances: unknown[]; coderTerminal: unknown }) => void = () => {};
/** The `instance:created` listener the pane registered. */
let emitCreated: (event: { agentId: string; instance: unknown }) => void = () => {};

function stubServer() {
  const never = () => () => {};
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(() => new Promise((resolve) => { releaseSnapshot = resolve; })),
      onCreated: vi.fn((fn: typeof emitCreated) => { emitCreated = fn; return () => {}; }),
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

const terminal = (instanceId: string, lastActivityAt = 1) => ({
  instanceId, modalityType: 'terminal' as const, label: instanceId, createdAt: 1, lastActivityAt, state: { isRunning: true },
});

const activeTerminal = () => Array.from(document.querySelectorAll('[data-testid^="terminal-"]'))
  .find((el) => el.getAttribute('data-active') === 'true')?.textContent ?? null;

const openJob = () => render(<MemoryRouter><ModalityServer agentId="agent_1" jobId="job_1" /></MemoryRouter>);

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

describe('ModalityServer — a job opened before it has a terminal', () => {
  it('lands on the coder terminal when it arrives, instead of staying blank', async () => {
    openJob();
    // The job was created a moment ago: the server has nothing for it yet.
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    expect(activeTerminal()).toBeNull();

    // The coder's terminal is created, and announces itself.
    await act(async () => { emitCreated({ agentId: 'agent_1', instance: terminal('terminal-1') }); });
    expect(activeTerminal()).toBe('terminal-1');
  });

  it('lands only once — a second terminal does not steal the pane', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    await act(async () => { emitCreated({ agentId: 'agent_1', instance: terminal('terminal-1') }); });
    await act(async () => { emitCreated({ agentId: 'agent_1', instance: terminal('terminal-2') }); });
    expect(activeTerminal()).toBe('terminal-1');
  });

  it('leaves a job that already landed on its terminal alone', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-1')], coderTerminal: null }); });
    expect(activeTerminal()).toBe('terminal-1');
    await act(async () => { emitCreated({ agentId: 'agent_1', instance: terminal('terminal-2', 99) }); });
    expect(activeTerminal()).toBe('terminal-1');
  });

  it('ignores another agent’s instances', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    await act(async () => { emitCreated({ agentId: 'someone_else', instance: terminal('terminal-9') }); });
    expect(activeTerminal()).toBeNull();
  });
});
