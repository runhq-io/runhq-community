// @vitest-environment jsdom
/**
 * A link a chat message WROTE, against the real stores and a real router.
 *
 * The bug this pins: every chat surface used to hand every href to
 * `target="_blank"`, so "here is the job I started" — a link to a page of
 * this very app — threw the reader into a second window with the chat they
 * were reading left behind in the first.
 */
import React from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import {
  configurePlatform,
  useConnectionStore,
  useJobStore,
  useProjectStore,
  useTabStore,
} from '@runhq/ui';
import { ChatMarkdown } from './ChatMarkdown';
import { useFilesOpenRequestStore } from '../files/filesOpenRequests';
import { buildTabPath } from '../../pages/serverPath';

const JOB = 'job_ExampleJob000006';
const SERVER = 'srv_1';
const PROJECT = 'proj_ExampleProj00003';
const JOB_PATH = `/server/${SERVER}/project/${PROJECT}/jobs/${JOB}`;
/** The page the reader is on — jsdom's origin is this app's origin here. */
const appUrl = (path: string) => `${window.location.origin}${path}`;

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function renderChat(markdown: string) {
  return render(
    <MemoryRouter initialEntries={['/start']}>
      <Routes>
        <Route path="*" element={<><ChatMarkdown authored="model">{markdown}</ChatMarkdown><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const link = (text: string) => screen.getByText(text).closest('a') as HTMLAnchorElement | null;

beforeAll(() => {
  const mem = new Map<string, string>();
  const storage = {
    get: async (k: string) => mem.get(k) ?? null,
    set: async (k: string, v: string) => { mem.set(k, v); },
    remove: async (k: string) => { mem.delete(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: true },
      env: { apiUrl: '', consoleUrl: '', isDev: true },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as never);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

beforeEach(() => {
  useConnectionStore.setState({ serverId: SERVER });
  useProjectStore.setState({
    projects: new Map([[PROJECT, { id: PROJECT, name: 'RunHQ Cloud + BE', serverId: SERVER } as never]]),
    selectedProjectId: null,
  });
  useJobStore.setState({ jobs: new Map([[JOB, { id: JOB, projectId: PROJECT, name: 'fix sync modal' } as never]]), selectedJobId: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('a link to a page of this app', () => {
  it('does not open a new window', () => {
    renderChat(`[the job](${appUrl(JOB_PATH)})`);
    expect(link('the job')!.getAttribute('target')).toBeNull();
  });

  it('selects the page it names, in this window, on a plain click', () => {
    renderChat(`[the job](${appUrl(JOB_PATH)})`);
    fireEvent.click(link('the job')!, { button: 0 });
    expect(screen.getByTestId('location').textContent).toBe(JOB_PATH);
    expect(useJobStore.getState().selectedJobId).toBe(JOB);
    expect(useProjectStore.getState().selectedProjectId).toBe(PROJECT);
    expect(useTabStore.getState().getLayout(PROJECT).selection).toEqual({ kind: 'tab', tab: 'jobs' });
  });

  it('reads a bare path the same way', () => {
    renderChat(`[the job](${JOB_PATH})`);
    fireEvent.click(link('the job')!, { button: 0 });
    expect(screen.getByTestId('location').textContent).toBe(JOB_PATH);
  });

  it('leaves a modified click to the browser, so ⌘-click still opens a tab', () => {
    renderChat(`[the job](${appUrl(JOB_PATH)})`);
    const anchor = link('the job')!;
    expect(anchor.getAttribute('href')).toBe(JOB_PATH);
    fireEvent.click(anchor, { button: 0, metaKey: true });
    expect(screen.getByTestId('location').textContent).toBe('/start');
  });

  it('goes to a page no surface names — a share link is still in-app', () => {
    renderChat('[the ticket](/task/0badf00d)');
    fireEvent.click(link('the ticket')!, { button: 0 });
    expect(screen.getByTestId('location').textContent).toBe('/task/0badf00d');
  });
});

describe('a link out of this app', () => {
  it('opens in a new tab', () => {
    renderChat('[the PR](https://github.com/runhq-io/runhq/pull/666)');
    const anchor = link('the PR')!;
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('href')).toBe('https://github.com/runhq-io/runhq/pull/666');
  });

  it('autolinks a bare URL the same way', () => {
    renderChat('see https://github.com/runhq-io/runhq/pull/666 for the diff');
    expect(link('https://github.com/runhq-io/runhq/pull/666')!.getAttribute('target')).toBe('_blank');
  });
});

describe('a link to a file on the workspace', () => {
  // The format Codex is told to write: "[app.py](/abs/path/app.py:12): plain
  // label, absolute target, with optional line number inside the target".
  const FILE = '/home/user/projects/app/src/services/ServerService.ts';

  it('opens the file in the project’s Files tab, not a page of the app', () => {
    // The reader is on a job of the project when they click it.
    window.history.replaceState(null, '', JOB_PATH);
    renderChat(`[ServerService.ts](${FILE}:161)`);
    fireEvent.click(screen.getByText('ServerService.ts'), { button: 0 });
    expect(screen.getByTestId('location').textContent).toBe(buildTabPath(SERVER, PROJECT, 'files'));
    expect(useFilesOpenRequestStore.getState().requests.get(PROJECT)).toMatchObject({ path: FILE, line: 161 });
  });
});
