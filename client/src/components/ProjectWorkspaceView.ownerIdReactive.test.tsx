// @vitest-environment jsdom
/**
 * Reactivity gate — `ProjectWorkspaceView` must derive `ownerId` from a
 * REACTIVE subscription to `useChannelStore`, not a one-shot imperative
 * `getState()` read.
 *
 * Regression: the project's files channel hydrates into the channel
 * store AFTER ProjectWorkspaceView's first render. The old code computed
 * `const ownerId = findProjectFilesChannelId(project.id) || project.id` in the
 * render body — a non-reactive call. The component never re-rendered on
 * channel hydration, so `ownerId` stayed `project.id` forever, every
 * `WorkspaceTabs` instance call hit a non-existent agent, and the
 * terminal/browser/file tabs hung ("Connecting to terminal…").
 *
 * This test renders the REAL ProjectWorkspaceView with the REAL channel store,
 * stubbing only the leaf WorkspaceTabs (records the `ownerId` prop) and the
 * intrinsic panes. It asserts:
 *   1. Empty channels  → ownerId === project.id (fallback).
 *   2. hydrateChannels(files channel for this project) → ownerId flips to the
 *      files-channel id WITHOUT a prop change / remount (proves reactivity).
 *   3. A channel for a DIFFERENT project does not change ownerId.
 *
 * Step 2 is the real gate: a non-reactive implementation passes step 1 but
 * FAILS step 2 (ownerId never updates).
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { Channel, Project } from '@runhq/server-protocol';
import { useChannelStore } from '@runhq/ui';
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
// Stub the leaf engine; record every `ownerId` it is rendered with so we can
// prove the value flips on channel hydration without a remount/prop change.
const ownerIds: string[] = [];
vi.mock('./PreviewView', () => ({
  WorkspaceTabs: ({ ownerId }: { ownerId: string }) => {
    ownerIds.push(ownerId);
    return <div data-testid="ws" data-owner={ownerId} />;
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useChannelStore.getState().hydrateChannels([]);
  ownerIds.length = 0;
});

const PROJECT: Project = {
  id: 'proj_X',
  serverId: 'srv',
  name: 'X',
  startingFolder: '/app/data/home/x',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  tabs: [
    { id: 'folder', type: 'folder' },
    { id: 'activity', type: 'activity' },
  ],
} as Project;

const filesChannel = (id: string, projectId: string): Channel =>
  ({
    id,
    serverId: 'srv',
    name: 'files',
    type: 'files',
    projectId,
  } as unknown as Channel);

describe('ProjectWorkspaceView — ownerId is reactive to channel hydration', () => {
  it('falls back to project.id while channels are empty', () => {
    useChannelStore.getState().hydrateChannels([]);
    const { getByTestId } = render(<ProjectWorkspaceView project={PROJECT} isAdmin />);
    expect(getByTestId('ws').getAttribute('data-owner')).toBe('proj_X');
  });

  it('flips ownerId to the files-channel id when it hydrates AFTER first render (no remount/prop change)', () => {
    useChannelStore.getState().hydrateChannels([]);
    const { getByTestId } = render(<ProjectWorkspaceView project={PROJECT} isAdmin />);
    // First render: fallback.
    expect(getByTestId('ws').getAttribute('data-owner')).toBe('proj_X');

    // Files channel hydrates LATER — no prop/remount of ProjectWorkspaceView.
    act(() => {
      useChannelStore.getState().hydrateChannels([filesChannel('ch_files', 'proj_X')]);
    });

    // Reactive subscription must have re-rendered with the new ownerId.
    expect(getByTestId('ws').getAttribute('data-owner')).toBe('ch_files');
    expect(ownerIds).toEqual(['proj_X', 'ch_files']);
  });

  it('regression: a channel for a DIFFERENT project does not change ownerId', () => {
    useChannelStore.getState().hydrateChannels([]);
    const { getByTestId } = render(<ProjectWorkspaceView project={PROJECT} isAdmin />);
    act(() => {
      useChannelStore.getState().hydrateChannels([filesChannel('ch_other', 'proj_OTHER')]);
    });
    expect(getByTestId('ws').getAttribute('data-owner')).toBe('proj_X');
  });
});
