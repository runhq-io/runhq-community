// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { PrAudit } from '@runhq/server-protocol';
import { PrAuditPreview } from './PrAuditBadge';

const base: PrAudit = {
  id: 'a', projectId: 'p', prNumber: 7, status: 'completed', verdict: 'fail',
  summary: 'Two edge cases.', issues: [], error: null, trigger: 'auto', jobId: null,
  headRef: null, model: 'm', createdAt: 0, updatedAt: 0,
};
const issue = (severity: PrAudit['issues'][number]['severity'], title: string) => ({
  severity, title, detail: '', file: null, line: null,
});

describe('PrAuditPreview', () => {
  it('renders the pass verdict with its summary and no actions', () => {
    render(<PrAuditPreview audit={{ ...base, verdict: 'pass' }} onOpen={() => {}} />);
    expect(screen.getByText('Audit passed')).toBeTruthy();
    expect(screen.getByText('Two edge cases.')).toBeTruthy();
    expect(screen.queryByText('Fix issues')).toBeNull();    // nothing to fix
    expect(screen.queryByText('View audit →')).toBeNull();  // the summary IS the result
  });

  it('never shows a "Fix issues" button on a passed audit, even when onFix is given', () => {
    render(<PrAuditPreview audit={{ ...base, verdict: 'pass' }} onOpen={() => {}} onFix={vi.fn()} />);
    expect(screen.queryByText('Fix issues')).toBeNull();
  });

  it('renders nothing for a non-completed audit', () => {
    const { container } = render(
      <PrAuditPreview audit={{ ...base, status: 'running', verdict: null }} onOpen={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('lists the top 3 issues and a "+N more" affordance on fail', () => {
    const audit = { ...base, issues: [
      issue('critical', 'c'), issue('major', 'a'), issue('minor', 'm1'), issue('minor', 'm2'),
    ]};
    const onOpen = vi.fn();
    render(<PrAuditPreview audit={audit} onOpen={onOpen} />);
    expect(screen.getByText('c')).toBeTruthy();
    expect(screen.getByText('a')).toBeTruthy();
    expect(screen.getByText('m1')).toBeTruthy();
    expect(screen.queryByText('m2')).toBeNull();        // capped
    fireEvent.click(screen.getByText('+1 more'));
    expect(onOpen).toHaveBeenCalled();
  });

  it('shows a "Fix issues" button when onFix is given and dispatches it', () => {
    const audit = { ...base, issues: [issue('major', 'a')] };
    const onFix = vi.fn();
    render(<PrAuditPreview audit={audit} onOpen={() => {}} onFix={onFix} />);
    fireEvent.click(screen.getByText('Fix issues'));
    expect(onFix).toHaveBeenCalledOnce();
  });

  it('omits the "Fix issues" button when onFix is not provided', () => {
    const audit = { ...base, issues: [issue('major', 'a')] };
    render(<PrAuditPreview audit={audit} onOpen={() => {}} />);
    expect(screen.queryByText('Fix issues')).toBeNull();
    expect(screen.getByText('View audit →')).toBeTruthy();
  });

  it('shows a spinner and disables the button while fixing', () => {
    const audit = { ...base, issues: [issue('major', 'a')] };
    render(<PrAuditPreview audit={audit} onOpen={() => {}} onFix={vi.fn()} fixing />);
    const btn = screen.getByText('Fixing…').closest('button')!;
    expect(btn.disabled).toBe(true);
  });
});
