// @vitest-environment jsdom
/**
 * Reproduction — "added a browser tab in Project Settings → Tabs, it said
 * 'Changes saved!', but the tab does not appear in the workspace tab bar."
 *
 * The hydrate path is already proven (ProjectWorkspaceView.tabsPlumbing). What
 * was NEVER exercised end-to-end is the SAVE round-trip into the REAL leaf:
 *
 *   projectStore.updateProject(id, { tabs:[browser, folder] })
 *     → window.server.projects.update  (faithful ProjectService stub:
 *        persists + returns `tabs` as a parsed array, like TankService)
 *     → store.projects.set(updated)
 *     → ServerPage's selector  s.projects.get(id)
 *     → ProjectWorkspaceView → REAL resolveProjectTabs
 *     → REAL WorkspaceTabs leaf  (only leaf panes / instance transport stubbed)
 *
 * Asserts the configured browser tab actually renders a chip in the strip
 * ("localhost:3000"). If the saved browser tab is dropped anywhere on this
 * path, the chip is absent — exactly the user-visible symptom.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { Project, ProjectTabEntry } from '@runhq/server-protocol';
import { useProjectStore } from '@runhq/ui';
import { ProjectWorkspaceView } from './ProjectWorkspaceView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./ProjectActivityScene', () => ({ ProjectActivityScene: () => <div>ACTIVITY</div> }));
vi.mock('./FilesChannelView', () => ({ FilesChannelView: () => <div>FOLDER</div> }));
vi.mock('./ProjectHeaderBar', () => ({ ProjectHeaderBar: () => <div>HEADER</div> }));
// REAL WorkspaceTabs — only its leaf panes + instance transport are stubbed.
vi.mock('./TerminalViewport', () => ({ TerminalViewport: () => <div data-testid="term" /> }));
vi.mock('./BrowserPane', () => ({ BrowserPane: () => <div data-testid="browser-pane" /> }));

// Faithful ProjectService.update: merge updates onto the row, `tabs` round-trips
// as a parsed array (server stringifies to a text column then JSON.parses on read).
let DB: Project;
beforeEach(() => {
  DB = {
    id: 'proj_x', serverId: 'srv', name: 'My Project', icon: null, color: null,
    startingFolder: '/app/data/home', tabs: [{ id: 'folder', type: 'folder' }],
    sortOrder: 0, createdAt: 0, updatedAt: 0,
  };
  (window as any).server = {
    projects: {
      update: vi.fn(async (_id: string, updates: Partial<Project>) => {
        const tabs = updates.tabs !== undefined
          ? (updates.tabs && updates.tabs.length
              ? (JSON.parse(JSON.stringify(updates.tabs)) as ProjectTabEntry[])
              : null)
          : DB.tabs;
        DB = { ...DB, ...updates, tabs, updatedAt: Date.now() };
        return DB;
      }),
    },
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
  useProjectStore.getState().clearAll();
  delete (window as any).server;
});

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

describe('saved browser tab appears in the workspace after the settings round-trip', () => {
  it('updateProject({tabs:[browser,folder]}) → workspace shows the browser chip', async () => {
    useProjectStore.getState().hydrateProjects([DB]);
    useProjectStore.getState().selectProject('proj_x');

    // Exactly what ProjectSettingsPage.handleSave sends after "Add browser".
    await act(async () => {
      await useProjectStore.getState().updateProject('proj_x', {
        name: 'My Project',
        startingFolder: '/app/data/home',
        tabs: [
          { id: 'b1', type: 'browser', name: 'Local', url: 'http://localhost:3000' },
          { id: 'folder', type: 'folder' },
        ] as ProjectTabEntry[],
      });
    });

    // The REAL selector ServerPage's `selectedProject` uses.
    const selected = useProjectStore.getState().projects.get('proj_x') as Project;
    render(<ProjectWorkspaceView project={selected} isAdmin />);
    await flush();

    // Chip is labelled by `name` when set, else the url hostname.
    expect(screen.queryByText('Local')).not.toBeNull();
  });
});
