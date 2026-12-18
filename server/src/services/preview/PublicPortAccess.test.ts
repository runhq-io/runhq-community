import { describe, it, expect, vi, afterEach } from 'vitest';
import { PublicPortAccess } from './PublicPortAccess.js';

afterEach(() => vi.useRealTimers());

describe('PublicPortAccess', () => {
  it('closes only the connections whose port stopped being public, once', () => {
    const publicPorts = new Set([3000, 4000]);
    const access = new PublicPortAccess({ isPublic: (p) => publicPorts.has(p), recheckEveryMs: 1_000_000 });
    const closeA = vi.fn();
    const closeB = vi.fn();
    access.watch(3000, closeA);
    access.watch(4000, closeB);

    expect(access.recheckAll()).toBe(0);
    publicPorts.delete(3000);
    expect(access.recheckAll()).toBe(1);
    expect(access.recheckAll()).toBe(0);
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).not.toHaveBeenCalled();
    expect(access.size).toBe(1);
  });

  it('re-judges on its own while connections are open, and stops when none are', () => {
    vi.useFakeTimers();
    let isPublic = true;
    const judged = vi.fn(() => isPublic);
    const access = new PublicPortAccess({ isPublic: judged, recheckEveryMs: 1000 });
    const close = vi.fn();
    access.watch(3000, close);

    vi.advanceTimersByTime(1000);
    expect(close).not.toHaveBeenCalled();
    isPublic = false;
    vi.advanceTimersByTime(1000);
    expect(close).toHaveBeenCalledTimes(1);

    judged.mockClear();
    vi.advanceTimersByTime(5000);
    expect(judged).not.toHaveBeenCalled();
  });

  it('an ended connection is no longer judged', () => {
    const access = new PublicPortAccess({ isPublic: () => false, recheckEveryMs: 1_000_000 });
    const close = vi.fn();
    access.watch(3000, close)();
    expect(access.recheckAll()).toBe(0);
    expect(close).not.toHaveBeenCalled();
  });

  it('fails closed when the decision cannot be had', () => {
    const access = new PublicPortAccess({ isPublic: () => { throw new Error('db gone'); }, recheckEveryMs: 1_000_000 });
    const close = vi.fn();
    access.watch(3000, close);
    expect(access.recheckAll()).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
