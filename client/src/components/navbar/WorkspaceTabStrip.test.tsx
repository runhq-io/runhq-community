// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { TOOLS, type ToolId } from '@runhq/ui';
import { WorkspaceTabStrip, type WorkspaceTabStripProps } from './WorkspaceTabStrip';

/** The strip takes a pane SELECTION now: a tool, or the tool library. */
const onTool = (tab: ToolId) => ({ kind: 'tab', tab }) as const;
const onLibrary = { kind: 'library' } as const;

function renderStrip(overrides: Partial<WorkspaceTabStripProps> = {}) {
  const props: WorkspaceTabStripProps = {
    selection: onTool('jobs'),
    tabs: ['overview', 'jobs', 'preview', 'files'],
    hrefFor: (tab) => `/server/s1/project/p1/${TOOLS[tab].segment}`,
    libraryHref: '/server/s1/project/p1/tools',
    onSelectTab: vi.fn(),
    onOpenLibrary: vi.fn(),
    onShowTab: vi.fn(),
    onHideTab: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<WorkspaceTabStrip {...props} />) };
}

const strip = () => within(screen.getByRole('navigation', { name: 'Tools' }));
/** The tool tabs, in order — the "+" is a link in the same nav, so it is excluded. */
const toolTabLabels = () =>
  strip().queryAllByRole('link')
    .filter((a) => a.getAttribute('data-testid') !== 'strip-tool-library')
    .map((a) => a.textContent);
const dataTransfer = () => ({ effectAllowed: '', setData: vi.fn() });

