// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { Project } from '@runhq/server-protocol';
import { ProjectSwitcherMenu, type ProjectSwitcherMenuProps } from './ProjectSwitcherMenu';

const project = (id: string, name: string): Project =>
  ({ id, name, serverId: 's1', sortOrder: 0, createdAt: 0, updatedAt: 0 } as Project);

const P1 = project('p1', 'Webapp');
const P2 = project('p2', 'Widget');

function renderBar(overrides: Partial<ProjectSwitcherMenuProps> = {}) {
  const props: ProjectSwitcherMenuProps = {
    projects: [P1, P2],
    activeProjectId: 'p1',
    onSelectProject: vi.fn(),
    onManageProjects: vi.fn(),
    onCreateProject: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<ProjectSwitcherMenu {...props} />) };
}

/** The trigger: the selected project's name, with the dropdown chevron. */
const trigger = () => screen.getByRole('button', { name: /Webapp/ });

describe('ProjectSwitcherMenu', () => {
  it('names the selected project and opens its menu', () => {
    renderBar();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(trigger());
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    const menu = within(screen.getByRole('menu', { name: 'Projects' }));
    // Every project of the server, the current one marked.
    expect(menu.getByRole('menuitemradio', { name: /Webapp/ }).getAttribute('aria-checked')).toBe('true');
    expect(menu.getByRole('menuitemradio', { name: /Widget/ }).getAttribute('aria-checked')).toBe('false');
  });

  // Beside the folded pane's server name, the word is what tells the two apart.
  it('labels the name as the project', () => {
    renderBar();
    expect(trigger().textContent).toBe('ProjectWebapp');
    expect(within(trigger()).getByText('Project')).toBeTruthy();
  });

  it('switches project on a pick, and closes', () => {
    const { props } = renderBar();
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Widget/ }));
    expect(props.onSelectProject).toHaveBeenCalledWith('p2');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('picking the project already on screen only closes the menu', () => {
    const { props } = renderBar();
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Webapp/ }));
    expect(props.onSelectProject).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  // The menu is a way to ANOTHER project, so it carries nothing that acts on
  // the current one: chat is the dock's launcher in the same bar, and the
  // project's own Settings is a tool in the strip on the row below. The gear
  // above is a different destination — the server's list of projects.
  it('offers nothing that acts on the project already on screen', () => {
    renderBar();
    fireEvent.click(trigger());
    const menu = within(screen.getByRole('menu', { name: 'Projects' }));
    expect(menu.queryByRole('menuitem', { name: 'Agent Chat' })).toBeNull();
    expect(menu.queryByRole('menuitem', { name: 'Settings' })).toBeNull();
  });

  it('heads the list with a gear onto the manage-projects page', () => {
    const { props } = renderBar();
    fireEvent.click(trigger());
    const menu = within(screen.getByRole('menu', { name: 'Projects' }));
    fireEvent.click(menu.getByRole('menuitem', { name: 'Manage projects' }));
    expect(props.onManageProjects).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('ends with "New project", which starts one', () => {
    const { props } = renderBar();
    fireEvent.click(trigger());
    const menu = screen.getByRole('menu', { name: 'Projects' });
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'));
    const last = items[items.length - 1];
    expect(last.textContent).toContain('New project');
    fireEvent.click(last);
    expect(props.onCreateProject).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('omits the manage gear and "New project" for a host that offers neither — a member who may not', () => {
    renderBar({ onManageProjects: undefined, onCreateProject: undefined });
    fireEvent.click(trigger());
    // What is left is the list itself, which every member gets.
    expect(screen.queryByRole('menuitem', { name: 'Manage projects' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /New project/ })).toBeNull();
    expect(screen.getByRole('menuitemradio', { name: /Webapp/ })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: /Widget/ })).toBeTruthy();
  });

  // The menu used to dot the projects with something waiting on a human —
  // a roll-up of four tools' pills, which is the compounding that went.
  it('dots no project', () => {
    renderBar();
    fireEvent.click(trigger());
    expect(screen.queryByTestId('project-unread')).toBeNull();
  });

  it('closes on an outside click and on Escape', () => {
    renderBar();
    fireEvent.click(trigger());
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(trigger());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  // A server with many projects needs a way to find one.
  describe('search', () => {
    const P3 = project('p3', 'Docs site');

    it('narrows the list by name from the magnifier in the heading', () => {
      renderBar({ projects: [P1, P2, P3] });
      fireEvent.click(trigger());
      expect(screen.queryByRole('textbox', { name: 'Search projects' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Search projects' }));
      const field = screen.getByRole('textbox', { name: 'Search projects' });
      expect(document.activeElement).toBe(field);

      fireEvent.change(field, { target: { value: 'WID' } });
      const list = within(screen.getByTestId('project-switcher-list'));
      expect(list.getAllByRole('menuitemradio').map((el) => el.textContent)).toEqual(['Widget']);

      fireEvent.change(field, { target: { value: 'nothing like it' } });
      expect(list.queryAllByRole('menuitemradio')).toHaveLength(0);
      expect(list.getByText('No matching projects')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
      expect(list.getAllByRole('menuitemradio')).toHaveLength(3);
    });

    it('switches to the first match on Enter', () => {
      const { props } = renderBar({ projects: [P1, P2, P3] });
      fireEvent.click(trigger());
      fireEvent.click(screen.getByRole('button', { name: 'Search projects' }));
      const field = screen.getByRole('textbox', { name: 'Search projects' });
      fireEvent.change(field, { target: { value: 'site' } });
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(props.onSelectProject).toHaveBeenCalledWith('p3');
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('starts the next open on the whole list', () => {
      renderBar({ projects: [P1, P2, P3] });
      fireEvent.click(trigger());
      fireEvent.click(screen.getByRole('button', { name: 'Search projects' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Search projects' }), { target: { value: 'wid' } });
      fireEvent.click(trigger());
      fireEvent.click(trigger());
      expect(screen.queryByRole('textbox', { name: 'Search projects' })).toBeNull();
      expect(screen.getAllByRole('menuitemradio')).toHaveLength(3);
    });
  });

  it('renders nothing while the selected project is unknown', () => {
    const { container } = renderBar({ projects: [], activeProjectId: 'p1' });
    expect(container.firstChild).toBeNull();
  });

  // Regression: a server with more projects than a short window has
  // room for left the last of them below the window's edge, unreachable.
  describe('in a window too short for every project', () => {
    const innerHeight = window.innerHeight;
    afterEach(() => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
      vi.restoreAllMocks();
    });

    /** Put the menu's top edge `top` px down a window `height` px tall. */
    function layout(top: number, height: number) {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top } as DOMRect);
    }

    it('caps the menu at the room under it, scrolling the list alone', () => {
      layout(60, 400);
      renderBar();
      fireEvent.click(trigger());
      const menu = screen.getByRole('menu', { name: 'Projects' });
      expect(menu.style.maxHeight).toBe('332px');
      // Only the project rows scroll; the gear and "New project" stay put.
      const list = screen.getByTestId('project-switcher-list');
      expect(list.className).toContain('overflow-y-auto');
      expect(within(list).queryByRole('menuitem')).toBeNull();
      expect(within(list).getAllByRole('menuitemradio')).toHaveLength(2);

      // A resized window re-fits the open menu.
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 });
      fireEvent(window, new Event('resize'));
      expect(menu.style.maxHeight).toBe('232px');
    });

    it('scrolls the current project into view on open', () => {
      layout(60, 400);
      const scrolled: Element[] = [];
      // jsdom has no scrollIntoView, so the stub is put in place and removed.
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
      try {
        renderBar({ activeProjectId: 'p2' });
        fireEvent.click(screen.getByRole('button', { name: /Widget/ }));
        expect(scrolled).toEqual([screen.getByRole('menuitemradio', { name: /Widget/ })]);
      } finally {
        Element.prototype.scrollIntoView = original;
      }
    });
  });
});
