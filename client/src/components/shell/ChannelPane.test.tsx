// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { Project } from '@runhq/server-protocol';
import { TOOLS, type ToolCount } from '@runhq/ui';
import { RUNHQ_FONT_SIZE } from '../../constants';

// The pane's header is the self-contained ServerHeaderMenu. It reaches into
// routing, i18n and half a dozen stores that have nothing to do with the
// pane's own behaviour, so it is stubbed and asserted only for placement.
vi.mock('./ServerHeaderMenu', () => ({
  ServerHeaderMenu: (props: { serverName: string | null }) => <div data-testid="server-header">{props.serverName}</div>,
}));
vi.mock('../ProfileFooter', () => ({
  ProfileFooter: () => <div data-testid="profile-footer" />,
}));

import { ChannelPane, type ChannelPaneProps } from './ChannelPane';

const project = (id: string, name: string): Project =>
  ({ id, name, serverId: 's1', sortOrder: 0, createdAt: 0, updatedAt: 0 } as Project);

const P1 = project('p1', 'Webapp');
const P2 = project('p2', 'Widget');
const P3 = project('p3', 'Docs');
const THREE = [P1, P2, P3];

const counts = (active: number, waiting: number): ToolCount => ({ active, waiting });

function renderPane(overrides: Partial<ChannelPaneProps> = {}) {
  const props: ChannelPaneProps = {
    serverId: 's1',
    projects: THREE,
    activeProjectId: 'p1',
    onOpenProject: vi.fn(),
    onOpenProjectSettings: vi.fn(),
    header: { serverName: 'RunHQ', isAdmin: true },
    ...overrides,
  };
  return { props, ...render(<ChannelPane {...props} />) };
}

const nav = () => within(screen.getByRole('navigation', { name: 'Projects' }));
const row = (id: string) => within(screen.getByTestId(`project-row-${id}`));
/** The project rows' names, in DOM order. */
const projectNames = () =>
  screen.getAllByTestId(/^project-row-/).map((el) => el.textContent?.replace(/\s*\(.*\)$/, ''));
/** jsdom would try to navigate on an un-prevented anchor click. */
function withoutNavigation(fn: () => void) {
  const swallow = (e: Event) => e.preventDefault();
  document.addEventListener('click', swallow);
  try { fn(); } finally { document.removeEventListener('click', swallow); }
}

