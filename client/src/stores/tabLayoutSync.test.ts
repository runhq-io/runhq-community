import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useTabStore } from './tabStore';
import { DEFAULT_STRIP_TOOLS } from '@runhq/ui';
import { registerTabLayoutSaver, hydrateTabLayout, hydrateAllTabLayouts, hydrateTabLayoutsFromInit } from './tabLayoutSync';
import * as api from '../api/projectTabLayout';

vi.mock('../api/projectTabLayout', () => ({
  getTabLayout: vi.fn(),
  getAllTabLayouts: vi.fn(),
  putTabLayout: vi.fn(),
}));

const getTabLayout = vi.mocked(api.getTabLayout);
const getAllTabLayouts = vi.mocked(api.getAllTabLayouts);
const putTabLayout = vi.mocked(api.putTabLayout);

const P = 'p';

beforeEach(() => {
  vi.useFakeTimers();
  useTabStore.setState({ layouts: {} });
  useTabStore.getState().setSaver(null);
  getTabLayout.mockReset();
  getAllTabLayouts.mockReset();
  putTabLayout.mockReset();
  putTabLayout.mockResolvedValue(null);
});

afterEach(() => {
  useTabStore.getState().setSaver(null);
  vi.useRealTimers();
});

describe('tabLayoutSync', () => {
  it('debounces a single mutation into exactly one PUT', () => {
    registerTabLayoutSaver();
    useTabStore.getState().selectTab(P, 'settings');

    // Before the debounce window elapses, nothing is sent.
    expect(putTabLayout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(350);

    expect(putTabLayout).toHaveBeenCalledTimes(1);
    expect(putTabLayout).toHaveBeenCalledWith(P, expect.objectContaining({ activeTab: 'settings' }));
  });

  it('coalesces rapid mutations into one PUT with the final layout', () => {
    registerTabLayoutSaver();
    const s = useTabStore.getState();
    s.selectTab(P, 'settings');
    s.selectTab(P, 'preview');
    s.selectTab(P, 'files');

    vi.advanceTimersByTime(350);

    expect(putTabLayout).toHaveBeenCalledTimes(1);
    expect(putTabLayout).toHaveBeenCalledWith(P, expect.objectContaining({ activeTab: 'files' }));
  });

  it('debounces per project independently', () => {
    registerTabLayoutSaver();
    useTabStore.getState().selectTab('a', 'settings');
    useTabStore.getState().selectTab('b', 'files');

    vi.advanceTimersByTime(350);

    expect(putTabLayout).toHaveBeenCalledTimes(2);
    expect(putTabLayout).toHaveBeenCalledWith('a', expect.objectContaining({ activeTab: 'settings' }));
    expect(putTabLayout).toHaveBeenCalledWith('b', expect.objectContaining({ activeTab: 'files' }));
  });

  it('hydrateTabLayout migrates a legacy wire layout and does not trigger a PUT', async () => {
    registerTabLayoutSaver();
    // An older workspace server answers with the legacy shape only — the
    // boundary narrows it to a selection rather than handing it to the store.
    getTabLayout.mockResolvedValue({ openTabs: ['jobs', 'settings'], activeTab: 'settings' });

    await hydrateTabLayout(P);

    expect(useTabStore.getState().getLayout(P).selection).toEqual({ kind: 'tab', tab: 'settings' });

    vi.advanceTimersByTime(350);
    expect(putTabLayout).not.toHaveBeenCalled();
  });

  // Chat rooms were pane selections once; a layout the server still holds
  // from then must land on the tool the user used last (`activeTab`), never
  // on a blank pane.
  it('hydrateTabLayout migrates a retired chat selection to the stored activeTab', async () => {
    registerTabLayoutSaver();
    getTabLayout.mockResolvedValue({
      openTabs: ['commits'], activeTab: 'commits',
      selection: { kind: 'chat', channelId: 'c1' } as never,
    });

    await hydrateTabLayout('p_chat');

    expect(useTabStore.getState().getLayout('p_chat').selection)
      .toEqual({ kind: 'tab', tab: 'commits' });
  });

  it('sends the selected tab as activeTab, the strip as openTabs (the active tab riding along when it has no tab)', () => {
    registerTabLayoutSaver();
    useTabStore.getState().hideTab(P, 'settings');
    useTabStore.getState().selectTab(P, 'settings');

    vi.advanceTimersByTime(350);

    const strip = [...DEFAULT_STRIP_TOOLS].filter((t) => t !== 'settings');
    expect(putTabLayout).toHaveBeenLastCalledWith(P, {
      openTabs: [...strip, 'settings'],
      activeTab: 'settings',
      selection: { kind: 'tab', tab: 'settings' },
      // Clears the retired sidebar pins on the server.
      pinnedTabs: [],
      // Hiding a tab arranged the strip, so it is written — marked as the user's.
      stripTabs: strip,
      stripArranged: true,
    });
  });

  // Selecting a tab arranges nothing: the strip stays unwritten, so the
  // project keeps following the catalog's defaults when they change.
  it('writes no strip for a layout whose strip the user never arranged', () => {
    registerTabLayoutSaver();
    useTabStore.getState().selectTab('p_untouched', 'settings');
    vi.advanceTimersByTime(350);
    const wire = putTabLayout.mock.calls.at(-1)![1];
    expect(wire).toMatchObject({ activeTab: 'settings', openTabs: [...DEFAULT_STRIP_TOOLS] });
    expect('stripTabs' in wire).toBe(false);
  });

  // The sidebar's pinned tool rows are retired. A layout saved with pins
  // keeps the tools they put on the strip, and the next save writes that
  // strip as the user's own and clears the pins.
  it('folds a saved layout\'s legacy pins into the strip, and the next save clears them', async () => {
    registerTabLayoutSaver();
    getTabLayout.mockResolvedValue({
      openTabs: ['jobs'], activeTab: 'jobs',
      selection: { kind: 'tab', tab: 'jobs' },
      pinnedTabs: ['overview', 'jobs', 'commits'],
    });
    await hydrateTabLayout('p_pin');
    expect(useTabStore.getState().getStripTabs('p_pin')).toEqual([...DEFAULT_STRIP_TOOLS, 'commits']);

    useTabStore.getState().selectTab('p_pin', 'commits');
    vi.advanceTimersByTime(350);
    expect(putTabLayout).toHaveBeenLastCalledWith('p_pin', expect.objectContaining({
      stripTabs: [...DEFAULT_STRIP_TOOLS, 'commits'],
      stripArranged: true,
      pinnedTabs: [],
    }));
  });

  it('hydrateTabLayout with no saved layout leaves the store untouched', async () => {
    getTabLayout.mockResolvedValue(null);

    await hydrateTabLayout(P);

    // getLayout returns the default when nothing was hydrated.
    expect(useTabStore.getState().layouts[P]).toBeUndefined();
  });

  it('hydrateTabLayout swallows fetch errors', async () => {
    getTabLayout.mockRejectedValue(new Error('boom'));

    await expect(hydrateTabLayout(P)).resolves.toBeUndefined();
    expect(useTabStore.getState().layouts[P]).toBeUndefined();
  });

  // The bulk load: every project at once, for the surfaces that draw one
  // before anything has been selected.
  describe('hydrateAllTabLayouts', () => {
    it('applies every project the server answered with, and triggers no PUT', async () => {
      registerTabLayoutSaver();
      getAllTabLayouts.mockResolvedValue({
        p_bulk_a: {
          openTabs: ['jobs'], activeTab: 'jobs',
          selection: { kind: 'tab', tab: 'jobs' },
          stripTabs: ['jobs', 'settings'], stripArranged: true, dashboardCards: ['jobs:active', 'todo:open'],
        },
        p_bulk_b: {
          openTabs: ['settings'], activeTab: 'settings',
          selection: { kind: 'tab', tab: 'settings' },
          stripTabs: ['settings'], stripArranged: true,
        },
      });

      await hydrateAllTabLayouts();

      const s = useTabStore.getState();
      expect(s.getLayout('p_bulk_a').selection).toEqual({ kind: 'tab', tab: 'jobs' });
      // Narrowed by `layoutFromWire`, exactly as the per-project load is —
      // the user's own strip, and nothing the retired sidebar rows forced on it.
      expect(s.getStripTabs('p_bulk_a')).toEqual(['jobs', 'settings']);
      expect(s.getLayout('p_bulk_a').dashboardCards).toEqual(['jobs:active', 'todo:open']);
      expect(s.getLayout('p_bulk_b').selection).toEqual({ kind: 'tab', tab: 'settings' });

      // Hydration is not a mutation: nothing may be written back.
      vi.advanceTimersByTime(350);
      expect(putTabLayout).not.toHaveBeenCalled();
    });

    // The once-per-project rule exists because a stale server response used
    // to clobber a newer local change and bounce the active tab. A bulk read
    // answers for the project you are using too, so it must fill gaps only.
    it('never re-applies a project hydrated earlier', async () => {
      getTabLayout.mockResolvedValue({
        openTabs: ['jobs'], activeTab: 'jobs', selection: { kind: 'tab', tab: 'jobs' },
      });
      await hydrateTabLayout('p_bulk_seen');
      // …and the user moves on before the bulk read lands.
      useTabStore.getState().selectTab('p_bulk_seen', 'files');

      getAllTabLayouts.mockResolvedValue({
        p_bulk_seen: {
          openTabs: ['jobs'], activeTab: 'jobs', selection: { kind: 'tab', tab: 'jobs' },
        },
        p_bulk_new: {
          openTabs: ['settings'], activeTab: 'settings', selection: { kind: 'tab', tab: 'settings' },
        },
      });
      await hydrateAllTabLayouts();

      expect(useTabStore.getState().getLayout('p_bulk_seen').selection)
        .toEqual({ kind: 'tab', tab: 'files' });
      expect(useTabStore.getState().getLayout('p_bulk_new').selection)
        .toEqual({ kind: 'tab', tab: 'settings' });
    });

    it('swallows a failed bulk read and leaves every project retryable', async () => {
      getAllTabLayouts.mockRejectedValue(new Error('boom'));

      await expect(hydrateAllTabLayouts()).resolves.toBeUndefined();
      expect(useTabStore.getState().layouts['p_bulk_fail']).toBeUndefined();

      // Nothing was marked hydrated, so the ordinary per-project load still
      // works — and so would a second bulk load.
      getTabLayout.mockResolvedValue({
        openTabs: ['settings'], activeTab: 'settings', selection: { kind: 'tab', tab: 'settings' },
      });
      await hydrateTabLayout('p_bulk_fail');
      expect(useTabStore.getState().getLayout('p_bulk_fail').selection)
        .toEqual({ kind: 'tab', tab: 'settings' });
    });

    it('does nothing when the server has no layouts (or there is no connection)', async () => {
      getAllTabLayouts.mockResolvedValue(null);
      await expect(hydrateAllTabLayouts()).resolves.toBeUndefined();
      expect(useTabStore.getState().layouts).toEqual({});
    });
  });

  // What a workspace sends with its data: the member's saved rows for every project.
  describe('hydrateTabLayoutsFromInit', () => {
    it('applies the saved rows and leaves no project to fetch — saved or not', async () => {
      hydrateTabLayoutsFromInit({ init_saved: { openTabs: ['jobs'], activeTab: 'jobs' } }, ['init_saved', 'init_unsaved']);
      expect(useTabStore.getState().layouts.init_saved).toBeDefined();

      await hydrateTabLayout('init_saved');
      await hydrateTabLayout('init_unsaved');
      expect(getTabLayout).not.toHaveBeenCalled();
      expect(putTabLayout).not.toHaveBeenCalled();
    });
  });
});
