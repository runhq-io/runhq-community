// @vitest-environment jsdom
/**
 * The tool library page: one flat list of the offered catalog, each row a
 * switch. What is asserted is what the page PROMISES: every offered tool is
 * listed once, in a stable order, and every decision (add, remove, open,
 * set up what it needs) reaches the host.
 *
 * Nothing asserts a hardcoded list of tools — the assertions are written
 * against the catalog itself, so adding a tool cannot break this file.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { OFFERED_TOOL_IDS, TOOLS, type ToolId } from '@runhq/ui';
import { ToolLibraryView, type ToolLibraryViewProps, type ToolRequirementState } from './ToolLibraryView';

function renderLibrary(overrides: Partial<ToolLibraryViewProps> = {}) {
  const props: ToolLibraryViewProps = {
    enabled: ['overview', 'jobs', 'preview'],
    hrefFor: (tool) => `/server/s1/project/p1/${TOOLS[tool].segment}`,
    onOpen: vi.fn(),
    onEnable: vi.fn(),
    onDisable: vi.fn(),
    onOpenRequirement: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<ToolLibraryView {...props} />) };
}

const rowIds = () =>
  screen.getAllByRole('listitem').map((li) => li.getAttribute('data-testid')?.replace('tool-card-', ''));
const toggle = (id: ToolId) => screen.getByTestId(`tool-toggle-${id}`);

describe('ToolLibraryView', () => {
  it('lists every offered tool once, in catalog order, whether or not it is enabled', () => {
    renderLibrary();
    expect(rowIds()).toEqual([...OFFERED_TOOL_IDS]);
  });

  it('has no tabs, shelves or search', () => {
    renderLibrary();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('switches show what is enabled', () => {
    renderLibrary();
    expect(toggle('jobs').getAttribute('aria-checked')).toBe('true');
    expect(toggle('commits').getAttribute('aria-checked')).toBe('false');
  });

  it('never lists a parked tool', () => {
    renderLibrary();
    const parked = (Object.keys(TOOLS) as ToolId[]).filter((id) => TOOLS[id].status === 'parked');
    expect(parked.length).toBeGreaterThan(0);
    for (const id of parked) expect(screen.queryByTestId(`tool-card-${id}`)).toBeNull();
  });

  it('lists none of the parked growth tools: Sales & Support, Marketing, Revenue, Analytics, Evolve', () => {
    renderLibrary();
    expect(screen.queryByTestId('tool-card-analytics')).toBeNull();
    expect(screen.queryByTestId('tool-card-evolve')).toBeNull();
    expect(screen.queryByTestId('tool-card-users')).toBeNull();
    expect(screen.queryByTestId('tool-card-marketing')).toBeNull();
    expect(screen.queryByTestId('tool-card-revenue')).toBeNull();
  });

  it('says in one line what each tool is for, and what an off tool needs first', () => {
    renderLibrary();
    const card = screen.getByTestId('tool-card-commits');
    expect(card.textContent).toContain(TOOLS.commits.description);
    expect(card.textContent).not.toContain(TOOLS.commits.summary);
    expect(within(card).getByTestId('tool-requires-commits').textContent).toBe(`Needs ${TOOLS.commits.requires![0].what}`);
  });

  it('drops the requirement once the tool is on — its own page says what is missing', () => {
    renderLibrary({ enabled: ['jobs', 'commits'] });
    expect(screen.queryByTestId('tool-requires-commits')).toBeNull();
  });

  it('names only what this project is missing — never a need it has already met, or one still being read', () => {
    expect(TOOLS.commits.requires![0].section).toBe('github');
    const library = (states: Record<string, ToolRequirementState>) =>
      renderLibrary({ enabled: ['jobs'], requirementState: (r) => states[r.section] ?? 'unchecked' });

    const first = library({ github: 'met' });
    expect(screen.queryByTestId('tool-requires-commits')).toBeNull();
    // No live read for it: drawn, as before.
    expect(screen.getByTestId('tool-requires-deploy').textContent).toBe(`Needs ${TOOLS.deploy.requires![0].what}`);
    first.unmount();

    const second = library({ github: 'checking' });
    expect(screen.queryByTestId('tool-requires-commits')).toBeNull();
    second.unmount();

    library({ github: 'missing' });
    expect(screen.getByTestId('tool-requires-commits').textContent).toBe(`Needs ${TOOLS.commits.requires![0].what}`);
  });

  it('opens a tool from its row, as a real link', () => {
    const { props } = renderLibrary();
    const row = screen.getByTestId('tool-open-commits');
    expect(row.getAttribute('href')).toBe(`/server/s1/project/p1/${TOOLS.commits.segment}`);
    fireEvent.click(row);
    expect(props.onOpen).toHaveBeenCalledWith('commits');
  });

  it('adds an off tool and removes an on one, without reordering the list', () => {
    const { props } = renderLibrary();
    const before = rowIds();
    fireEvent.click(toggle('commits'));
    expect(props.onEnable).toHaveBeenCalledWith('commits');
    fireEvent.click(toggle('preview'));
    expect(props.onDisable).toHaveBeenCalledWith('preview');
    expect(rowIds()).toEqual(before);
  });

  it('locks the last enabled tool on — the strip is never empty', () => {
    renderLibrary({ enabled: ['jobs'] });
    const locked = toggle('jobs') as HTMLButtonElement;
    expect(locked.getAttribute('aria-checked')).toBe('true');
    expect(locked.disabled).toBe(true);
    expect(locked.getAttribute('title')).toBe('One tool always keeps a tab');
    expect((toggle('deploy') as HTMLButtonElement).disabled).toBe(false);
  });

  // The sidebar lists projects only: a tool row offers its switch, never a pin.
  it('offers no pin on any tool', () => {
    renderLibrary();
    expect(screen.queryAllByRole('button', { name: /pin/i })).toHaveLength(0);
  });

  it('sends the reader to what a tool needs before it shows anything', () => {
    const { props } = renderLibrary();
    fireEvent.click(screen.getByTestId('tool-requires-commits'));
    expect(props.onOpenRequirement).toHaveBeenCalledWith(TOOLS.commits.requires![0]);
  });

  it('shows Jobs\' working count on its row, no waiting pill, and a count on no other row', () => {
    renderLibrary({ counts: { jobs: { active: 2, waiting: 3 }, deploy: { active: 3, waiting: 3 } } });
    expect(screen.getByTestId('tool-card-activity-jobs').textContent?.trim()).toBe('(2 working)');
    expect(screen.getByTestId('tool-card-activity-jobs').getAttribute('title')).toBe('2 jobs actively working');
    expect(screen.queryByTestId('tool-card-waiting-jobs'), 'not merged is a filter in the list').toBeNull();
    expect(screen.queryByTestId('tool-card-activity-preview')).toBeNull();
    expect(screen.queryByTestId('tool-card-activity-deploy')).toBeNull();
    expect(screen.queryByTestId('tool-card-waiting-deploy')).toBeNull();
  });

  it('degrades to buttons without a URL builder', () => {
    const { props } = renderLibrary({ hrefFor: undefined });
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('tool-open-commits'));
    expect(props.onOpen).toHaveBeenCalledWith('commits');
  });
});
