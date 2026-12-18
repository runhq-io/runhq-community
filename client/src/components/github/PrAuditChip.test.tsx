// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { PrAudit } from '@runhq/server-protocol';
import { PrAuditChip } from './PrAuditBadge';

const base: PrAudit = {
  id: 'a', projectId: 'p', prNumber: 7, status: 'completed', verdict: 'fail',
  summary: 'Two edge cases.', issues: [], error: null, trigger: 'auto', jobId: null,
  headRef: null, model: 'm', createdAt: 0, updatedAt: 0,
};
const issue = (severity: PrAudit['issues'][number]['severity'], title: string) => ({
  severity, title, detail: '', file: null, line: null,
});

describe('PrAuditChip', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens a popover with the pass verdict + summary on click and closes on Escape', () => {
    render(<PrAuditChip audit={{ ...base, verdict: 'pass' }} onOpen={() => {}} />);
    expect(screen.queryByText('Two edge cases.')).toBeNull(); // closed initially
    fireEvent.click(screen.getByRole('button'));              // open
    expect(screen.getByText('Audit passed')).toBeTruthy();
    expect(screen.getByText('Two edge cases.')).toBeTruthy();
    expect(screen.queryByText('View audit →')).toBeNull();    // result shown in place — no onward link
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('Two edge cases.')).toBeNull(); // popover closed
  });

  it('renders a non-interactive pill while an API audit is still running', () => {
    render(<PrAuditChip audit={{ ...base, status: 'running', verdict: null }} onOpen={() => {}} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Auditing…')).toBeTruthy();
  });

  it('becomes a button into the review terminal when a coder CLI is running it', () => {
    render(<PrAuditChip
      audit={{ ...base, status: 'running', verdict: null, terminalSessionId: 'terminal-3' }}
      onOpen={() => {}}
    />);
    // The chip delegates its running state to PrAuditStatus, so the "watch it"
    // affordance has to survive that hop — this is the pill in the job header.
    expect(screen.getByText('Auditing…')).toBeTruthy();
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('opens a popover with the top-3 issues on click and closes on View-audit', () => {
    const audit = { ...base, issues: [
      issue('critical', 'c'), issue('major', 'a'), issue('minor', 'm1'), issue('minor', 'm2'),
    ]};
    const onOpen = vi.fn();
    render(<PrAuditChip audit={audit} onOpen={onOpen} />);
    expect(screen.queryByText('c')).toBeNull();             // closed initially
    fireEvent.click(screen.getByRole('button'));            // open
    expect(screen.getByText('c')).toBeTruthy();
    expect(screen.getByText('a')).toBeTruthy();
    expect(screen.getByText('m1')).toBeTruthy();
    expect(screen.queryByText('m2')).toBeNull();            // capped at 3
    fireEvent.click(screen.getByText('+1 more'));
    expect(onOpen).toHaveBeenCalled();
    expect(screen.queryByText('c')).toBeNull();             // popover closed
  });

  it('flips the popover above a pill near the viewport bottom instead of cropping it', () => {
    const POPOVER_HEIGHT = 180;
    window.innerWidth = 1024;
    window.innerHeight = 768;
    const rect = (r: Partial<DOMRect>): DOMRect =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...r }) as DOMRect;
    // The pill (the only pre-open button) measures near the fold; everything
    // else (the portal popover) measures POPOVER_HEIGHT tall.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('aria-expanded') !== null) {
        return rect({ top: 700, bottom: 716, left: 900, right: 960, width: 60, height: 16 });
      }
      return rect({ bottom: POPOVER_HEIGHT, height: POPOVER_HEIGHT, width: 272, right: 272 });
    });
    render(<PrAuditChip audit={{ ...base, issues: [issue('critical', 'c')] }} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole('button'));
    const pop = document.querySelector('div.z-50') as HTMLElement;
    expect(pop).not.toBeNull();
    const top = parseFloat(pop.style.top);
    expect(top + POPOVER_HEIGHT).toBeLessThanOrEqual(768); // never cropped by the viewport
    expect(top + POPOVER_HEIGHT).toBeLessThanOrEqual(700); // opens upward, clear of the pill
    expect(top).toBeGreaterThanOrEqual(0);
  });
});
