// @vitest-environment jsdom
/**
 * The queued panel's way to the queue settings.
 *
 * While a job is queued the tool pane explains the wait (JobQueuedPanel). The
 * CPU / memory thresholds that govern it live in Server settings › Agent
 * defaults, a section only owners and admins may open — so the pane offers a
 * "Change queue settings" button to exactly those readers, and the press has
 * to land on the queue block itself: the anchor URL, with the in-memory
 * settings tab cleared first (it wins over the URL section when the settings
 * page mounts, so a leftover tab would override the deep link).
 *
 * TerminalViewport is stubbed (xterm needs a canvas jsdom lacks); the server
 * bridge is stubbed to the handful of calls the pane makes on mount.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useAppStore, useConnectionStore, useInstanceStore, useJobStore, useServerStatusStore } from '@runhq/ui';
import type { Job } from '@runhq/ui';
import { buildServerSettingsAnchorPath, SERVER_SETTINGS_ANCHORS } from '../pages/serverPath';

vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => <div data-testid="terminal-viewport">{terminalId}</div>,
}));

const { ModalityServer } = await import('./ModalityServer');

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = ResizeObserverStub;

const SERVER_ID = 'srv_queue';
const JOB_ID = 'job_queued';
const AGENT_ID = 'agent_queued';
const BUTTON = 'Change queue settings';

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

const queuedJob = {
  id: JOB_ID,
  projectId: 'proj_1',
  name: 'when in click on sync',
  status: 'queued',
  statusSummary: 'Waiting for CPU to free up',
  queuedAt: Date.now() - 13 * 60_000,
  createdAt: Date.now() - 14 * 60_000,
} as unknown as Job;

/** Exposes the live location so a press can be seen to navigate. */
const LocationProbe: React.FC = () => {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search + location.hash}</div>;
};

function renderQueuedPane() {
  return render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}/project/proj_1/jobs/${JOB_ID}`]}>
      <ModalityServer agentId={AGENT_ID} jobId={JOB_ID} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

/** What the connection reports about the reader: `isOwner` is god-mode, else resolved permissions. */
function connectedAs(who: { isOwner: boolean; administrator: boolean }) {
  useConnectionStore.setState({
    serverId: SERVER_ID,
    isLocalDev: false,
    isOwner: who.isOwner,
    myPermissions: { administrator: who.administrator },
  } as never);
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as any;
  stubServer();
  useInstanceStore.getState().clearAll();
  useServerStatusStore.getState().applyServerInfo({ version: '0', serverId: SERVER_ID, features: {} } as never);
  useJobStore.setState({ jobs: new Map([[JOB_ID, queuedJob]]) } as never);
  useAppStore.getState().setServerSettingsTab(null);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).server;
});

describe('ModalityServer — a queued job offers the queue settings to those who may change them', () => {
  it('shows the panel with the button to the server owner', () => {
    connectedAs({ isOwner: true, administrator: false });
    renderQueuedPane();
    expect(screen.getByText('Waiting to start')).toBeTruthy();
    expect(screen.getByRole('button', { name: BUTTON })).toBeTruthy();
  });

  it('shows it to an administrator', () => {
    connectedAs({ isOwner: false, administrator: true });
    renderQueuedPane();
    expect(screen.getByRole('button', { name: BUTTON })).toBeTruthy();
  });

  it('shows the panel but no button to a member who could not change the settings', () => {
    connectedAs({ isOwner: false, administrator: false });
    renderQueuedPane();
    expect(screen.getByText('Waiting to start')).toBeTruthy();
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
  });

  it('lands the press on the queue block of Server settings › Jobs, with the in-memory settings tab cleared', () => {
    connectedAs({ isOwner: true, administrator: false });
    // A tab left over from an earlier programmatic hop must not override the deep link.
    useAppStore.getState().setServerSettingsTab('team' as never);
    renderQueuedPane();

    fireEvent.click(screen.getByRole('button', { name: BUTTON }));

    expect(screen.getByTestId('location').textContent)
      .toBe(buildServerSettingsAnchorPath(SERVER_ID, SERVER_SETTINGS_ANCHORS.jobQueue));
    expect(useAppStore.getState().serverSettingsTab).toBeNull();
  });
});