describe('ChannelPane — a list of projects', () => {
  // The pane is for picking the project; its tools are the top bar's strip.
  it('lists every project as ONE row, in the order given, with no tool rows under it', () => {
    renderPane();
    expect(projectNames()).toEqual(['Webapp', 'Widget', 'Docs']);
    for (const label of ['Workbench', TOOLS.jobs.label, TOOLS.preview.label, TOOLS.overview.label]) {
      expect(nav().queryByRole('link', { name: label })).toBeNull();
    }
    // Nothing folds: there is nothing under a project to hide.
    expect(screen.queryByRole('button', { expanded: true })).toBeNull();
    expect(screen.queryByRole('button', { expanded: false })).toBeNull();
  });

  it('makes each row a real link to its project — the URL that opens it where it was left', () => {
    renderPane();
    expect(nav().getByRole('link', { name: 'Widget' }).getAttribute('href')).toBe('/server/s1/project/p2');
  });

  it('opens the project on a plain click, and leaves a modified click to the browser', () => {
    const { props } = renderPane();
    withoutNavigation(() => {
      fireEvent.click(nav().getByRole('link', { name: 'Docs' }), { metaKey: true });
      expect(props.onOpenProject).not.toHaveBeenCalled();
      fireEvent.click(nav().getByRole('link', { name: 'Docs' }));
    });
    expect(props.onOpenProject).toHaveBeenCalledWith('p3');
  });

  it('degrades to buttons when there is no server to address', () => {
    const { props } = renderPane({ serverId: null });
    expect(nav().queryAllByRole('link')).toHaveLength(0);
    fireEvent.click(nav().getByRole('button', { name: 'Widget' }));
    expect(props.onOpenProject).toHaveBeenCalledWith('p2');
  });

  it('marks the active project, and only it', () => {
    renderPane({ activeProjectId: 'p2' });
    const current = nav().getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'true');
    expect(current.map((a) => a.textContent)).toEqual(['Widget']);
  });

  it('marks nothing when no project is open', () => {
    renderPane({ activeProjectId: null });
    expect(nav().getAllByRole('link').some((a) => a.getAttribute('aria-current'))).toBe(false);
  });

  it('lists no chat — no Agent Chat, no rooms', () => {
    renderPane();
    expect(screen.queryByText(/chat/i)).toBeNull();
  });

  it('says so when the server has no projects', () => {
    renderPane({ projects: [], activeProjectId: null });
    expect(screen.getByText('No projects yet')).toBeTruthy();
  });

  describe('what each project row says about its work', () => {
    it('shows "(N working)" on the project the jobs belong to, and nothing on the others', () => {
      renderPane({ toolCounts: new Map([['p2', { jobs: counts(4, 0) }]]) });
      expect(row('p2').getByTestId('activity-p2-jobs').textContent?.trim()).toBe('(4 working)');
      expect(row('p1').queryByTestId('activity-p1-jobs')).toBeNull();
    });

    // The catalog, not the caller, decides which tools word a count.
    it('renders only the numbers a tool words, and neither at zero', () => {
      const { props, rerender } = renderPane({
        toolCounts: new Map([['p1', { jobs: counts(1, 0), deploy: counts(3, 3), users: counts(12, 12) }]]),
      });
      expect(row('p1').getByTestId('activity-p1-jobs').getAttribute('title')).toBe('1 job actively working');
      expect(row('p1').queryByTestId('activity-p1-deploy')).toBeNull();
      expect(row('p1').queryByTestId('activity-p1-users')).toBeNull();
      rerender(<ChannelPane {...props} toolCounts={new Map([['p1', { jobs: counts(0, 0) }]])} />);
      expect(row('p1').queryByTestId('activity-p1-jobs')).toBeNull();
    });

    // The count is part of the name: inside the label span, at its size.
    it('renders the count inside the row’s name, with no size of its own', () => {
      renderPane({ toolCounts: new Map([['p1', { jobs: counts(2, 0) }]]) });
      const count = row('p1').getByTestId('activity-p1-jobs') as HTMLElement;
      expect(count.style.fontSize).toBe('');
      const name = count.parentElement as HTMLElement;
      expect(name.style.fontSize).toBe(`${RUNHQ_FONT_SIZE}px`);
      expect(name.textContent?.replace(/\s+/g, ' ')).toBe('Webapp (2 working)');
    });
  });

  describe('the project menu (right-click on a row)', () => {
    it('offers Settings for THAT project, without opening it', () => {
      const { props } = renderPane();
      fireEvent.contextMenu(nav().getByRole('link', { name: 'Widget' }));
      const menu = screen.getByRole('menu', { name: 'Project actions' });
      expect(within(menu).getAllByRole('menuitem').map((b) => b.textContent)).toEqual(['Settings']);
      expect(props.onOpenProject).not.toHaveBeenCalled();
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Settings' }));
      expect(props.onOpenProjectSettings).toHaveBeenCalledWith('p2');
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('closes on Escape', () => {
      renderPane();
      fireEvent.contextMenu(nav().getByRole('link', { name: 'Webapp' }));
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
    });
  });

  describe('reordering projects (drag and drop, manage_project only)', () => {
    const handle = (id: string) => screen.getByTestId(`project-row-${id}`);
    const dataTransfer = () => ({ effectAllowed: '', setData: vi.fn() });

    it('makes rows draggable only when a reorder handler is given', () => {
      const { unmount } = renderPane();
      expect(handle('p1').getAttribute('draggable')).toBeNull();
      unmount();
      renderPane({ onReorderProjects: vi.fn() });
      expect(handle('p1').getAttribute('draggable')).toBe('true');
    });

    it('commits the new order on drop, dimming the dragged row meanwhile', () => {
      const onReorderProjects = vi.fn();
      renderPane({ onReorderProjects });
      const dt = dataTransfer();
      fireEvent.dragStart(handle('p3'), { dataTransfer: dt });
      expect(handle('p3').className).toContain('opacity-40');
      fireEvent.dragEnter(handle('p1'), { dataTransfer: dt });
      expect(projectNames()).toEqual(['Docs', 'Webapp', 'Widget']);
      fireEvent.dragEnd(handle('p3'), { dataTransfer: dt });
      expect(onReorderProjects).toHaveBeenCalledWith(['p3', 'p1', 'p2']);
    });

    it('commits nothing when the drag ends where it started', () => {
      const onReorderProjects = vi.fn();
      renderPane({ onReorderProjects });
      const dt = dataTransfer();
      fireEvent.dragStart(handle('p2'), { dataTransfer: dt });
      fireEvent.dragEnd(handle('p2'), { dataTransfer: dt });
      expect(onReorderProjects).not.toHaveBeenCalled();
    });

    it('moves a row with Alt+↑/↓, for keyboard users — a plain arrow is left alone', () => {
      const onReorderProjects = vi.fn();
      renderPane({ onReorderProjects });
      fireEvent.keyDown(nav().getByRole('link', { name: 'Widget' }), { key: 'ArrowUp', altKey: true });
      expect(onReorderProjects).toHaveBeenCalledWith(['p2', 'p1', 'p3']);
      onReorderProjects.mockClear();
      fireEvent.keyDown(nav().getByRole('link', { name: 'Widget' }), { key: 'ArrowDown' });
      expect(onReorderProjects).not.toHaveBeenCalled();
    });
  });

  describe('the header', () => {
    it('hosts the server header — and no account menu, which belongs to the top bar', () => {
      renderPane();
      expect(screen.getByTestId('server-header').textContent).toBe('RunHQ');
      expect(screen.queryByTestId('profile-footer')).toBeNull();
    });

    it('omits the server header when the host already has one (the mobile drawer)', () => {
      renderPane({ showServerHeader: false });
      expect(screen.queryByTestId('server-header')).toBeNull();
      expect(projectNames()).toEqual(['Webapp', 'Widget', 'Docs']);
    });

    it('offers "Hide sidebar" when the host can hide the pane, and not otherwise', () => {
      const onCollapse = vi.fn();
      const { unmount } = renderPane({ onCollapse });
      fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }));
      expect(onCollapse).toHaveBeenCalledTimes(1);
      unmount();
      renderPane();
      expect(screen.queryByRole('button', { name: 'Hide sidebar' })).toBeNull();
    });
  });

  describe('the Server Dashboard row', () => {
    it('comes first, as a real link to the dashboard URL', () => {
      renderPane({ dashboard: { active: false, onOpen: vi.fn() } });
      expect(nav().getByRole('link', { name: 'Server Dashboard' }).getAttribute('href')).toBe('/server/s1/dashboard');
      expect(nav().getAllByRole('link')[0]!.textContent).toBe('Server Dashboard');
    });

    it('opens the dashboard on a plain click and leaves a modified click to the browser', () => {
      const onOpen = vi.fn();
      renderPane({ dashboard: { active: false, onOpen } });
      withoutNavigation(() => {
        fireEvent.click(nav().getByRole('link', { name: 'Server Dashboard' }), { metaKey: true });
        expect(onOpen).not.toHaveBeenCalled();
        fireEvent.click(nav().getByRole('link', { name: 'Server Dashboard' }));
      });
      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('is the ONLY lit row while the dashboard is on screen, whatever project is selected', () => {
      renderPane({ dashboard: { active: true, onOpen: vi.fn() }, activeProjectId: 'p1' });
      const current = nav().getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'true');
      expect(current.map((a) => a.textContent)).toEqual(['Server Dashboard']);
    });

    it('is not lit while a project is', () => {
      renderPane({ dashboard: { active: false, onOpen: vi.fn() } });
      expect(nav().getByRole('link', { name: 'Server Dashboard' }).getAttribute('aria-current')).toBeNull();
      expect(nav().getByRole('link', { name: 'Webapp' }).getAttribute('aria-current')).toBe('true');
    });

    it('degrades to a button without a server to address', () => {
      const onOpen = vi.fn();
      renderPane({ serverId: null, dashboard: { active: false, onOpen } });
      fireEvent.click(nav().getByRole('button', { name: 'Server Dashboard' }));
      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('is absent when the host offers no dashboard', () => {
      renderPane();
      expect(screen.queryByText('Server Dashboard')).toBeNull();
    });
  });
});
