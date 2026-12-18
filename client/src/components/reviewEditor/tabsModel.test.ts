import { describe, it, expect } from 'vitest';
import { tabsReducer, emptyTabs, type TabsState, type TabsAction } from './tabsModel';

/** Apply a sequence of actions from empty. */
const run = (...actions: TabsAction[]): TabsState => actions.reduce(tabsReducer, emptyTabs);
const ids = (s: TabsState) => s.tabs.map((t) => t.id);
const pinned = (s: TabsState) => s.tabs.map((t) => t.pinned);

describe('tabsReducer — preview tabs', () => {
  it('opens the first click as an unpinned preview tab', () => {
    const s = run({ type: 'preview', id: 'f0' });
    expect(ids(s)).toEqual(['f0']);
    expect(pinned(s)).toEqual([false]);
    expect(s.activeId).toBe('f0');
  });

  it('REPLACES the preview tab on the next single click', () => {
    const s = run({ type: 'preview', id: 'f0' }, { type: 'preview', id: 'f1' });
    expect(ids(s)).toEqual(['f1']);
    expect(s.activeId).toBe('f1');
  });

  it('replaces the preview in place, keeping pinned neighbours around it', () => {
    const s = run(
      { type: 'pin', id: 'f5' },
      { type: 'preview', id: 'f0' },
      { type: 'pin', id: 'f7' },
      { type: 'preview', id: 'f1' },
    );
    // The preview sits where it was opened, between the two pinned tabs.
    expect(ids(s)).toEqual(['f5', 'f1', 'f7']);
    expect(pinned(s)).toEqual([true, false, true]);
  });

  it('focuses an already-open tab rather than duplicating it', () => {
    const s = run({ type: 'pin', id: 'f3' }, { type: 'preview', id: 'f9' }, { type: 'preview', id: 'f3' });
    expect(ids(s)).toEqual(['f3', 'f9']);
    expect(s.activeId).toBe('f3');
  });

  it('never downgrades a pinned tab back to preview', () => {
    const s = run({ type: 'pin', id: 'f3' }, { type: 'preview', id: 'f3' });
    expect(pinned(s)).toEqual([true]);
  });
});

describe('tabsReducer — pinning', () => {
  it('opens a pinned tab directly on double click', () => {
    const s = run({ type: 'pin', id: 'f2' });
    expect(pinned(s)).toEqual([true]);
  });

  it('promotes the open preview tab in place', () => {
    const s = run({ type: 'preview', id: 'f2' }, { type: 'pin', id: 'f2' });
    expect(ids(s)).toEqual(['f2']);
    expect(pinned(s)).toEqual([true]);
  });

  it('lets a promoted tab coexist with a new preview', () => {
    const s = run({ type: 'preview', id: 'f2' }, { type: 'pin', id: 'f2' }, { type: 'preview', id: 'f4' });
    expect(ids(s)).toEqual(['f2', 'f4']);
    expect(pinned(s)).toEqual([true, false]);
  });
});

describe('tabsReducer — closing', () => {
  const three = run({ type: 'pin', id: 'f0' }, { type: 'pin', id: 'f1' }, { type: 'pin', id: 'f2' });

  it('activates the right neighbour when closing the active tab', () => {
    const s = tabsReducer({ ...three, activeId: 'f1' }, { type: 'close', id: 'f1' });
    expect(ids(s)).toEqual(['f0', 'f2']);
    expect(s.activeId).toBe('f2');
  });

  it('activates the left neighbour when closing the last tab', () => {
    const s = tabsReducer({ ...three, activeId: 'f2' }, { type: 'close', id: 'f2' });
    expect(s.activeId).toBe('f1');
  });

  it('leaves the selection alone when closing a background tab', () => {
    const s = tabsReducer({ ...three, activeId: 'f0' }, { type: 'close', id: 'f2' });
    expect(s.activeId).toBe('f0');
  });

  it('clears the selection when the last tab closes', () => {
    const s = run({ type: 'pin', id: 'f0' }, { type: 'close', id: 'f0' });
    expect(s.tabs).toEqual([]);
    expect(s.activeId).toBeNull();
  });

  it('ignores a close for a file that is not open', () => {
    const s = tabsReducer(three, { type: 'close', id: 'f99' });
    expect(s).toBe(three);
  });

  it('closeOthers keeps only the named tab and pins it', () => {
    const s = tabsReducer(
      run({ type: 'pin', id: 'f0' }, { type: 'preview', id: 'f1' }),
      { type: 'closeOthers', id: 'f1' },
    );
    expect(ids(s)).toEqual(['f1']);
    expect(pinned(s)).toEqual([true]);
    expect(s.activeId).toBe('f1');
  });

  it('closeOthers on an unopened file is a no-op', () => {
    const s = tabsReducer(three, { type: 'closeOthers', id: 'f99' });
    expect(s).toBe(three);
  });

  it('closeAll empties everything', () => {
    expect(tabsReducer(three, { type: 'closeAll' })).toEqual(emptyTabs);
  });
});

describe('tabsReducer — activate', () => {
  it('activates an open tab', () => {
    const s = tabsReducer(run({ type: 'pin', id: 'f0' }, { type: 'pin', id: 'f1' }), {
      type: 'activate',
      id: 'f0',
    });
    expect(s.activeId).toBe('f0');
  });

  it('ignores activating a file that is not open', () => {
    const before = run({ type: 'pin', id: 'f0' });
    expect(tabsReducer(before, { type: 'activate', id: 'f5' })).toBe(before);
  });
});

describe('tabsReducer — retain', () => {
  it('drops tabs whose file is gone from the new diff', () => {
    const s = tabsReducer(run({ type: 'pin', id: 'f0' }, { type: 'pin', id: 'f4' }), {
      type: 'retain',
      validIds: new Set(['f0']),
    });
    expect(ids(s)).toEqual(['f0']);
  });

  it('moves the selection to a surviving tab when the active one is gone', () => {
    const before = { ...run({ type: 'pin', id: 'f0' }, { type: 'pin', id: 'f4' }), activeId: 'f4' };
    const s = tabsReducer(before, { type: 'retain', validIds: new Set(['f0']) });
    expect(s.activeId).toBe('f0');
  });

  it('clears the selection when nothing survives', () => {
    const s = tabsReducer(run({ type: 'pin', id: 'f0' }), {
      type: 'retain',
      validIds: new Set<string>(),
    });
    expect(s).toEqual(emptyTabs);
  });

  it('returns the same object when every tab survives, so React can skip a render', () => {
    const before = run({ type: 'pin', id: 'f0' });
    expect(tabsReducer(before, { type: 'retain', validIds: new Set(['f0']) })).toBe(before);
  });
});
