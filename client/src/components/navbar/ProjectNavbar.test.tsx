// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useTabStore, useProjectStore, useChannelStore, useAppStore, TOOLS } from '@runhq/ui';
import type { Project } from '@runhq/server-protocol';
import { ProjectNavbar } from './ProjectNavbar';

// The server header is the pane's own `ServerHeaderMenu`, moved here while the
// pane is folded: it reaches into routing, i18n and half a dozen stores that
// have nothing to do with this bar, so it is stubbed and asserted for
// placement only (the same treatment ChannelPane's test gives it).
vi.mock('../shell/ServerHeaderMenu', () => ({
  ServerHeaderMenu: (props: { serverName: string | null }) => <div data-testid="server-header">{props.serverName}</div>,
}));

/** The strip's wiring, as the shell hands it down. */
const TOOL_WIRING = {
  tabs: ['jobs', 'todo', 'preview'] as const,
  hrefFor: (tab: string) => `/server/s1/project/proj-1/${tab}`,
  libraryHref: '/server/s1/project/proj-1/tools',
  onSelectTab: vi.fn(),
  onOpenLibrary: vi.fn(),
  onShowTab: vi.fn(),
  onHideTab: vi.fn(),
};

function makeProject(id: string, name: string): Project {
  return {
    id,
    serverId: 's1',
    name,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  } as Project;
}

