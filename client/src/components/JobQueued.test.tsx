// @vitest-environment jsdom
/**
 * A queued job has to say so without being hovered.
 *
 * The bug this covers: "queued" was drawn as a clock glyph and nothing else, so
 * the only way to find out that a job had not started yet was to hover it.
 * These tests pin the visible text — not the tooltip — in both places a queued
 * job now speaks up, and pin the plain-sentence wording the report asked for.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { JobQueuedBadge, JobQueuedPanel } from './JobQueued';

const MINUTE = 60_000;

afterEach(() => cleanup());

describe('JobQueuedBadge (job header chip)', () => {
  it('spells the wait out, with how long it has lasted', () => {
    render(<JobQueuedBadge queuedAt={Date.now() - 2 * MINUTE} statusSummary={null} />);
    expect(screen.getByText('Queued for 2m')).toBeTruthy();
  });

  it('drops the duration under a minute rather than printing "0m"', () => {
    render(<JobQueuedBadge queuedAt={Date.now() - 3_000} statusSummary={null} />);
    expect(screen.getByText('Queued')).toBeTruthy();
  });

  it("hovers the server's own reason, the elapsed wait, and that nobody need act", () => {
    const { container } = render(
      <JobQueuedBadge queuedAt={Date.now() - 7 * MINUTE} statusSummary="Waiting for CPU to free up" />,
    );
    expect(container.querySelector('[title]')!.getAttribute('title'))
      .toBe('Waiting for CPU to free up. Waiting for 7m so far. It will start on its own.');
  });

  it('falls back to a plain reason when the server sent none', () => {
    const { container } = render(<JobQueuedBadge queuedAt={null} statusSummary={null} />);
    expect(container.querySelector('[title]')!.getAttribute('title'))
      .toBe('Waiting for the server to free up. It will start on its own.');
  });
});

describe('JobQueuedPanel (tool pane)', () => {
  it('says the job has not started, why, and for how long', () => {
    render(<JobQueuedPanel queuedAt={Date.now() - 4 * MINUTE} statusSummary="Waiting for memory to free up" />);
    expect(screen.getByText('Waiting to start')).toBeTruthy();
    expect(screen.getByText('Waiting for memory to free up.')).toBeTruthy();
    expect(screen.getByText('In the queue for 4m.')).toBeTruthy();
  });

  it('tells the reader there is nothing for them to do', () => {
    render(<JobQueuedPanel queuedAt={null} statusSummary={null} />);
    expect(screen.getByText(/It will start on its own\. You do not need to do anything\./)).toBeTruthy();
  });

  it('omits the elapsed line entirely when the wait is under a minute', () => {
    const { container } = render(<JobQueuedPanel queuedAt={Date.now() - 5_000} statusSummary={null} />);
    expect(container.textContent).not.toMatch(/In the queue/);
  });

  it('offers a way to the queue settings when the reader is allowed to change them', () => {
    const onOpenQueueSettings = vi.fn();
    render(<JobQueuedPanel queuedAt={null} statusSummary={null} onOpenQueueSettings={onOpenQueueSettings} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change queue settings' }));
    expect(onOpenQueueSettings).toHaveBeenCalledTimes(1);
  });

  it('offers no queue-settings button to a reader who could not change them', () => {
    render(<JobQueuedPanel queuedAt={null} statusSummary={null} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('stops telling a reader who CAN change the settings that there is nothing to do', () => {
    const { container } = render(
      <JobQueuedPanel queuedAt={null} statusSummary={null} onOpenQueueSettings={() => {}} />,
    );
    expect(container.textContent).not.toMatch(/You do not need to do anything/);
    expect(container.textContent).toMatch(/It will start on its own\. If the wait is too long, the thresholds it waits on are yours to change\./);
  });

  it('uses plain sentences, with no em dashes', () => {
    const { container } = render(
      <JobQueuedPanel queuedAt={Date.now() - MINUTE} statusSummary="Waiting for CPU and memory to free up" />,
    );
    expect(container.textContent).not.toMatch(/[—–]/);
  });
});
