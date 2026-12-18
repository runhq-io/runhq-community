// @vitest-environment jsdom
/**
 * Root-cause gate — the project workspace's tab CONTENT region must not
 * collapse to zero height.
 *
 * Regression (reproduced against a live server): folder, browser AND terminal tabs all rendered blank even
 * though the server returned everything correctly — `/api/files/list` 200 with
 * real data, `/api/agents/ch_695767…/instances` 200 with `terminal-24`, the
 * filesystem populated, owner id resolved correctly. The data always arrived;
 * it was being painted into a zero-height box.
 *
 * Cause: `WorkspaceTabs` returns a flex-layout *fragment* — a `shrink-0` tab
 * bar followed by a `flex-1 min-h-0` content area whose children are all
 * `absolute inset-0`. Those flex classes only do anything if the element that
 * directly parents the fragment is a flex column. The channel-backed
 * `PreviewView` satisfies this (`<div className="h-full flex flex-col">`, per
 * its own doc comment). `ProjectWorkspaceView` wrapped `WorkspaceTabs` in a
 * plain `<div className="flex-1 min-h-0">` (no `flex flex-col`), so `flex-1`
 * was inert, the content `<div>` had only absolutely-positioned children, and
 * it collapsed to height:0 → every pane invisible.
 *
 * This renders the REAL ProjectWorkspaceView with the REAL WorkspaceTabs
 * (only leaf panes / instance transport stubbed) and asserts the invariant
 * that makes the bug impossible: the element directly parenting the
 * WorkspaceTabs fragment is a flex column. jsdom does not compute flex
 * layout, so this asserts the structural contract (the same one the working
 * PreviewView path satisfies) rather than a measured pixel height.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { Project, ProjectTabEntry } from '@runhq/server-protocol';
import { ProjectWorkspaceView } from './ProjectWorkspaceView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./ProjectActivityScene', () => ({
  ProjectActivityScene: () => <div>ACTIVITY</div>,
}));
vi.mock('./FilesChannelView', () => ({
  FilesChannelView: () => <div>FOLDER</div>,
}));
vi.mock('./ProjectHeaderBar', () => ({
  ProjectHeaderBar: () => <div>HEADER</div>,
}));
vi.mock('./TerminalViewport', () => ({
  TerminalViewport: () => <div>TERM</div>,
}));
vi.mock('./BrowserPane', () => ({
  BrowserPane: () => <div>BROWSER</div>,
}));

// Leaf instance transport — WorkspaceTabs' bootstrap effect needs these to
// exist; behaviour is irrelevant to the layout contract under test.
beforeEach(() => {
  (window as any).server = {
    instance: {
      getAll: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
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

const PROJECT: Project = {
  id: 'proj_app',
  serverId: 'srv',
  name: 'RunHQ',
  startingFolder: '/home/user/projects/app',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  tabs: [
    { id: 'folder', type: 'folder' },
    { id: 'activity', type: 'activity' },
    { id: 'tab_browser', type: 'browser', name: 'App', url: 'http://localhost:5180' },
    { id: 'tab_term', type: 'terminal', name: 'Server', command: 'pnpm dev' },
  ] as ProjectTabEntry[],
} as Project;

describe('ProjectWorkspaceView — WorkspaceTabs content region cannot collapse', () => {
  it('the element directly parenting the WorkspaceTabs fragment is a flex column', () => {
    const { container } = render(<ProjectWorkspaceView project={PROJECT} isAdmin />);

    // WorkspaceTabs' fragment's first child is the tab bar (unique class
    // `overflow-x-auto`). Its parentElement is ProjectWorkspaceView's wrapper
    // around <WorkspaceTabs/> — the element whose flex context the fragment's
    // `shrink-0` + `flex-1` children depend on.
    const tabBar = container.querySelector('.overflow-x-auto');
    expect(tabBar, 'WorkspaceTabs sub-header tab bar should render').toBeTruthy();

    const wrapper = tabBar!.parentElement!;
    // The content sibling (`flex-1 min-h-0 relative`) and the tab bar must be
    // siblings under this same wrapper — sanity-check we found the right node.
    expect(wrapper.querySelector('.relative.flex-1, .flex-1.relative')).toBeTruthy();

    // The bug: wrapper was `flex-1 min-h-0` (no flex column) → `flex-1` on the
    // content child is inert → 0-height content → all panes blank.
    expect(
      wrapper.classList.contains('flex'),
      `wrapper must be display:flex (was "${wrapper.className}")`,
    ).toBe(true);
    expect(
      wrapper.classList.contains('flex-col'),
      `wrapper must be flex-direction:column (was "${wrapper.className}")`,
    ).toBe(true);
  });
});
