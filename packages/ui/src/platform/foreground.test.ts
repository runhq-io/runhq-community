// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appForeground, configureAppForeground, domAppForeground } from './foreground';

afterEach(() => {
  configureAppForeground(domAppForeground);
  vi.restoreAllMocks();
});

describe('appForeground', () => {
  it('defaults to the DOM: hidden follows document visibility', () => {
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    expect(appForeground().isHidden()).toBe(true);
    spy.mockReturnValue('visible');
    expect(appForeground().isHidden()).toBe(false);
  });

  it('fires on the page turning visible and on window focus, never on turning hidden', () => {
    const cb = vi.fn();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const unsubscribe = appForeground().subscribe(cb);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(cb).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect(cb).toHaveBeenCalledTimes(2);
    unsubscribe();
    window.dispatchEvent(new Event('focus'));
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('a host can install its own signal', () => {
    const subscribe = vi.fn(() => () => undefined);
    configureAppForeground({ isHidden: () => true, subscribe });
    expect(appForeground().isHidden()).toBe(true);
    appForeground().subscribe(() => undefined);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });
});
