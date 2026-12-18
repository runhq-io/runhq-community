// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import type { Job, Project } from '@runhq/server-protocol';
import { useJobStore, useProjectStore } from '@runhq/ui';
import { ServerProjectsSection } from './ServerProjectsSection';

// Resolve translations to their default values so assertions read naturally
// (the component always passes a sensible English default as the 2nd arg),
// interpolating `{{placeholders}}` the way real i18next does.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, arg?: unknown, opts?: Record<string, unknown>) => {
      if (typeof arg === 'string') {
        return arg.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts?.[name] ?? ''));
      }
      // Keys the shared DeleteProjectModal renders (it passes no defaults).
      if (k === 'deleteProject') return 'Delete Project';
      if (k === 'deleteConfirmation') return `Delete "${(arg as { name: string })?.name}"?`;
      if (k === 'cancel') return 'Cancel';
      if (k === 'close') return 'Close';
      if (k === 'deleting') return 'Deleting...';
      return k;
    },
  }),
  Trans: ({ values }: { values?: { name?: string } }) => (
    <span>To confirm, type {values?.name} below:</span>
  ),
}));

function makeProject(id: string, name: string, extra: Partial<Project> = {}): Project {
  return {
    id,
    serverId: 's1',
    name,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  } as Project;
}

function makeJob(id: string, projectId: string, status: Job['status']): Job {
  return {
    id,
    serverId: 's1',
    projectId,
    agentId: null,
    status,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  } as Job;
}

/**
 * jsdom has no matchMedia; useIsMobile subscribes to one on mount. The two
 * shells route into a project differently (desktop through the tab router,
 * mobile through its single-selection path), so tests choose the viewport.
 */