describe('ProjectNavbar', () => {
  beforeEach(() => {
    // Reset tab store
    useTabStore.setState({ layouts: {} });
    useTabStore.getState().setSaver(null);

    // Seed project store
    useProjectStore.setState({
      projects: new Map([
        ['proj-1', makeProject('proj-1', 'My Project')],
      ]),
      selectedProjectId: 'proj-1',
    });
    useChannelStore.setState({ channels: new Map() });
    useAppStore.setState({ mobileDrawerOpen: false });
  });

  // A tool selection puts the project's tool strip here — its tabs in the
  // user's order, the active one marked (as a transient tab when it has none
  // of its own), the rest behind "+".
  it('shows the tool strip for a tool selection, with the active tool marked', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} tools={TOOL_WIRING} />
      </MemoryRouter>,
    );

    const strip = screen.getByRole('navigation', { name: 'Tools' });
    expect(strip).toBeTruthy();
    // The active tool is on screen without a tab of its own: a transient tab.
    expect(screen.getByRole('link', { name: TOOLS.deploy.label }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('link', { name: TOOLS.jobs.label }).getAttribute('aria-current')).toBeNull();
    // Only the chosen tools get tabs.
    expect(screen.queryByRole('link', { name: TOOLS.settings.label })).toBeNull();
    // The rest wait in the tool library, behind the "+".
    expect(screen.getByRole('link', { name: 'Tool library' }).getAttribute('href'))
      .toBe('/server/s1/project/proj-1/tools');
    fireEvent.click(screen.getByRole('link', { name: TOOLS.todo.label }));
    expect(TOOL_WIRING.onSelectTab).toHaveBeenCalledWith('todo');
  });

  // The tools row shows the tools only: a tool's settings gear lives in its
  // own view, so the bar carries none — even for a tool with a settings
  // section (two gears doing the same thing).
  it('shows no settings gear on the tools row', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} tools={TOOL_WIRING} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: /settings/i })).toBeNull();
  });

  // The bar is TWO rows for a project: the name gets a row of its own so it
  // is not cropped to fit beside the tabs, and the tools get theirs.
  describe('two rows', () => {
    const rows = (container: HTMLElement) => [...container.querySelectorAll('header > div')];

    it('names the project on the first row and puts the tool strip on the second', () => {
      const { container } = render(
        <MemoryRouter>
          <ProjectNavbar
            projectId="proj-1"
            selection={{ kind: 'tab', tab: 'jobs' }}
            tools={TOOL_WIRING}
            rightSlot={<div>RIGHT_SLOT_MARKER</div>}
          />
        </MemoryRouter>,
      );

      const [identity, toolRow] = rows(container);
      expect(identity.querySelector('[data-testid="navbar-project-name"]')).toBeTruthy();
      expect(identity.textContent).toContain('RIGHT_SLOT_MARKER');
      // The strip is NOT on the identity row — the whole point of the split.
      expect(identity.querySelector('nav[aria-label="Tools"]')).toBeNull();
      expect(toolRow.querySelector('nav[aria-label="Tools"]')).toBeTruthy();
    });

    // A long name used to be truncated to ~14rem so the tabs could share the
    // line. Its row is its own now, so nothing caps it but the window.
    it('puts no width cap on the project name', () => {
      render(
        <MemoryRouter>
          <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'jobs' }} tools={TOOL_WIRING} />
        </MemoryRouter>,
      );
      const title = screen.getByTestId('navbar-project-name');
      expect(title.className).not.toMatch(/max-w-/);
      // Still truncates rather than pushing the account badge off the bar.
      expect(title.querySelector('span')?.className).toContain('truncate');
    });

    // The row exists to carry the strip; without one it would be a band of
    // empty pixels under every hub section.
    it('renders only one row when there is no tool strip', () => {
      const { container } = render(
        <MemoryRouter>
          <ProjectNavbar projectId={null} rightSlot={<div>RIGHT_SLOT_MARKER</div>} />
        </MemoryRouter>,
      );
      expect(rows(container)).toHaveLength(1);
    });

    it('renders only one row for a host-named heading', () => {
      const Icon = () => <svg />;
      const { container } = render(
        <MemoryRouter>
          <ProjectNavbar
            projectId="proj-1"
            selection={{ kind: 'tab', tab: 'jobs' }}
            tools={TOOL_WIRING}
            heading={{ icon: Icon as never, label: 'Account Dashboard' }}
          />
        </MemoryRouter>,
      );
      expect(rows(container)).toHaveLength(1);
    });

    /**
     * The identity row carries the account badge and the chat launcher, and
     * the chat panel drops its own top by exactly this row's height so it
     * covers the tools row and nothing above it. Both read one declaration
     * (`--runhq-navbar-identity-h`, in `index.css`) — a height class picked
     * here would be a number the panel then had to copy.
     */
    it('sizes the identity row from the variable the chat panel offsets by', () => {
      const { container } = render(
        <MemoryRouter>
          <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'jobs' }} tools={TOOL_WIRING} />
        </MemoryRouter>,
      );
      const [identity] = rows(container);
      expect(identity.className).toContain('h-[var(--runhq-navbar-identity-h)]');
      // No second source of truth for the same height, on either form factor.
      expect(identity.className).not.toMatch(/\bh-\d/);
    });

    // The strip's own `nav` names the row for assistive tech; there is no
    // visible label beside it — the tabs say what they are.
    it('names the tool row once, through the strip itself', () => {
      render(
        <MemoryRouter>
          <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'jobs' }} tools={TOOL_WIRING} />
        </MemoryRouter>,
      );
      expect(screen.getAllByRole('navigation', { name: 'Tools' })).toHaveLength(1);
      expect(screen.queryByText('Tools')).toBeNull();
    });
  });

  it('the host heading wins over the strip', () => {
    const Icon = () => <svg data-testid="icon" />;
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} tools={TOOL_WIRING} heading={{ icon: Icon as never, label: 'Dashboard' }} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Dashboard')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Tools' })).toBeNull();
  });

  it('shows the strip whenever a project and its tools are given — chat is never a selection', () => {
    // A room opens in the chat dock, toggled from the right slot; the strip
    // is the whole of the bar's left side for a project.
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'jobs' }} tools={TOOL_WIRING} rightSlot={<button>Chat</button>} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('navigation', { name: 'Tools' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chat' })).toBeTruthy();
  });

  it('owns no project picker of its own — the host hands it one as `projectSwitcher`', () => {
    // The bar is presentational: without a switcher node and without tools
    // there is nothing to name, and it never reaches into the store for a
    // list of projects itself.
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'jobs' }} />
      </MemoryRouter>,
    );

    expect(screen.queryByText('My Project')).toBeNull();
  });

  it('renders rightSlot content', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar
          projectId="proj-1"
          selection={{ kind: 'tab', tab: 'jobs' }}
          rightSlot={<div>RIGHT_SLOT_MARKER</div>}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('RIGHT_SLOT_MARKER')).toBeTruthy();
  });

  it('still shows rightSlot when projectId is null', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar
          projectId={null}
          rightSlot={<div>RIGHT_SLOT_MARKER</div>}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('RIGHT_SLOT_MARKER')).toBeTruthy();
    expect(screen.queryByText(TOOLS.jobs.label)).toBeNull();
  });

  // Mobile has no always-visible channel pane: the drawer is the only
  // navigation, and before this bar carried the toggle, ten surfaces (Deploy,
  // Git, Members, Files, Editor, Agents, Marketing, CRM, Evolve, Settings) had
  // no way to reopen it — a dead end with no navigation at all.
  it('renders a drawer toggle on mobile', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} isMobile />
      </MemoryRouter>,
    );

    expect(useAppStore.getState().mobileDrawerOpen).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /open navigation/i }));
    expect(useAppStore.getState().mobileDrawerOpen).toBe(true);
  });

  it('renders no drawer toggle on desktop, where the pane is always visible', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} isMobile={false} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: /open navigation/i })).toBeNull();
  });

  // The toggle is the shell's, not the project's: the server-level surfaces
  // (dashboard, settings, the connection error screens) render under this bar
  // with no project selected and must still be escapable.
  it('renders the drawer toggle on mobile even with no project', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar projectId={null} isMobile />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /open navigation/i }));
    expect(useAppStore.getState().mobileDrawerOpen).toBe(true);
  });

  // Desktop can fold the channel pane away to give a wide diff the room; this
  // bar — the one thing that stays put — is where it comes back from.
  it('renders a "Show sidebar" button in the toggle slot only while the host says the pane is hidden', () => {
    const onExpandSidebar = vi.fn();
    const { unmount } = render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} isMobile={false} onExpandSidebar={onExpandSidebar} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
    expect(onExpandSidebar).toHaveBeenCalledTimes(1);
    unmount();

    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} isMobile={false} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: 'Show sidebar' })).toBeNull();
  });

  // Folding the pane away took the server's name and its menu off screen with
  // it. The bar is what stays put, so while the pane is folded the server
  // header moves up here, beside the way back.
  it('carries the server header while the host says the pane is folded', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar
          projectId="proj-1"
          selection={{ kind: 'tab', tab: 'deploy' }}
          tools={TOOL_WIRING}
          isMobile={false}
          onExpandSidebar={vi.fn()}
          serverHeader={{ serverId: 's1', serverName: 'Sky Racers', isAdmin: true }}
          projectSwitcher={<div data-testid="project-switcher" />}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('server-header').textContent).toBe('Sky Racers');
    // The host's switcher stands where the plain title would, never beside it.
    expect(screen.getByTestId('project-switcher')).toBeTruthy();
    expect(screen.queryByTestId('navbar-project-name')).toBeNull();
    // The tool strip is untouched — it is the folded pane's rows.
    expect(screen.getByRole('navigation', { name: 'Tools' })).toBeTruthy();
  });

  it('names the project itself, as plain text, when the host hands it no switcher', () => {
    render(
      <MemoryRouter>
        <ProjectNavbar projectId="proj-1" selection={{ kind: 'tab', tab: 'deploy' }} tools={TOOL_WIRING} isMobile={false} />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('server-header')).toBeNull();
    expect(screen.queryByTestId('project-switcher')).toBeNull();
    expect(screen.getByTestId('navbar-project-name').textContent).toBe('My Project');
  });
});
