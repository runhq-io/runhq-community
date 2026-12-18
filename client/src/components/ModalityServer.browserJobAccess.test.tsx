// @vitest-environment jsdom
/**
 * A job that uses another member's own browser: its panes are the team's to read and that
 * member's alone to instruct, so for everyone else they are read-only (JobAccessContext: no terminal input, no
 * composer, no live screen). Its member, and every other job, get them as usual.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job } from '@runhq/server-protocol';
import { useAuthStore, useInstanceStore, useJobStore, useUserDirectoryStore } from '@runhq/ui';
import { useJobAccess } from './remoteBrowser/jobAccess';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => {
    const access = useJobAccess();
    return <div data-testid={`terminal-${terminalId}`} data-readonly={String(access.readOnly)} data-member={access.memberName ?? ''} />;
  },
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

type CreatedEvent = { agentId: string; instance: unknown };
type ClosedEvent = { agentId: string; instanceId: string };
let releaseSnapshot: (reply: { instances: unknown[]; coderTerminal: unknown }) => void = () => {};
const createdListeners: Array<(e: CreatedEvent) => void> = [];
const closedListeners: Array<(e: ClosedEvent) => void> = [];
const jobWindowOpen = false;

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

const AGENT = 'agent_1';
const JOB = 'job_1';
const terminal = { instanceId: 'terminal-1', modalityType: 'terminal' as const, label: 'terminal-1', createdAt: 1, lastActivityAt: 1, state: { isRunning: true } };

async function openJob(browserOf: string | null) {
  useJobStore.setState({ jobs: new Map([[JOB, { id: JOB, serverId: 'srv_1', browserOf, status: 'running' } as unknown as Job]]) } as never);
  render(<MemoryRouter><ModalityServer agentId={AGENT} jobId={JOB} /></MemoryRouter>);
  await act(async () => { releaseSnapshot({ instances: [terminal], coderTerminal: null }); });
  return document.querySelector('[data-testid="terminal-terminal-1"]')!;
}

let teardownIndex: () => void = () => {};
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false }), { status: 404, headers: { 'content-type': 'application/json' } })));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  localStorage.clear();
  sessionStorage.clear();
  createdListeners.length = 0;
  closedListeners.length = 0;
  stubServer();
  useAuthStore.setState({ user: { id: 'u_me' } } as never);
  useUserDirectoryStore.setState({ byServer: new Map([['srv_1', new Map([['u_charlie', { id: 'u_charlie', name: 'Charlie' }]])]]) } as never);
  useInstanceStore.getState().clearAll();
  teardownIndex = useInstanceStore.getState().setupListeners();
});
afterEach(() => {
  cleanup();
  teardownIndex();
  vi.unstubAllGlobals();
  delete (window as any).server;
});

describe('ModalityServer — a job that uses a member’s own browser', () => {
  it('another member’s: its panes, read-only, naming whose it is', async () => {
    const pane = await openJob('u_charlie');
    expect(pane.getAttribute('data-readonly')).toBe('true');
    expect(pane.getAttribute('data-member')).toBe('Charlie');
    expect(document.querySelector('[data-testid="private-job-notice"]')).toBeNull();
  });

  it('its member’s own: the panes as usual', async () => {
    const pane = await openJob('u_me');
    expect(pane.getAttribute('data-readonly')).toBe('false');
  });

  it('a job with no browser: the panes as usual', async () => {
    const pane = await openJob(null);
    expect(pane.getAttribute('data-readonly')).toBe('false');
  });
});
