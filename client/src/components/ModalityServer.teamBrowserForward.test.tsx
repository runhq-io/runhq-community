// @vitest-environment jsdom
/**
 * The job's page beside its chat: the chat drives the browser, so on a wide screen the page sits
 * to the right of it rather than behind a tab. A job opens the team browser only when it meets something it cannot do
 * on its own, so the page unfolds the moment the job starts using it, and again when the job waits for a person there
 * (a sign-in, a code, a team member's OK), even after the person folded it away. A job with a page open opens with it
 * beside the chat; one that only used the browser earlier keeps the button, folded.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, JobBrowser } from '@runhq/server-protocol';
import { useAuthStore, useInstanceStore, useJobStore } from '@runhq/ui';

vi.mock('./TerminalViewport', () => ({ TerminalViewport: ({ terminalId }: { terminalId: string }) => <div data-testid={`terminal-${terminalId}`} /> }));
vi.mock('./remoteBrowser/RemoteBrowserPane', () => ({
  RemoteBrowserPane: () => <div data-testid="browser-pane" />,
  BrowserTabLabel: () => <span>Browser</span>,
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

let releaseSnapshot: (reply: { instances: unknown[]; coderTerminal: unknown }) => void = () => {};
let browser: JobBrowser;
const stepListeners: Array<(d: { jobId: string }) => void> = [];

const team = (over: Partial<NonNullable<JobBrowser['team']>> = {}) => ({ tabs: [], approval: null, asking: null, ...over }) as unknown as NonNullable<JobBrowser['team']>;
const view = (t: NonNullable<JobBrowser['team']>): JobBrowser => ({ browser: null, unavailable: null, drive: null, steps: 0, team: t }) as unknown as JobBrowser;

function stubServer() {
  const never = () => () => {};
  (window as any).server = {
    instance: {
      getSnapshot: vi.fn(() => new Promise((resolve) => { releaseSnapshot = resolve; })),
      onCreated: vi.fn(never), onClosed: vi.fn(never), onStateChanged: vi.fn(never), create: vi.fn(),
    },
    connection: { onConnected: vi.fn(never) },
    ssh: { getStatus: vi.fn(async () => ({ connected: false })), onConnected: vi.fn(never), onDisconnected: vi.fn(never), onActivity: vi.fn(never) },
    remoteBrowser: {
      forJob: vi.fn(async () => browser),
      steps: vi.fn(async () => []),
      onStep: vi.fn((fn: (d: { jobId: string }) => void) => { stepListeners.push(fn); return () => {}; }),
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

async function openJob(jobId = JOB) {
  useJobStore.setState({ jobs: new Map([[jobId, { id: jobId, serverId: 'srv_1', browserOf: null, status: 'running' } as unknown as Job]]) } as never);
  render(<MemoryRouter><ModalityServer agentId={AGENT} jobId={jobId} /></MemoryRouter>);
  await act(async () => { releaseSnapshot({ instances: [terminal], coderTerminal: null }); });
}

/** The job did something in its browser: the pane reads it again. */
async function jobStep(next: JobBrowser) {
  browser = next;
  await act(async () => { for (const fn of stepListeners) fn({ jobId: JOB }); });
}

/** Whether the page is shown beside the chat (null: the job has no browser to show, not even its button). The pane is
 * the `browser-pane` stub mocked above. */
const browserInFront = () => {
  if (document.querySelector('[data-testid="browser-pane"]')) return true;
  return document.querySelector('[data-testid="job-browser-toggle"]') ? false : null;
};
const toggle = () => act(async () => { (document.querySelector('[data-testid="job-browser-toggle"]') as HTMLButtonElement).click(); });

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false }), { status: 404, headers: { 'content-type': 'application/json' } })));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  localStorage.clear();
  sessionStorage.clear();
  stepListeners.length = 0;
  stubServer();
  useAuthStore.setState({ user: { id: 'u_me' } } as never);
  useInstanceStore.getState().clearAll();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).server;
});

