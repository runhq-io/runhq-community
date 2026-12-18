// @vitest-environment jsdom
/**
 * Regression gate — the workspace "Preview" tab shows ONLY the project's
 * browser/terminal previews. The Folder and Repository intrinsics were removed
 * from this surface: Folder has its own dedicated Files tab and repository
 * access lives in the Commits / Pull Requests tabs and Project Settings →
 * GitHub.
 *
 * The folder entry is still persisted in `project.tabs` (mobile's workspace
 * pane uses it as its only file access), so this asserts it is filtered out for
 * DISPLAY — not dropped from the data.
 *
 * Renders the REAL ProjectWorkspaceView with the REAL WorkspaceTabs engine;
 * only the leaf panes + instance transport are stubbed.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { Project, ProjectTabEntry } from '@runhq/server-protocol';
import { ProjectWorkspaceView } from './ProjectWorkspaceView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./ProjectHeaderBar', () => ({
  ProjectHeaderBar: () => <div>HEADER</div>,
}));
vi.mock('./TerminalViewport', () => ({
  TerminalViewport: () => <div data-testid="term" />,
}));
vi.mock('./BrowserPane', () => ({
  BrowserPane: () => <div data-testid="browser" />,
}));

beforeEach(() => {
  (window as any).server = {
    instance: {
      getAll: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
      close: vi.fn().mockResolvedValue(undefined),
      onCreated: () => () => {},
      onClosed: () => () => {},
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).server;
});

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

const PROJECT: Project = {
  id: 'proj_x',
  serverId: 'srv',
  name: 'X',
  startingFolder: '/app/data/home/x',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  tabs: [
    { id: 'folder', type: 'folder' },
    { id: 'tab_browser', type: 'browser', name: 'App', url: 'http://localhost:5180' },
    { id: 'tab_term', type: 'terminal', name: 'Server', command: 'pnpm dev' },
  ] as ProjectTabEntry[],
};

describe('ProjectWorkspaceView — Preview excludes the Folder and Repository intrinsics', () => {
  it('renders the configured browser/terminal tabs but neither a Folder nor a Repository tab', async () => {
    const { container } = render(<ProjectWorkspaceView project={PROJECT} isAdmin />);
    await flush();

    // Configured previews are present.
    expect(container.textContent).toContain('App');
    expect(container.textContent).toContain('Server');

    // The removed intrinsics are not in the tab strip. (`tabFolder` is the i18n
    // key the mocked t() echoes; 'Repository' is the hardcoded repo label.)
    expect(container.textContent).not.toContain('tabFolder');
    expect(container.textContent).not.toContain('Repository');
  });

  it('a project with no browser/terminal previews renders an empty Preview (no Folder fallback)', async () => {
    const folderOnly: Project = { ...PROJECT, id: 'proj_empty', tabs: [{ id: 'folder', type: 'folder' }] };
    const { queryByText } = render(<ProjectWorkspaceView project={folderOnly} isAdmin />);
    await flush();
    // previewEmptyState is the i18n key the mocked t() echoes when there are no tabs.
    // The project workspace deep-links to Project Settings → Preview, so its
    // empty state is the project one with the Configure button (fe9536acf).
    expect(queryByText('previewEmptyStateProject')).not.toBeNull();
    expect(queryByText('previewEmptyStateConfigure')).not.toBeNull();
  });
});