describe('WorkspaceTabStrip', () => {
  // The strip is the user's TABS in the user's ORDER — not the registry's.
  it('lists the tabs, in the order given, as real links, with "+" after them', () => {
    renderStrip({ tabs: ['jobs', 'deploy'] });
    expect(toolTabLabels()).toEqual([TOOLS.jobs.label, TOOLS.deploy.label]);
    expect(strip().getByRole('link', { name: TOOLS.deploy.label }).getAttribute('href')).toBe('/server/s1/project/p1/deploy');
    expect(screen.queryByText(TOOLS.files.label)).toBeNull();
    expect(strip().getByRole('link', { name: 'Tool library' })).toBeTruthy();
  });

  // Each tab wears its tool's icon beside its name — the same icon the
  // library shows — decorative, so the name stays the
  // link's accessible name.
  it('shows each tab\'s icon next to its name', () => {
    renderStrip({ tabs: ['jobs', 'deploy'], selection: onTool('commits') });
    for (const tab of ['jobs', 'deploy', 'commits'] as const) {
      const link = screen.getByTestId(`strip-tab-${tab}`);
      const icon = link.querySelector('svg');
      expect(icon, `no icon on ${tab}`).not.toBeNull();
      expect(icon!.getAttribute('aria-hidden')).toBe('true');
      expect(link.firstElementChild).toBe(icon);
      expect(link.textContent).toBe(TOOLS[tab].label);
    }
  });

  it('keeps the user\'s order, not the catalog\'s', () => {
    renderStrip({ tabs: ['files', 'jobs', 'overview'] });
    expect(toolTabLabels()).toEqual([TOOLS.files.label, TOOLS.jobs.label, TOOLS.overview.label]);
  });

  it('marks the active tool, and only it', () => {
    renderStrip({ selection: onTool('preview') });
    const current = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'true');
    expect(current.map((a) => a.textContent)).toEqual([TOOLS.preview.label]);
  });

  // The library is a selection of its own: no tool is current while it is
  // open, and no transient tab appears for it either.
  it('marks the "+" — and no tab — while the tool library is what is open', () => {
    renderStrip({ selection: onLibrary });
    const current = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'true');
    expect(current.map((a) => a.getAttribute('data-testid'))).toEqual(['strip-tool-library']);
    expect(toolTabLabels()).toEqual([TOOLS.overview.label, TOOLS.jobs.label, TOOLS.preview.label, TOOLS.files.label]);
  });

  // A tool on screen without a tab (a URL, a link, the library) must still
  // be named in the strip: a transient tab at the end, there only while it
  // is active. Right-click on it offers to keep it.
  it('shows an active tool without a tab as a transient last tab, and offers to keep it', () => {
    const { props, rerender } = renderStrip({ selection: onTool('commits') });
    expect(toolTabLabels()).toEqual([TOOLS.overview.label, TOOLS.jobs.label, TOOLS.preview.label, TOOLS.files.label, TOOLS.commits.label]);
    const git = screen.getByTestId('strip-tab-commits');
    expect(git.getAttribute('aria-current')).toBe('true');
    expect(git.getAttribute('data-transient')).toBe('true');
    expect(git.getAttribute('draggable')).toBeNull();
    fireEvent.contextMenu(git);
    fireEvent.click(screen.getByRole('button', { name: /Keep as a tab/ }));
    expect(props.onShowTab).toHaveBeenCalledWith('commits');
    // Gone once another tool is active.
    rerender(<WorkspaceTabStrip {...props} selection={onTool('jobs')} />);
    expect(screen.queryByTestId('strip-tab-commits')).toBeNull();
  });

  it('selects on a plain click and leaves a modified click to the browser', () => {
    const { props } = renderStrip();
    const swallow = (e: Event) => e.preventDefault();
    document.addEventListener('click', swallow);
    try {
      fireEvent.click(screen.getByRole('link', { name: TOOLS.preview.label }));
      expect(props.onSelectTab).toHaveBeenCalledWith('preview');
      fireEvent.click(screen.getByRole('link', { name: TOOLS.jobs.label }), { metaKey: true });
      expect(props.onSelectTab).not.toHaveBeenCalledWith('jobs');
    } finally {
      document.removeEventListener('click', swallow);
    }
  });

  // The sidebar lists projects only, so a tab's menu has nothing to pin:
  // it is the tab's own menu.
  it('offers "Remove tab" on a tab, and nothing about the sidebar', () => {
    const { props } = renderStrip();
    for (const tab of ['overview', 'files'] as const) {
      fireEvent.contextMenu(screen.getByRole('link', { name: TOOLS[tab].label }));
      expect(screen.queryByRole('button', { name: /pin|quick access|sidebar/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Remove tab/ }));
      expect(props.onHideTab).toHaveBeenCalledWith(tab);
    }
  });

  it('will not remove the last tab', () => {
    const { props } = renderStrip({ tabs: ['jobs'] });
    fireEvent.contextMenu(screen.getByRole('link', { name: TOOLS.jobs.label }));
    const item = screen.getByRole('button', { name: /Remove tab/ }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
    expect(props.onHideTab).not.toHaveBeenCalled();
  });

  it('degrades to buttons without a URL builder', () => {
    const { props } = renderStrip({ hrefFor: undefined, libraryHref: undefined });
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: TOOLS.jobs.label }));
    expect(props.onSelectTab).toHaveBeenCalledWith('jobs');
  });

  const counts = (active: number, waiting = 0) => ({ active, waiting });

  it('shows "(N working)" and the waiting pill on Jobs, and on no other tab', () => {
    renderStrip({
      tabs: ['jobs', 'files', 'todo', 'preview', 'deploy'],
      // Only Jobs carries numbers: a count against another tool is simply
      // not rendered, because the catalog decides which tools have one.
      counts: { jobs: counts(2, 3), todo: counts(1, 1), files: counts(150, 150) },
    });
    expect(screen.getByTestId('strip-activity-jobs').textContent?.trim()).toBe('(2 working)');
    expect(screen.getByTestId('strip-activity-jobs').getAttribute('title')).toBe('2 jobs actively working');
    // Not merged is a filter in the Jobs list, never a red count on the tab.
    expect(screen.queryByTestId('strip-waiting-jobs')).toBeNull();
    for (const tool of ['files', 'todo', 'preview', 'deploy']) {
      expect(screen.queryByTestId(`strip-activity-${tool}`)).toBeNull();
      expect(screen.queryByTestId(`strip-waiting-${tool}`)).toBeNull();
    }
  });

  // A deploy in flight marks its tab from every tool, so a run is seen
  // without opening Deploy — and only that tab.
  it('spins beside Deploy while a deploy runs, named on hover', () => {
    renderStrip({ tabs: ['jobs', 'deploy'], running: { deploy: { title: 'Running tests · production', waitingForInput: false } } });
    const spinner = screen.getByTestId('strip-running-deploy');
    expect(spinner.getAttribute('title')).toBe('Running tests · production');
    expect(spinner.querySelector('svg')?.getAttribute('class')).toContain('animate-spin');
    expect(screen.getByTestId('strip-tab-deploy').contains(spinner)).toBe(true);
    expect(screen.queryByTestId('strip-running-jobs')).toBeNull();
  });

  // A run stopped on a question in its terminal is not working — it waits for
  // you: the tab wears the amber keyboard, not the spinner.
  it('marks Deploy as waiting for input when a run is parked on a question', () => {
    renderStrip({ tabs: ['jobs', 'deploy'], running: { deploy: { title: 'Waiting for input · production', waitingForInput: true } } });
    const mark = screen.getByTestId('strip-running-deploy');
    expect(mark.getAttribute('title')).toBe('Waiting for input · production');
    expect(mark.getAttribute('data-waiting-for-input')).toBe('true');
    expect(mark.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('animate-spin');
  });

  it('draws no spinner when nothing is running', () => {
    renderStrip({ tabs: ['jobs', 'deploy'] });
    expect(screen.queryByTestId('strip-running-deploy')).toBeNull();
  });

  it('shows nothing on Jobs when nothing is running and nothing waits', () => {
    renderStrip({ tabs: ['jobs'], counts: { jobs: counts(0, 0) } });
    expect(screen.queryByTestId('strip-activity-jobs')).toBeNull();
    expect(screen.queryByTestId('strip-waiting-jobs')).toBeNull();
  });

  // The "+" used to carry the summed counts of every tool without a tab.
  // That sum was the shell's loudest nag and it is gone: the "+" is a "+".
  it('puts no count on the "+", whatever the tools without a tab are doing', () => {
    renderStrip({ tabs: ['jobs'], counts: { jobs: counts(2, 2), todo: counts(1, 1), deploy: counts(3, 3) } });
    expect(screen.queryByTestId('strip-badge-hidden')).toBeNull();
    expect(screen.getByTestId('strip-tool-library').textContent).toBe('');
  });

  // The "+" used to drop down a checkbox per tool. It opens the TOOL LIBRARY
  // now — a page with a URL of its own — so it behaves like every other tab:
  // a real link, plain click handled here, modified click left to the browser.
  describe('the "+" — the way into the tool library', () => {
    it('is a link to the library, and opens it on a plain click', () => {
      const { props } = renderStrip();
      const plus = screen.getByTestId('strip-tool-library');
      expect(plus.tagName).toBe('A');
      expect(plus.getAttribute('href')).toBe('/server/s1/project/p1/tools');
      fireEvent.click(plus);
      expect(props.onOpenLibrary).toHaveBeenCalled();
    });

    it('opens no dropdown — the library is a page', () => {
      renderStrip();
      fireEvent.click(screen.getByTestId('strip-tool-library'));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('leaves a modified click to the browser', () => {
      const { props } = renderStrip();
      const swallow = (e: Event) => e.preventDefault();
      document.addEventListener('click', swallow);
      try {
        fireEvent.click(screen.getByTestId('strip-tool-library'), { metaKey: true });
        expect(props.onOpenLibrary).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('click', swallow);
      }
    });

    it('degrades to a button without a URL', () => {
      const { props } = renderStrip({ hrefFor: undefined, libraryHref: undefined });
      const plus = screen.getByTestId('strip-tool-library');
      expect(plus.tagName).toBe('BUTTON');
      fireEvent.click(plus);
      expect(props.onOpenLibrary).toHaveBeenCalled();
    });
  });

  describe('reordering (drag and drop)', () => {
    it('makes tabs draggable only when a reorder handler is given', () => {
      const { unmount } = renderStrip();
      expect(screen.getByTestId('strip-tab-jobs').getAttribute('draggable')).toBeNull();
      unmount();
      renderStrip({ onReorderTabs: vi.fn() });
      expect(screen.getByTestId('strip-tab-jobs').getAttribute('draggable')).toBe('true');
    });

    it('commits the new order on drop, dimming the dragged tab meanwhile', () => {
      const onReorderTabs = vi.fn();
      renderStrip({ onReorderTabs });
      const dt = dataTransfer();
      fireEvent.dragStart(screen.getByTestId('strip-tab-preview'), { dataTransfer: dt });
      expect(screen.getByTestId('strip-tab-preview').className).toContain('opacity-40');
      fireEvent.dragEnter(screen.getByTestId('strip-tab-jobs'), { dataTransfer: dt });
      // Live shuffle: Preview now sits where Jobs was.
      expect(toolTabLabels()).toEqual([TOOLS.overview.label, TOOLS.preview.label, TOOLS.jobs.label, TOOLS.files.label]);
      fireEvent.dragEnd(screen.getByTestId('strip-tab-preview'), { dataTransfer: dt });
      expect(onReorderTabs).toHaveBeenCalledWith(['overview', 'preview', 'jobs', 'files']);
    });

    it('commits nothing when the drag ends where it started', () => {
      const onReorderTabs = vi.fn();
      renderStrip({ onReorderTabs });
      const dt = dataTransfer();
      fireEvent.dragStart(screen.getByTestId('strip-tab-jobs'), { dataTransfer: dt });
      fireEvent.dragEnd(screen.getByTestId('strip-tab-jobs'), { dataTransfer: dt });
      expect(onReorderTabs).not.toHaveBeenCalled();
    });

    it('moves a tab with Alt+←/→, for keyboard users', () => {
      const onReorderTabs = vi.fn();
      renderStrip({ onReorderTabs });
      fireEvent.keyDown(screen.getByTestId('strip-tab-jobs'), { key: 'ArrowLeft', altKey: true });
      expect(onReorderTabs).toHaveBeenCalledWith(['jobs', 'overview', 'preview', 'files']);
      onReorderTabs.mockClear();
      fireEvent.keyDown(screen.getByTestId('strip-tab-jobs'), { key: 'ArrowRight' });
      expect(onReorderTabs).not.toHaveBeenCalled();
    });
  });
});
