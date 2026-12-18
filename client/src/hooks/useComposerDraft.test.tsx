// @vitest-environment jsdom
/**
 * Where a composer's draft is kept: text in sessionStorage per key; file
 * contents ('files' kinds) in IndexedDB, never in the quota every other entry
 * shares — both kept through a reload, both per tab; and a draft written
 * before the key is known (no server yet) becomes the first key's, without
 * overwriting a draft that key has.
 */
import { IDBFactory } from 'fake-indexeddb';
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { clearMemoryDrafts, useComposerDraft, useDraft, readComposerDraft, type DraftKind } from './useComposerDraft';
import { readDraftFiles } from '../utils/draftFileStore';

const FILES: DraftKind<string[]> = {
  prefix: 'test:files:',
  empty: [],
  isEmpty: (list) => list.length === 0,
  encode: (list) => JSON.stringify(list),
  decode: (raw) => JSON.parse(raw) as string[],
  persist: 'files',
};

/** Wait until the store holds `expected` for the files draft under `key` (writes are async). */
const stored = (key: string, expected: string | null) =>
  waitFor(async () => expect(await readDraftFiles(FILES.prefix + key)).toBe(expected));

/** What a reload does: the page's memory goes, the tab's sessionStorage stays. */
const reload = () => clearMemoryDrafts();

const keyed = <T,>(kind: DraftKind<T>, k: string | null) =>
  renderHook(({ k: key }: { k: string | null }) => useDraft(kind, key), { initialProps: { k } });

beforeEach(() => {
  window.sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
});

describe('useDraft — text', () => {
  it('keeps text in sessionStorage under its key, and an emptied draft leaves nothing', () => {
    const { result, unmount } = renderHook(() => useComposerDraft('srv:room:a'));
    act(() => result.current[1]('hello'));
    unmount();
    expect(readComposerDraft('srv:room:a')).toBe('hello');
    const again = renderHook(() => useComposerDraft('srv:room:a'));
    expect(again.result.current[0]).toBe('hello');
    act(() => again.result.current[1](''));
    expect(window.sessionStorage.length).toBe(0);
  });

  it('stores nothing while the key is unknown, and hands what was typed to the first key', () => {
    const { result, rerender } = renderHook(({ k }: { k: string | null }) => useComposerDraft(k), { initialProps: { k: null as string | null } });
    act(() => result.current[1]('typed before connecting'));
    expect(window.sessionStorage.length).toBe(0);
    rerender({ k: 'srv:room:a' });
    expect(result.current[0]).toBe('typed before connecting');
    expect(readComposerDraft('srv:room:a')).toBe('typed before connecting');
  });

  it("does not overwrite the first key's own draft with what was typed while unknown", () => {
    const earlier = renderHook(() => useComposerDraft('srv:room:a'));
    act(() => earlier.result.current[1]('saved earlier'));
    earlier.unmount();
    expect(readComposerDraft('srv:room:a')).toBe('saved earlier');
    const { result, rerender } = renderHook(({ k }: { k: string | null }) => useComposerDraft(k), { initialProps: { k: null as string | null } });
    act(() => result.current[1]('x'));
    rerender({ k: 'srv:room:a' });
    expect(result.current[0]).toBe('saved earlier');
  });

  it("leaving a key for none starts empty and keeps the left key's draft where it was", () => {
    const { result, rerender } = renderHook(({ k }: { k: string | null }) => useComposerDraft(k), { initialProps: { k: 'srvA:room:a' as string | null } });
    act(() => result.current[1]('for A'));
    rerender({ k: null });
    expect(result.current[0]).toBe('');
    rerender({ k: 'srvB:room:a' });
    expect(result.current[0]).toBe('');
    expect(readComposerDraft('srvA:room:a')).toBe('for A');
  });
});

describe("useDraft — 'files'", () => {
  it('keeps the files across mounts and a reload, never in sessionStorage', async () => {
    const big = `data:image/png;base64,${'A'.repeat(4 * 1024 * 1024)}`;
    const first = keyed(FILES, 'srv:room:a');
    act(() => first.result.current[1]([big]));
    first.unmount();
    // A remount reads it synchronously from memory.
    const again = keyed(FILES, 'srv:room:a');
    expect(again.result.current[0]).toEqual([big]);
    again.unmount();
    await stored('srv:room:a', JSON.stringify([big]));
    // Only the tab's id is in sessionStorage — not the file.
    expect(Object.keys(window.sessionStorage)).toEqual(['runhq:draftTabId']);

    reload();
    const afterReload = keyed(FILES, 'srv:room:a');
    await waitFor(() => expect(afterReload.result.current[0]).toEqual([big]));
    // The empty first render did not erase it.
    await stored('srv:room:a', JSON.stringify([big]));
    expect(keyed(FILES, 'srv:room:b').result.current[0]).toEqual([]);
  });

  it("is per tab: another tab does not see this tab's files", async () => {
    const first = keyed(FILES, 'srv:room:a');
    act(() => first.result.current[1](['data:x']));
    first.unmount();
    await stored('srv:room:a', JSON.stringify(['data:x']));
    window.sessionStorage.clear(); // a new tab: its own tab id
    reload();
    const other = keyed(FILES, 'srv:room:a');
    await stored('srv:room:a', null);
    expect(other.result.current[0]).toEqual([]);
  });

  it('an emptied draft is removed from the store', async () => {
    const { result } = keyed(FILES, 'srv:room:a');
    act(() => result.current[1](['data:x']));
    await stored('srv:room:a', JSON.stringify(['data:x']));
    act(() => result.current[1]([]));
    await stored('srv:room:a', null);
  });

  it("after a reload, the key's stored files win over files carried from before the key was known", async () => {
    const first = keyed(FILES, 'srv:room:a');
    act(() => first.result.current[1](['data:stored']));
    first.unmount();
    await stored('srv:room:a', JSON.stringify(['data:stored']));
    reload();
    const { result, rerender } = keyed(FILES, null);
    act(() => result.current[1](['data:carried']));
    rerender({ k: 'srv:room:a' });
    await waitFor(() => expect(result.current[0]).toEqual(['data:stored']));
    await stored('srv:room:a', JSON.stringify(['data:stored']));
  });

  it('after a reload with nothing stored, files carried from before the key was known are kept', async () => {
    const { result, rerender } = keyed(FILES, null);
    act(() => result.current[1](['data:carried']));
    rerender({ k: 'srv:room:a' });
    await stored('srv:room:a', JSON.stringify(['data:carried']));
    expect(result.current[0]).toEqual(['data:carried']);
  });
});
