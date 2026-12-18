import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useTabStore } from './tabStore';
import { DEFAULT_SELECTION } from '../types/paneSelection';
import { DEFAULT_STRIP_TOOLS } from '../tools';

const STRIP = [...DEFAULT_STRIP_TOOLS];

beforeEach(() => {
  useTabStore.setState({ layouts: {}, toolSections: {}, toolViews: {} });
  useTabStore.getState().setSaver(null);
});

describe('getLayout', () => {
  it('defaults to the Overview tab and the default strip for an unknown project', () => {
    expect(useTabStore.getState().getLayout('p1')).toEqual({ selection: DEFAULT_SELECTION, stripTabs: STRIP });
  });

  // A caller that only knows selections may put a partial layout in the
  // store; it still answers with the default strip.
  it('fills a missing strip with the defaults, keeping the rest', () => {
    useTabStore.setState({ layouts: { p1: { selection: { kind: 'tab', tab: 'todo' } } as never } });
    expect(useTabStore.getState().getLayout('p1')).toEqual({ selection: { kind: 'tab', tab: 'todo' }, stripTabs: STRIP });
    expect(useTabStore.getState().getStripTabs('p1')).toEqual(STRIP);
  });
});

// A tool's places: the generic contract, on a tool that declares none (every
// core tool). The places themselves are exercised on the cloud's CRM in
// ee/toolPlaces.test.ts.
describe('places of a tool that declares none', () => {
  it('has no section, view or place, and ignores a place it does not declare', () => {
    const tabs = useTabStore.getState();
    expect(tabs.getToolSection('p1', 'jobs')).toBeUndefined();
    tabs.setToolPlace('p1', 'jobs', 'anything');
    tabs.showToolSection('p1', 'jobs', 'anything');
    expect(useTabStore.getState().toolSections).toEqual({});
    expect(useTabStore.getState().getToolView('p1', 'jobs')).toBeNull();
    expect(useTabStore.getState().getToolPlace('p1', 'jobs')).toBeUndefined();
  });

  it('openToolPlace still selects the tool', () => {
    useTabStore.getState().openToolPlace('p1', 'jobs', 'anything');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'jobs' });
  });
});

describe('selectTab', () => {
  it('sets the selection and saves', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().selectTab('p1', 'deploy');
    expect(useTabStore.getState().getLayout('p1')).toEqual({ selection: { kind: 'tab', tab: 'deploy' }, stripTabs: STRIP });
    expect(saver).toHaveBeenCalledWith('p1', { selection: { kind: 'tab', tab: 'deploy' }, stripTabs: STRIP });
  });

  it('is idempotent — re-selecting the active tab does not re-save', () => {
    useTabStore.getState().selectTab('p1', 'deploy');
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().selectTab('p1', 'deploy');
    expect(saver).not.toHaveBeenCalled();
  });

  it('scopes per project', () => {
    useTabStore.getState().selectTab('p1', 'deploy');
    useTabStore.getState().selectTab('p2', 'todo');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'deploy' });
    expect(useTabStore.getState().getLayout('p2').selection).toEqual({ kind: 'tab', tab: 'todo' });
  });
});

describe('hydrate', () => {
  it('applies a layout WITHOUT calling the saver', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().hydrate('p1', { selection: { kind: 'tab', tab: 'evolve' }, stripTabs: STRIP });
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'evolve' });
    expect(saver).not.toHaveBeenCalled();
  });
});

describe('showTab / hideTab (the strip)', () => {
  it('gives a tool a tab, last in the strip, and saves it as the user\'s arrangement', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().showTab('p1', 'commits');
    expect(useTabStore.getState().getStripTabs('p1')).toEqual([...STRIP, 'commits']);
    expect(saver).toHaveBeenCalledTimes(1);
    expect(saver.mock.calls[0]![1]).toMatchObject({ stripTabs: [...STRIP, 'commits'], stripArranged: true });
  });

  // Selecting a tab saves the layout, but it arranges nothing: the strip
  // stays unmarked and is never written (see `layoutToWire`).
  it('does not mark the strip as arranged when only the selection changes', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().selectTab('p1', 'todo');
    expect(saver).toHaveBeenCalledTimes(1);
    expect(saver.mock.calls[0]![1].stripArranged).toBeUndefined();
  });

  it('is idempotent — showing a shown tab does not re-save', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().showTab('p1', 'jobs');
    expect(saver).not.toHaveBeenCalled();
  });

  it('hides a tab, keeps the selection, and saves the strip as the user\'s arrangement', () => {
    useTabStore.getState().selectTab('p1', 'jobs');
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().hideTab('p1', 'jobs');
    expect(useTabStore.getState().getStripTabs('p1')).toEqual(STRIP.filter((t) => t !== 'jobs'));
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'jobs' });
    expect(saver).toHaveBeenCalledTimes(1);
    expect(saver.mock.calls[0]![1]).toEqual({
      selection: { kind: 'tab', tab: 'jobs' }, stripTabs: STRIP.filter((t) => t !== 'jobs'), stripArranged: true,
    });
  });

  it('can hide the Overview tab like any other', () => {
    useTabStore.getState().hideTab('p1', 'overview');
    expect(useTabStore.getState().getStripTabs('p1')).toEqual(STRIP.filter((t) => t !== 'overview'));
  });

  it('is idempotent — hiding a tab the strip does not show does not re-save', () => {
    expect(STRIP).not.toContain('commits');
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().hideTab('p1', 'commits');
    expect(saver).not.toHaveBeenCalled();
  });

  // An empty strip would read back as every tool on reload, silently
  // undoing the hide, so one tab always stays.
  it('never hides the last tab', () => {
    for (const tab of STRIP) useTabStore.getState().hideTab('p1', tab);
    const last = STRIP[STRIP.length - 1];
    expect(useTabStore.getState().getStripTabs('p1')).toEqual([last]);
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().hideTab('p1', last);
    expect(useTabStore.getState().getStripTabs('p1')).toEqual([last]);
    expect(saver).not.toHaveBeenCalled();
  });
});

