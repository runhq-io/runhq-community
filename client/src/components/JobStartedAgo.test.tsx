// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { JobStartedAgo } from './JobStartedAgo';

const NOW = new Date('2026-07-09T12:00:00Z').getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('JobStartedAgo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders how long ago the job started', () => {
    render(<JobStartedAgo createdAt={NOW - 3 * DAY} />);
    expect(screen.getByText(/Started 3d ago/)).toBeTruthy();
  });

  it('reads "just now" for a job that started seconds ago', () => {
    render(<JobStartedAgo createdAt={NOW - 5_000} />);
    expect(screen.getByText(/Started just now/)).toBeTruthy();
  });

  it('counts minutes and hours', () => {
    const { rerender } = render(<JobStartedAgo createdAt={NOW - 7 * MINUTE} />);
    expect(screen.getByText(/Started 7m ago/)).toBeTruthy();

    rerender(<JobStartedAgo createdAt={NOW - 5 * HOUR} />);
    expect(screen.getByText(/Started 5h ago/)).toBeTruthy();
  });

  it('ticks without a parent re-render so the label never goes stale', () => {
    render(<JobStartedAgo createdAt={NOW} />);
    expect(screen.getByText(/Started just now/)).toBeTruthy();

    // advanceTimersByTime moves the mocked Date.now() as well as firing the
    // interval — both are needed, since the label formats against Date.now().
    act(() => {
      vi.advanceTimersByTime(2 * MINUTE);
    });

    expect(screen.getByText(/Started 2m ago/)).toBeTruthy();
  });

  it('exposes the absolute timestamp on hover', () => {
    const createdAt = NOW - DAY;
    const { container } = render(<JobStartedAgo createdAt={createdAt} />);
    const span = container.querySelector('span')!;
    expect(span.title).toBe(`Job started ${new Date(createdAt).toLocaleString()}`);
  });

  it('names who started the job', () => {
    const createdAt = NOW - 6 * HOUR;
    const { container } = render(<JobStartedAgo createdAt={createdAt} startedBy="Ada" />);
    const span = container.querySelector('span')!;
    expect(span.textContent).toBe('Started by Ada 6h ago');
    expect(span.title).toBe(`Started by Ada, ${new Date(createdAt).toLocaleString()}`);
  });

  it('omits the starter when it is unknown', () => {
    const { container } = render(<JobStartedAgo createdAt={NOW - 6 * HOUR} startedBy={null} />);
    expect(container.querySelector('span')!.textContent).toBe('Started 6h ago');
  });

  it('clears its interval on unmount', () => {
    const clearSpy = vi.spyOn(window, 'clearInterval');
    const { unmount } = render(<JobStartedAgo createdAt={NOW} />);
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });

  it('passes through the caller’s className', () => {
    const { container } = render(<JobStartedAgo createdAt={NOW} className="text-xs text-slate-500" />);
    expect(container.querySelector('span')!.className).toBe('text-xs text-slate-500');
  });
});
