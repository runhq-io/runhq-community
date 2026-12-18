// @vitest-environment jsdom
/**
 * Bug #1 reproduction gate — end-to-end client plumbing of `project.tabs`.
 *
 * Server side is already proven (server/src/services/projectTabsSerialization
 * .test.ts: the REAL ProjectService emits `tabs` as a parsed array that
 * survives the JSON wire). This test closes the loop on the CLIENT: it pushes
 * a server-shaped project payload (exactly what `GET /api/init`'s `tanks` /
 * `GET /api/tanks` return — `tabs` as a real array) through the REAL
 * `projectStore.hydrateProjects`, reads it back via the REAL store selector
 * `selectedProject` uses (`s.projects.get(id)`), and renders the REAL
 * `ProjectWorkspaceView` (REAL `resolveProjectTabs`). It asserts the
 * configured Preview/Browser/Terminal tabs reach `WorkspaceTabs`.
 *
 * No mock of the store, the serializer, or resolveProjectTabs. Only the leaf
 * `WorkspaceTabs` engine (channel/instance side-effects) is stubbed — the stub
 * records the `tabs` prop it receives so the plumbing contract is genuinely
 * asserted.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { Project, ProjectTabEntry } from '@runhq/server-protocol';
import { useProjectStore } from '@runhq/ui';
import { ProjectWorkspaceView } from './ProjectWorkspaceView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./ProjectHeaderBar', () => ({
  ProjectHeaderBar: () => <div>HEADER</div>,
}));
// Stub only the leaf engine; surface the tab types it actually receives so the
// "browser/terminal tabs reach the workspace" contract is really asserted.
vi.mock('./PreviewView', () => ({
  WorkspaceTabs: ({ tabs }: { tabs: ProjectTabEntry[] }) => (
    <div data-testid="ws-tab-types">{tabs.map((t) => t.type).join(',')}</div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectStore.getState().clearAll();
});

// Exactly the JSON shape the REAL server emits (proven by the server test):
// tabs is an array of ProjectTabEntry, not a JSON string, not omitted.
const SERVER_PAYLOAD: Project = {
  id: 'proj_app',
  serverId: 'srv',
  name: 'RunHQ',
  icon: null,
  color: null,
  startingFolder: '/home/user/projects/app',
  tabs: [
    { id: 'folder', type: 'folder' },
    { id: 'activity', type: 'activity' },
    { id: 'tab_browser', type: 'browser', name: 'App', url: 'http://localhost:5180' },
    { id: 'tab_term_1', type: 'terminal', name: 'Server', command: 'pnpm dev' },
    { id: 'tab_term_2', type: 'terminal', name: 'Logs', command: 'pnpm logs' },
  ] as ProjectTabEntry[],
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
};

describe('Bug #1 — project.tabs reaches ProjectWorkspaceView through the real store', () => {
  it('hydrateProjects → store.get → ProjectWorkspaceView renders the configured preview tabs', () => {
    // REAL store hydration with the REAL server payload.
    useProjectStore.getState().hydrateProjects([SERVER_PAYLOAD]);

    // REAL selector that ServerPage's `selectedProject` uses.
    const selected = useProjectStore.getState().projects.get('proj_app');
    expect(selected).toBeTruthy();
    expect(Array.isArray(selected!.tabs)).toBe(true);

    render(<ProjectWorkspaceView project={selected as Project} isAdmin />);

    const types = screen.getByTestId('ws-tab-types').textContent;
    // The bug was: only "folder,activity" (the resolveProjectTabs fallback).
    // Correct behavior: browser + both terminal tabs reach the workspace.
    // `activity` is stripped by the resolver and `folder` is filtered out for
    // display (the Preview tab shows browser/terminal previews only).
    expect(types).toBe('browser,terminal,terminal');
  });

  it('regression: a project with NO browser/terminal tabs renders an empty Preview', () => {
    const legacy: Project = { ...SERVER_PAYLOAD, id: 'proj_legacy', tabs: null };
    useProjectStore.getState().hydrateProjects([legacy]);
    const selected = useProjectStore.getState().projects.get('proj_legacy');
    render(<ProjectWorkspaceView project={selected as Project} isAdmin />);
    // Folder is no longer a preview tab, so the fallback strip is empty.
    expect(screen.getByTestId('ws-tab-types').textContent).toBe('');
  });
});