describe('reorderStripTabs', () => {
  it('applies the new strip order and saves it as the user\'s arrangement', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    const reversed = [...STRIP].reverse();
    useTabStore.getState().reorderStripTabs('p1', reversed);
    expect(useTabStore.getState().getStripTabs('p1')).toEqual(reversed);
    expect(saver).toHaveBeenCalledTimes(1);
    expect(saver.mock.calls[0]![1]).toMatchObject({ stripTabs: reversed, stripArranged: true });
  });

  it('takes only the ORDER, and does not re-save the same order', () => {
    useTabStore.getState().reorderStripTabs('p1', ['settings', 'editor', 'overview']);
    expect(useTabStore.getState().getStripTabs('p1')).toEqual(['settings', 'overview', ...STRIP.filter((t) => t !== 'settings' && t !== 'overview')]);
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().reorderStripTabs('p1', useTabStore.getState().getStripTabs('p1'));
    expect(saver).not.toHaveBeenCalled();
  });
});

describe('reorderDashboardCards', () => {
  const order = () => useTabStore.getState().getDashboardCards('p1');

  it('is empty until the user arranges something, and absent on the layout', () => {
    expect(order()).toEqual([]);
    expect('dashboardCards' in useTabStore.getState().getLayout('p1')).toBe(false);
  });

  it('stores the order the dashboard hands over, and saves once', () => {
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().reorderDashboardCards('p1', ['jobs:active', 'todo:open']);
    expect(order()).toEqual(['jobs:active', 'todo:open']);
    expect(saver).toHaveBeenCalledTimes(1);
  });

  it('does not save when the order is the one already stored', () => {
    useTabStore.getState().reorderDashboardCards('p1', ['jobs:active', 'todo:open']);
    const saver = vi.fn();
    useTabStore.getState().setSaver(saver);
    useTabStore.getState().reorderDashboardCards('p1', ['jobs:active', 'todo:open']);
    expect(saver).not.toHaveBeenCalled();
  });

  /**
   * The rule that makes switching a tool off survivable: the dashboard only
   * ever hands over the cards it DREW, so a card belonging to a tool the user
   * has since disabled is not in that list — and must keep its place rather
   * than being read as "removed".
   */
  it('keeps a card the dashboard did not draw, before the card it used to precede', () => {
    useTabStore.getState().reorderDashboardCards('p1', ['revenue:mrr', 'todo:open', 'jobs:active']);
    // Revenue is switched off; the grid now draws only the other two, and
    // dragging swaps them. The MRR card is measured against its neighbour,
    // not against an absolute index — it sat before Open tasks, so that is
    // where it waits. Pinning it to slot 0 instead would drag a hidden card
    // back to the front of an arrangement the user has since changed.
    useTabStore.getState().reorderDashboardCards('p1', ['jobs:active', 'todo:open']);
    expect(order()).toEqual(['jobs:active', 'revenue:mrr', 'todo:open']);
  });

  it('scopes the arrangement per project', () => {
    useTabStore.getState().reorderDashboardCards('p1', ['jobs:active']);
    useTabStore.getState().reorderDashboardCards('p2', ['todo:open']);
    expect(order()).toEqual(['jobs:active']);
    expect(useTabStore.getState().getDashboardCards('p2')).toEqual(['todo:open']);
  });

  it('hydrates a stored order, and a selection change keeps it', () => {
    useTabStore.getState().hydrate('p1', {
      selection: DEFAULT_SELECTION, stripTabs: STRIP, dashboardCards: ['todo:review', 'todo:open'],
    });
    expect(order()).toEqual(['todo:review', 'todo:open']);
    useTabStore.getState().selectTab('p1', 'todo');
    expect(order()).toEqual(['todo:review', 'todo:open']);
  });
});
