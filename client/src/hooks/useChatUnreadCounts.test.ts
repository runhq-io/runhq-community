// @vitest-environment jsdom
/**
 * `useChatUnreadCounts` lives in packages/ui but is exercised from here:
 * that package's vitest setup cannot render hooks (it resolves React 19
 * against react-dom 18), and this is the consumer that needs it — the channel
 * pane's unread dots.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useUnreadStore, useChannelStore, useChatUnreadCounts } from '@runhq/ui';

beforeEach(() => {
  useUnreadStore.setState({ lastSeenCounts: new Map(), serverCounts: new Map() });
  useChannelStore.setState({ selectedChannelId: null });
});

describe('useChatUnreadCounts', () => {
  it('reports only the channels with something unread', () => {
    useUnreadStore.setState({
      serverCounts: new Map([['a', 5], ['b', 2], ['c', 0]]),
      lastSeenCounts: new Map([['a', 3], ['b', 2]]),
    });

    const { result } = renderHook(() => useChatUnreadCounts(['a', 'b', 'c']));

    // a: 5 - 3 = 2. b: fully read. c: nothing ever sent.
    expect(result.current.get('a')).toBe(2);
    expect(result.current.has('b')).toBe(false);
    expect(result.current.has('c')).toBe(false);
  });

  it('never reports the channel the user is looking at', () => {
    // The same rule useUnreadCount applies — the dot clears the moment the
    // channel is on screen, not after a markAsRead round-trip.
    useUnreadStore.setState({ serverCounts: new Map([['a', 9]]), lastSeenCounts: new Map() });
    useChannelStore.setState({ selectedChannelId: 'a' });

    const { result } = renderHook(() => useChatUnreadCounts(['a']));

    expect(result.current.has('a')).toBe(false);
  });

  it('never goes negative when lastSeen is ahead of the server count', () => {
    // Deleted messages can leave lastSeen above the live count.
    useUnreadStore.setState({ serverCounts: new Map([['a', 1]]), lastSeenCounts: new Map([['a', 4]]) });

    const { result } = renderHook(() => useChatUnreadCounts(['a']));

    expect(result.current.has('a')).toBe(false);
  });

  it('is referentially stable across re-renders with the same ids and counts', () => {
    // The channel pane is mounted for the whole session; a fresh Map every
    // render would re-render every row on any unrelated store write.
    useUnreadStore.setState({ serverCounts: new Map([['a', 3]]), lastSeenCounts: new Map() });

    const { result, rerender } = renderHook(() => useChatUnreadCounts(['a']));
    const first = result.current;
    rerender();

    expect(result.current).toBe(first);
  });
});