function setViewport(mobile: boolean) {
  (window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (q: string) => ({
    matches: mobile, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
}

// Rendered under a /server/:serverId route so useParams() resolves a server —
// opening a project navigates, and the probe records where to.
let currentPath = '';
function LocationProbe() {
  currentPath = useLocation().pathname;
  return null;
}
function renderSection(isOwnerOrAdmin = true) {
  return render(
    <MemoryRouter initialEntries={['/server/s1/settings']}>
      <LocationProbe />
      <Routes>
        <Route path="/server/:serverId/*" element={<ServerProjectsSection isOwnerOrAdmin={isOwnerOrAdmin} />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** jsdom's DragEvent carries no dataTransfer; a real dragstart always does. */
function dragPayload() {
  return { dataTransfer: { effectAllowed: '', setData: vi.fn(), getData: () => '' } };
}

/** Ids in the order they are rendered, read off the per-row reorder handles. */
function renderedOrder(): string[] {
  return screen.getAllByTitle('Drag to reorder, or press ↑/↓')
    .map((el) => el.getAttribute('aria-describedby')!.replace('project-position-', ''));
}

let updateSpy: ReturnType<typeof vi.fn>;
let deleteSpy: ReturnType<typeof vi.fn>;
let reorderSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  currentPath = '';
  setViewport(false);
  updateSpy = vi.fn().mockResolvedValue(undefined);
  deleteSpy = vi.fn().mockResolvedValue(undefined);
  reorderSpy = vi.fn().mockResolvedValue(undefined);
  useJobStore.setState({ jobs: new Map() });
  useProjectStore.setState({
    projects: new Map([
      ['a', makeProject('a', 'Alpha', { startingFolder: '/app/data/home/alpha' })],
      ['b', makeProject('b', 'Bravo', { sortOrder: 1 })],
    ]),
    selectedProjectId: null,
    projectVisits: {},
    updateProject: updateSpy as unknown as (id: string, updates: Partial<Project>) => Promise<void>,
    deleteProject: deleteSpy as unknown as (id: string, confirmName: string) => Promise<void>,
    reorder: reorderSpy as unknown as (projectIds: string[]) => Promise<void>,
  });
});

describe('ServerProjectsSection', () => {
  it('lists every project with its folder', () => {
    renderSection();
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Bravo')).toBeTruthy();
    expect(screen.getByText('/app/data/home/alpha')).toBeTruthy();
  });

  it('shows create / rename / delete affordances for admins', () => {
    renderSection();
    expect(screen.getByRole('button', { name: 'New Project' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Rename' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(2);
  });

  it('hides all mutation affordances for non-admins', () => {
    renderSection(false);
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Project' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    // Reordering is persisted behind the manage_project permission.
    expect(screen.queryByRole('button', { name: 'Reorder Alpha' })).toBeNull();
  });

  it('renames a project on Enter', () => {
    renderSection();
    fireEvent.click(screen.getAllByRole('button', { name: 'Rename' })[0]);
    const input = screen.getByDisplayValue('Alpha');
    fireEvent.change(input, { target: { value: 'Alpha Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateSpy).toHaveBeenCalledWith('a', { name: 'Alpha Renamed' });
  });

  it('does not persist an unchanged or empty rename', () => {
    renderSection();
    fireEvent.click(screen.getAllByRole('button', { name: 'Rename' })[0]);
    const input = screen.getByDisplayValue('Alpha');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('deletes only after the project name is typed to confirm', async () => {
    renderSection();
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);

    // The trash icon opens the type-the-name modal — it must not delete on its own.
    expect(deleteSpy).not.toHaveBeenCalled();
    const confirmBtn = screen.getByRole('button', { name: /Delete Project/i }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Alpha' } });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('a', 'Alpha'));
  });

  it('does not delete when the typed name belongs to a different project', () => {
    renderSection();
    // Open the confirm for Alpha, then type Bravo's name.
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Bravo' } });

    const confirmBtn = screen.getByRole('button', { name: /Delete Project/i }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.click(confirmBtn);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('cancels the delete without touching the project', () => {
    renderSection();
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Project name')).toBeNull();
  });

  it('shows live active-job counts derived from the job store', () => {
    useJobStore.setState({
      jobs: new Map([
        ['j1', makeJob('j1', 'a', 'working')],
        ['j2', makeJob('j2', 'a', 'idle')],
        ['j3', makeJob('j3', 'a', 'completed')], // completed jobs are not "active"
        ['j4', makeJob('j4', 'b', 'completed')],
      ]),
    });
    renderSection();
    expect(screen.getByTestId('project-working-jobs-a').parentElement!.textContent).toBe('2 active (1 working)');
    const bravoRow = screen.getByText('Bravo').parentElement as HTMLElement;
    expect(within(bravoRow).getByText('0 active')).toBeTruthy();
  });

  it('shows how many of each project\'s jobs are working right now', () => {
    useJobStore.setState({
      jobs: new Map([
        ['j1', makeJob('j1', 'a', 'working')],
        ['j2', makeJob('j2', 'a', 'running')],
        ['j3', makeJob('j3', 'a', 'idle')], // standing still: not working
        ['j4', makeJob('j4', 'a', 'completed')],
        ['j5', { ...makeJob('j5', 'a', 'working'), archivedAt: 1 } as Job], // off the board
        ['j6', makeJob('j6', 'b', 'idle')],
      ]),
    });
    renderSection();
    expect(screen.getByTestId('project-working-jobs-a').textContent).toBe(' (2 working)');
    // Nothing working: no count at all, not "0".
    expect(screen.queryByTestId('project-working-jobs-b')).toBeNull();
  });

  it('renders an empty state when there are no projects', () => {
    useProjectStore.setState({ projects: new Map() });
    renderSection();
    expect(screen.getByText('No projects yet.')).toBeTruthy();
  });

  describe('opening a project', () => {
    it('leaves settings for the project when a row is clicked', async () => {
      renderSection();
      fireEvent.click(screen.getByText('Alpha'));
      // The desktop tab router picks the project's remembered tab, so the
      // trailing segment is its call — what matters is that settings is left
      // for the project the user clicked.
      await waitFor(() => expect(currentPath).toMatch(/^\/server\/s1\/project\/a\//));
      expect(useProjectStore.getState().selectedProjectId).toBe('a');
    });

    it('uses the mobile shell\'s tab-less project path on mobile', async () => {
      setViewport(true);
      renderSection();
      fireEvent.click(screen.getByText('Alpha'));
      // Selecting alone would strand the user here: mobile's store→URL sync
      // deliberately parks on the settings pathname.
      await waitFor(() => expect(currentPath).toBe('/server/s1/project/a'));
      expect(useProjectStore.getState().selectedProjectId).toBe('a');
    });

    it('offers the row to non-admins too — viewing is not an admin action', async () => {
      renderSection(false);
      fireEvent.click(screen.getByText('Bravo'));
      await waitFor(() => expect(currentPath).toMatch(/^\/server\/s1\/project\/b\//));
    });
  });

  describe('reordering', () => {
    it('persists the new order when a row is dragged onto another', () => {
      renderSection();
      const [alphaHandle, bravoHandle] = screen.getAllByTitle('Drag to reorder, or press ↑/↓');
      const alphaRow = alphaHandle.closest('[draggable]')!;
      const bravoRow = bravoHandle.closest('[draggable]')!;

      fireEvent.dragStart(alphaRow, dragPayload());
      fireEvent.dragEnter(bravoRow, dragPayload());
      // The list shuffles live under the cursor, before anything is persisted.
      expect(renderedOrder()).toEqual(['b', 'a']);
      expect(reorderSpy).not.toHaveBeenCalled();

      fireEvent.dragEnd(alphaRow);
      expect(reorderSpy).toHaveBeenCalledWith(['b', 'a']);
    });

    // A release ON a row is a drop, whatever effect the browser then reports
    // on dragend (Safari says 'none'); a release elsewhere, or Escape, with
    // that same 'none' is a cancel.
    it('keeps a reorder dropped on a row even when the browser reports no drop effect, and cancels one that never landed', () => {
      renderSection();
      const [alphaHandle, bravoHandle] = screen.getAllByTitle('Drag to reorder, or press ↑/↓');
      const alphaRow = alphaHandle.closest('[draggable]')!;
      const bravoRow = bravoHandle.closest('[draggable]')!;
      const none = { dataTransfer: { dropEffect: 'none' } };

      fireEvent.dragStart(alphaRow, dragPayload());
      fireEvent.dragEnter(bravoRow, dragPayload());
      fireEvent.dragEnd(alphaRow, none);
      expect(reorderSpy).not.toHaveBeenCalled();
      expect(renderedOrder()).toEqual(['a', 'b']);

      fireEvent.dragStart(alphaRow, dragPayload());
      fireEvent.dragEnter(bravoRow, dragPayload());
      fireEvent.drop(bravoRow, dragPayload());
      fireEvent.dragEnd(alphaRow, none);
      expect(reorderSpy).toHaveBeenCalledWith(['b', 'a']);
    });

    it('does not persist a drag that ends where it started', () => {
      renderSection();
      const alphaRow = screen.getAllByTitle('Drag to reorder, or press ↑/↓')[0].closest('[draggable]')!;
      fireEvent.dragStart(alphaRow, dragPayload());
      fireEvent.dragEnd(alphaRow);
      expect(reorderSpy).not.toHaveBeenCalled();
    });

    it('moves a project with the arrow keys — drag events never reach keyboard or touch', () => {
      renderSection();
      fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Alpha' }), { key: 'ArrowDown' });
      expect(reorderSpy).toHaveBeenCalledWith(['b', 'a']);
    });

    it('ignores an arrow key that would move a project off the ends of the list', () => {
      renderSection();
      fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Alpha' }), { key: 'ArrowUp' });
      fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Bravo' }), { key: 'ArrowDown' });
      expect(reorderSpy).not.toHaveBeenCalled();
    });

    it('offers no reorder handle when there is only one project', () => {
      useProjectStore.setState({ projects: new Map([['a', makeProject('a', 'Alpha')]]) });
      renderSection();
      expect(screen.queryByRole('button', { name: 'Reorder Alpha' })).toBeNull();
    });

    it('renders projects in sortOrder', () => {
      useProjectStore.setState({
        projects: new Map([
          ['a', makeProject('a', 'Alpha', { sortOrder: 2 })],
          ['b', makeProject('b', 'Bravo', { sortOrder: 0 })],
          ['c', makeProject('c', 'Charlie', { sortOrder: 1 })],
        ]),
      });
      renderSection();
      expect(renderedOrder()).toEqual(['b', 'c', 'a']);
    });
  });
});