describe('ModalityServer — the job’s page beside its chat', () => {
  it('stays away until the job uses the browser, then comes forward beside the terminal', async () => {
    browser = view(team());
    await openJob();
    expect(browserInFront()).toBeNull();
    await jobStep(view(team({ tabs: [{ id: 1, title: 'Log in', url: 'https://business.facebook.com/' }] } as never)));
    expect(browserInFront()).toBe(true);
    // Beside the chat, not instead of it: the terminal stays the selected tool.
    expect(document.querySelector('[data-testid="terminal-terminal-1"]')!.parentElement!.className).not.toContain('invisible');
  });

  it('folds away on its button, and comes back when the job waits for someone at the page', async () => {
    browser = view(team({ tabs: [{ id: 1, title: 'Ad accounts', url: 'https://business.facebook.com/' }] } as never));
    await openJob();
    expect(browserInFront()).toBe(true);
    await toggle();
    expect(browserInFront()).toBe(false);
    // Another step that needs no one keeps the person's fold.
    await jobStep(view(team({ tabs: [{ id: 1, title: 'Campaigns', url: 'https://business.facebook.com/' }] } as never)));
    expect(browserInFront()).toBe(false);
    await jobStep(view(team({ tabs: [{ id: 1, title: 'Log in', url: 'https://business.facebook.com/' }], asking: 'Sign in to Meta Ads in the team browser' } as never)));
    expect(browserInFront()).toBe(true);
  });

  it('a job whose pages are all closed opens folded, its button there to look', async () => {
    browser = { ...view(team()), steps: 4 } as JobBrowser;
    await openJob();
    expect(browserInFront()).toBe(false);
    await toggle();
    expect(browserInFront()).toBe(true);
  });

  it('the person’s own open or fold of it stays when they switch to another job and come back', async () => {
    // A job whose pages are closed: opened by hand to look.
    browser = { ...view(team()), steps: 4 } as JobBrowser;
    await openJob('job_fold_1');
    await toggle();
    expect(browserInFront()).toBe(true);
    // Another job, then back (the job pane mounts again).
    cleanup();
    await openJob('job_fold_1');
    expect(browserInFront()).toBe(true);
    // Folded by hand while the job has a page: still folded after a switch.
    cleanup();
    browser = view(team({ tabs: [{ id: 1, title: 'Ad accounts', url: 'https://business.facebook.com/' }] } as never));
    await openJob('job_fold_2');
    expect(browserInFront()).toBe(true);
    await toggle();
    expect(browserInFront()).toBe(false);
    cleanup();
    await openJob('job_fold_2');
    expect(browserInFront()).toBe(false);
  });

  it('a job waiting for a person in it now opens with it beside the chat', async () => {
    browser = view(team({ tabs: [{ id: 1, title: 'Generate token', url: 'https://business.facebook.com/' }], approval: { id: 'a1', action: 'Click “Generate token”' } } as never));
    await openJob();
    expect(browserInFront()).toBe(true);
  });
});

/**
 * On a phone the page and the chat cannot sit side by side: the page is the job's Browser tab, rendered by the phone
 * layout's own content stack, and it comes forward as that tab.
 */
describe('ModalityServer — the job’s page on a phone', () => {
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({ matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  });

  /** The pane's wrapper in the phone stack: shown, hidden behind another tab, or not there (null). */
  const tabShown = () => {
    const pane = document.querySelector('[data-testid="browser-pane"]');
    return pane ? !pane.parentElement!.className.includes('hidden') : null;
  };
  const browserTab = () => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Browser') ?? null;

  it('is a Browser tab that renders the page, comes forward when the job uses it, and steps back for the terminal', async () => {
    browser = view(team());
    await openJob();
    expect(browserTab()).toBeNull();
    expect(tabShown()).toBeNull();
    await jobStep(view(team({ tabs: [{ id: 1, title: 'Log in', url: 'https://business.facebook.com/' }] } as never)));
    // A tab on the strip, not the wide screen's fold button.
    expect(browserTab()).not.toBeNull();
    expect(document.querySelector('[data-testid="job-browser-toggle"]')).toBeNull();
    expect(tabShown()).toBe(true);
    const terminalTab = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('terminal-1'))!;
    await act(async () => { terminalTab.click(); });
    expect(tabShown()).toBe(false);
    await act(async () => { browserTab()!.click(); });
    expect(tabShown()).toBe(true);
  });
});
