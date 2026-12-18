// @vitest-environment jsdom
/**
 * A job whose session is gone must still land on the terminal Resume creates.
 *
 * Regression: an un-archived job showed no terminal until Resume was clicked
 * and the page reloaded. The deployed-jobs
 * reaper (and End Session) tear a finished job's terminal down, so the pane
 * has nothing to show — that part is honest. The bug is what happened next.
 *
 * The user had clicked a tab in that job at some point, so opening it restored
 * that explicit choice: a terminal id the server no longer has. Restoring a
 * choice DISARMS the landing (an explicit choice must win over it). The
 * instances reply then showed the chosen instance was gone, the pane fell
 * back to blank — and stayed disarmed. Resume created the coder's terminal,
 * `instance:created` arrived, and nothing selected it: a tab on the strip,
 * a blank pane, until a reload's fallback picked the live terminal.
 *
 * The same blank-and-disarmed state was reachable without a reload: the last
 * terminal closing under an open pane (the reaper's tick, End Session) fell
 * back to nothing and left the landing disarmed too.
 *
 * A saved choice that no longer exists is not a choice, and a pane emptied
 * under the user has none either. Both are treated as the no-choice case: the
 * pane lands on the agent's latest tool if there is one, and otherwise stays
 * armed for the first tool that shows up — exactly what a job with no saved
 * choice does (see ModalityServer.newJobLanding.test.tsx).
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useInstanceStore } from '@runhq/ui';
import { setJobTab, getJobTab } from '../utils/jobTabState';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId, isActive }: { terminalId: string; isActive?: boolean }) => (
    <div data-testid={`terminal-${terminalId}`} data-active={isActive ? 'true' : 'false'}>{terminalId}</div>
  ),
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

type CreatedEvent = { agentId: string; instance: unknown };
type ClosedEvent = { agentId: string; instanceId: string };

/** The per-agent instances reply, held open until the test releases it. */
let releaseSnapshot: (reply: { instances: unknown[]; coderTerminal: unknown }) => void = () => {};
/**
 * Every `instance:created` / `instance:closed` listener registered — the pane's
 * AND the workspace index's, which in the app share one event bridge. The
 * index is what the pane consults for instances created while its snapshot
 * request was in flight, so the tests feed it the same events the app would.
 */
const createdListeners: Array<(e: CreatedEvent) => void> = [];
const closedListeners: Array<(e: ClosedEvent) => void> = [];
const emitCreated = (e: CreatedEvent) => createdListeners.forEach((fn) => fn(e));
const emitClosed = (e: ClosedEvent) => closedListeners.forEach((fn) => fn(e));

function stubServer() {
  const never = () => () => {};
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(() => new Promise((resolve) => { releaseSnapshot = resolve; })),
      onCreated: vi.fn((fn: (e: CreatedEvent) => void) => { createdListeners.push(fn); return () => {}; }),
      onClosed: vi.fn((fn: (e: ClosedEvent) => void) => { closedListeners.push(fn); return () => {}; }),
      onStateChanged: vi.fn(never),
      create: vi.fn(),
    },
    connection: { onConnected: vi.fn(never) },
    ssh: { getStatus: vi.fn(async () => ({ connected: false })), onConnected: vi.fn(never), onDisconnected: vi.fn(never), onActivity: vi.fn(never) },
    // The job's window on its member's computer: open unless a test closes it.
    remoteBrowser: {
      forJob: vi.fn(async () => (jobWindowOpen ? { browser: null, unavailable: null, drive: { url: 'https://github.com/login', asking: null }, steps: 1 } : { browser: null, unavailable: null, drive: null, steps: 0 })),
      steps: vi.fn(async () => []), onStep: vi.fn(never),
      onChanged: vi.fn(never), onScreen: vi.fn(never), onNeedsYou: vi.fn(never),
      startScreen: vi.fn(), stopScreen: vi.fn(), ackScreen: vi.fn(),
    },
    terminal: { onStateChanged: vi.fn(never), onOutput: vi.fn(never), onResized: vi.fn(never) },
    agents: { get: vi.fn(async () => null) },
    workflow: { onRunUpdated: vi.fn(never) },
    jobs: { getWorkflow: vi.fn(async () => null), onWorkflowUpdated: vi.fn(never), onUpdated: vi.fn(never) },
  };
}

/** Whether the job has its browser window open (its Browser tab). */
let jobWindowOpen = false;

const AGENT = 'agent_1';
const JOB = 'job_1';
/** The terminal the user once clicked, torn down since with the session. */
const GONE_TERMINAL = 'terminal-old';

const terminal = (instanceId: string, lastActivityAt = 1) => ({
  instanceId, modalityType: 'terminal' as const, label: instanceId, createdAt: 1, lastActivityAt, state: { isRunning: true },
});

const activeTerminal = () => Array.from(document.querySelectorAll('[data-testid^="terminal-"]'))
  .find((el) => el.getAttribute('data-active') === 'true')?.textContent ?? null;

const openJob = () => render(<MemoryRouter><ModalityServer agentId={AGENT} jobId={JOB} /></MemoryRouter>);

