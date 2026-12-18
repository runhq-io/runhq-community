import { describe, expect, it } from 'vitest';
import { EMPTY_JOB_SELECTION, clickJob, clickModifiers, selectedOnScreen, type JobSelection } from './jobSelection';

const rows = ['a', 'b', 'c', 'd', 'e'];
const plain = { range: false, toggle: false };
const toggle = { range: false, toggle: true };
const range = { range: true, toggle: false };
const sel = (ids: string[], anchor: string | null): JobSelection => ({ ids: new Set(ids), anchor });
const ids = (s: JobSelection) => [...s.ids].sort();

describe('clickJob', () => {
  it('a plain click opens the job, drops any selection and anchors there', () => {
    const r = clickJob(sel(['a', 'b'], 'a'), 'c', plain, 'a', rows);
    expect(r.open).toBe(true);
    expect(ids(r.selection)).toEqual([]);
    expect(r.selection.anchor).toBe('c');
  });

  it('Ctrl-click selects the open job and the clicked one, without opening it', () => {
    const r = clickJob(EMPTY_JOB_SELECTION, 'c', toggle, 'a', rows);
    expect(r.open).toBe(false);
    expect(ids(r.selection)).toEqual(['a', 'c']);
  });

  it('Ctrl-click removes a row already selected', () => {
    const r = clickJob(sel(['a', 'c'], 'c'), 'a', toggle, 'a', rows);
    expect(ids(r.selection)).toEqual(['c']);
  });

  it('Ctrl-click with no open job on screen starts from nothing', () => {
    const r = clickJob(EMPTY_JOB_SELECTION, 'b', toggle, 'gone', rows);
    expect(ids(r.selection)).toEqual(['b']);
  });

  it('Shift-click selects from the anchor to the clicked row, either direction', () => {
    expect(ids(clickJob(sel([], 'b'), 'd', range, null, rows).selection)).toEqual(['b', 'c', 'd']);
    expect(ids(clickJob(sel([], 'd'), 'a', range, null, rows).selection)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('Shift-click with no anchor starts from the open job', () => {
    expect(ids(clickJob(EMPTY_JOB_SELECTION, 'c', range, 'e', rows).selection)).toEqual(['c', 'd', 'e']);
  });

  it('keeps the anchor across Shift-clicks, so a second one re-draws the range', () => {
    const first = clickJob(sel([], 'b'), 'e', range, null, rows).selection;
    const second = clickJob(first, 'c', range, null, rows).selection;
    expect(ids(second)).toEqual(['b', 'c']);
    expect(second.anchor).toBe('b');
  });

  it('Ctrl+Shift-click adds the range to the selection', () => {
    const r = clickJob(sel(['a'], 'c'), 'd', { range: true, toggle: true }, null, rows);
    expect(ids(r.selection)).toEqual(['a', 'c', 'd']);
  });

  it('ranges only over rows on screen', () => {
    // 'c' is folded away in a collapsed group: not between b and d.
    expect(ids(clickJob(sel([], 'b'), 'd', range, null, ['a', 'b', 'd']).selection)).toEqual(['b', 'd']);
  });
});

describe('clickModifiers', () => {
  it('reads Ctrl and ⌘ alike as "one more"', () => {
    expect(clickModifiers({ shiftKey: false, ctrlKey: true, metaKey: false }).toggle).toBe(true);
    expect(clickModifiers({ shiftKey: false, ctrlKey: false, metaKey: true }).toggle).toBe(true);
    expect(clickModifiers({ shiftKey: true, ctrlKey: false, metaKey: false })).toEqual({ range: true, toggle: false });
  });
});

describe('selectedOnScreen', () => {
  it('keeps on-screen order and drops rows that left the list', () => {
    expect(selectedOnScreen(sel(['d', 'gone', 'a'], null), rows)).toEqual(['a', 'd']);
  });
});
