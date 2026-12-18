// @vitest-environment jsdom
/**
 * Clickable things in chat, end to end against the real stores: an id written
 * in a message becomes a link to the thing, and clicking it lands on the
 * surface the app would have taken you to anyway.
 */
import React from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import {
  configurePlatform,
  useChannelStore,
  useConnectionStore,
  useJobStore,
  useProjectStore,
  useTabStore,
  useTodoStore,
} from '@runhq/ui';
import { ChatEntityProjectScope, linkChatEntities } from './ChatEntityLink';
import { ChatMarkdown } from './ChatMarkdown';

const JOB = 'job_ExampleJob000006';
const SERVER = 'srv_1';
const PROJECT = 'proj_ExampleProj00003';

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function renderChat(node: React.ReactNode, projectId: string | null = PROJECT) {
  return render(
    <MemoryRouter initialEntries={['/start']}>
      <Routes>
        <Route path="*" element={<><ChatEntityProjectScope projectId={projectId}>{node}</ChatEntityProjectScope><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const link = (text: string) => screen.getByText(text).closest('a') as HTMLAnchorElement | null;
/** Every link the chat rendered, by its text. */
const linkTexts = () => Array.from(document.querySelectorAll('[data-chat-entity-link]')).map((a) => a.textContent);

beforeAll(() => {
  // The stores' navigation actions persist through the platform adapters.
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
    selectedProjectId: PROJECT,
  });
  useChannelStore.setState({ channels: new Map([['ch_todo', { id: 'ch_todo', projectId: PROJECT } as never]]) });
  useJobStore.setState({ jobs: new Map([[JOB, { id: JOB, projectId: PROJECT, name: 'fix sync modal' } as never]]) });
  useTodoStore.setState({
    todos: new Map([['todo_1', {
      id: 'todo_1', channelId: 'ch_todo', title: 'Make things clickable',
      canonicalTaskId: 'e0000037-1111-2222-3333-444455556666', gitBranch: 'ticket-e0000037',
    } as never]]),
    todoIndex: null,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('entity links in a model-authored message', () => {
  it('links a job id written inside an inline code span', () => {
    renderChat(<ChatMarkdown authored="model">{`Opened it: \`${JOB}\` — the assigned job.`}</ChatMarkdown>);
    const anchor = link(JOB);
    expect(anchor).not.toBeNull();
    expect(anchor!.getAttribute('href')).toBe(`/server/${SERVER}/project/${PROJECT}/jobs/${JOB}`);
    expect(anchor!.getAttribute('title')).toBe('Open job “fix sync modal”');
  });

  it('navigates to the job in-app on a plain click, and selects it', () => {
    renderChat(<ChatMarkdown authored="model">{`See ${JOB}`}</ChatMarkdown>);
    fireEvent.click(link(JOB)!, { button: 0 });
    expect(screen.getByTestId('location').textContent).toBe(`/server/${SERVER}/project/${PROJECT}/jobs/${JOB}`);
    expect(useJobStore.getState().selectedJobId).toBe(JOB);
    expect(useProjectStore.getState().selectedProjectId).toBe(PROJECT);
    expect(useTabStore.getState().getLayout(PROJECT).selection).toEqual({ kind: 'tab', tab: 'jobs' });
  });

  it('leaves the browser to handle a ctrl/cmd-click', () => {
    renderChat(<ChatMarkdown authored="model">{`See ${JOB}`}</ChatMarkdown>);
    fireEvent.click(link(JOB)!, { button: 0, metaKey: true });
    expect(screen.getByTestId('location').textContent).toBe('/start');
  });

  it('links a ticket branch slug to the ticket it names', () => {
    renderChat(<ChatMarkdown authored="model">{'pushed to ticket-e0000037-tabs'}</ChatMarkdown>);
    const anchor = link('ticket-e0000037-tabs');
    expect(anchor!.getAttribute('title')).toBe('Open ticket “Make things clickable”');
    expect(anchor!.getAttribute('href')).toContain('todo=todo_1');
  });

  it('falls back to the share-link route for a ticket this workspace has not got', () => {
    useTodoStore.setState({ todos: new Map(), todoIndex: null });
    renderChat(<ChatMarkdown authored="model">{'pushed to ticket-0badf00d'}</ChatMarkdown>);
    expect(link('ticket-0badf00d')!.getAttribute('href')).toBe('/task/0badf00d');
  });

  it('links a pull request number to the project’s repo, in a new tab', () => {
    useProjectStore.setState({
      projects: new Map([[PROJECT, {
        id: PROJECT, name: 'RunHQ', serverId: SERVER,
        github: { repoOwner: 'runhq-io', repoName: 'runhq' },
      } as never]]),
    });
    renderChat(<ChatMarkdown authored="model">{'landed in PR #666'}</ChatMarkdown>);
    const anchor = link('#666');
    expect(anchor!.getAttribute('href')).toBe('https://github.com/runhq-io/runhq/pull/666');
    expect(anchor!.getAttribute('target')).toBe('_blank');
  });

  it('leaves a `#123` plain when the project has no repo behind it', () => {
    renderChat(<ChatMarkdown authored="model">{'see #666'}</ChatMarkdown>);
    expect(linkTexts()).toEqual([]);
    expect(screen.getByText('see #666')).toBeTruthy();
  });

  it('leaves an id nothing here answers to as plain text', () => {
    useJobStore.setState({ jobs: new Map() });
    renderChat(<ChatMarkdown authored="model">{`See ${JOB}`}</ChatMarkdown>);
    expect(linkTexts()).toEqual([]);
    expect(screen.getByText(`See ${JOB}`)).toBeTruthy();
  });

  it('never linkifies inside a fenced code block', () => {
    renderChat(<ChatMarkdown authored="model">{`\`\`\`\nconst id = '${JOB}';\n\`\`\``}</ChatMarkdown>);
    expect(document.querySelector('pre [data-chat-entity-link]')).toBeNull();
  });
});

describe('entity links in a person’s message', () => {
  it('links an id typed in plain text', () => {
    renderChat(<p>{linkChatEntities(`can you check ${JOB}`, 'm1')}</p>);
    expect(link(JOB)!.getAttribute('href')).toBe(`/server/${SERVER}/project/${PROJECT}/jobs/${JOB}`);
  });

  it('leaves text with nothing to link untouched', () => {
    renderChat(<p>{linkChatEntities('just a message', 'm1')}</p>);
    expect(screen.getByText('just a message')).toBeTruthy();
    expect(document.querySelector('[data-chat-entity-link]')).toBeNull();
  });
});