let teardownIndex: () => void = () => {};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  localStorage.clear();
  sessionStorage.clear();
  createdListeners.length = 0;
  closedListeners.length = 0;
  stubServer();
  useInstanceStore.getState().clearAll();
  teardownIndex = useInstanceStore.getState().setupListeners();
});
afterEach(() => {
  cleanup();
  teardownIndex();
  vi.unstubAllGlobals();
  delete (window as any).server;
});

describe('ModalityServer — a job reopened after its session was torn down', () => {
  beforeEach(() => {
    // The user chose this terminal in an earlier visit; the session is gone now.
    setJobTab(JOB, GONE_TERMINAL);
  });

  it('the reported sequence: blank on open, then lands on the terminal Resume creates', async () => {
    openJob();
    // The reaper tore the session down: the server has no instances for it.
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    expect(activeTerminal()).toBeNull();

    // Resume: the coder's terminal is created and announces itself. Before the
    // fix this tab appeared on the strip with nothing selecting it.
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-new') }); });
    expect(activeTerminal()).toBe('terminal-new');
  });

  it('lands on a live terminal straight away when the reply has one the saved choice is not', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-live')], coderTerminal: null }); });
    expect(activeTerminal()).toBe('terminal-live');
  });

  it('is a landing, not a follow: a second terminal does not steal the pane', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-new') }); });
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-newer', 99) }); });
    expect(activeTerminal()).toBe('terminal-new');
  });

  it('does not rewrite the remembered choice — the landing is programmatic', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-new') }); });
    expect(getJobTab(JOB, AGENT)).toBe(GONE_TERMINAL);
  });

  it('a saved choice that still exists is honoured, and later terminals leave it alone', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-other', 99), terminal(GONE_TERMINAL)], coderTerminal: null }); });
    expect(activeTerminal()).toBe(GONE_TERMINAL);
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-new') }); });
    expect(activeTerminal()).toBe(GONE_TERMINAL);
  });

  it('a saved choice created while the snapshot was in flight is alive, not gone', async () => {
    // The reply cannot name an instance created after the request went out;
    // the pane keeps such instances (reconcileInstances). Judging the saved
    // choice against the bare reply would call this one gone and blank the
    // pane with its tab sitting unselected on the strip.
    openJob();
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal(GONE_TERMINAL) }); });
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    expect(activeTerminal()).toBe(GONE_TERMINAL);
  });

  it('a terminal created in flight is a legal landing target when the saved choice really is gone', async () => {
    openJob();
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-inflight') }); });
    await act(async () => { releaseSnapshot({ instances: [], coderTerminal: null }); });
    expect(activeTerminal()).toBe('terminal-inflight');
  });
});

describe('ModalityServer — a job whose session is torn down while the pane is open', () => {
  it('lands on the terminal Resume creates after the last one closed under it', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-live')], coderTerminal: null }); });
    expect(activeTerminal()).toBe('terminal-live');

    // The reaper's tick (or End Session) closes the last terminal: nothing left.
    await act(async () => { emitClosed({ agentId: AGENT, instanceId: 'terminal-live' }); });
    expect(activeTerminal()).toBeNull();

    // Resume. Before the fix the landing had stayed disarmed from the first
    // landing, so this terminal was never selected.
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-new') }); });
    expect(activeTerminal()).toBe('terminal-new');
  });

  it('falls through to a remaining terminal instead of re-arming when one is left', async () => {
    openJob();
    await act(async () => { releaseSnapshot({ instances: [terminal('terminal-a', 99), terminal('terminal-b')], coderTerminal: null }); });
    expect(activeTerminal()).toBe('terminal-a');

    await act(async () => { emitClosed({ agentId: AGENT, instanceId: 'terminal-a' }); });
    expect(activeTerminal()).toBe('terminal-b');

    // Not blank, so not armed: a new terminal does not steal the pane.
    await act(async () => { emitCreated({ agentId: AGENT, instance: terminal('terminal-new') }); });
    expect(activeTerminal()).toBe('terminal-b');
  });
});

describe('ModalityServer — a job reopened on an instance-less tab that is not on the strip', () => {
  // Browser, Preview and SSH are addressed by a synthetic id, not an instance
  // (see isVirtualTabId), so the "is the saved choice gone" check used to
  // skip them outright. A Browser clicked in an earlier visit, restored when
  // no browser is open, selected a tab the strip does not have: the terminal
  // sat unselected beside it and the pane stayed blank until clicked.
  for (const kind of ['browser', 'preview', 'ssh', 'chat'] as const) {
    it(`lands on the terminal when the saved ${kind} tab has no surface`, async () => {
      setJobTab(JOB, `${AGENT}_${kind}`);
      openJob();
      await act(async () => { releaseSnapshot({ instances: [terminal('terminal-live')], coderTerminal: null }); });
      expect(activeTerminal()).toBe('terminal-live');
      // Programmatic: the remembered choice is left as the user made it.
      expect(getJobTab(JOB, AGENT)).toBe(`${AGENT}_${kind}`);
    });
  }

  it('drops a saved Browser when the job has no window open, landing on its terminal', async () => {
    jobWindowOpen = false;
    setJobTab(JOB, `${AGENT}_browser`);
    openJob();
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      releaseSnapshot({ instances: [terminal('terminal-live')], coderTerminal: null });
    });
    expect(activeTerminal()).toBe('terminal-live');
  });
});
